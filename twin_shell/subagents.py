"""Read the local Codex sub-agent relationship and turn projections."""
from __future__ import annotations

from contextlib import closing
from pathlib import Path
import re
import sqlite3
import time
from typing import Any


MAX_PARENTS = 1000
MAX_CHILDREN = 256
MAX_ROWS = 8192
ACTIVITY_LEASE = 5 * 60
RECENT_STOP_WINDOW_SECONDS = 24 * 60 * 60
TERMINAL = {"completed", "failed", "interrupted", "cancelled", "canceled"}
STOPPED = TERMINAL | {"idle"}
_CHILDREN = """
SELECT e.status, c.archived, c.updated_at, h.status, h.started_at, h.completed_at
FROM thread_spawn_edges AS e
LEFT JOIN threads AS c ON c.id = e.child_thread_id
LEFT JOIN history.thread_turns AS h ON h.rowid = (
    SELECT t.rowid FROM history.thread_turns AS t
    WHERE t.thread_id = e.child_thread_id
    ORDER BY t.rollout_ordinal DESC LIMIT 1
)
WHERE e.parent_thread_id = ?
LIMIT ?
"""


def _database(root: Path, stem: str) -> str:
    pattern = re.compile(rf"{stem}_([0-9]+)\.sqlite")
    entries = [(int(match[1]), path) for path in root.glob(stem + "_*.sqlite")
               if (match := pattern.fullmatch(path.name))]
    if not entries:
        raise OSError("Codex database unavailable")
    path = max(entries)[1].resolve(strict=True)
    if path.parent != root:
        raise OSError("Codex database lies outside the local data directory")
    return path.as_uri() + "?mode=ro"


def _timestamp(value: Any, now: float) -> float:
    return float(value) if type(value) in (int, float) and 0 < value <= now + 30 else 0.0


def _status(row: tuple, parent: dict[str, Any], now: float) -> str:
    edge, archived, updated_at, status, started_at, completed_at = row
    if edge == "closed" or archived == 1 or status in STOPPED:
        return "stopped"
    if edge != "open" or archived != 0 or status != "inProgress" or completed_at is not None:
        return "unknown"
    started = _timestamp(started_at, now)
    activity = max(started, _timestamp(updated_at, now))
    if parent.get("sync_pending") or not activity or now - activity > ACTIVITY_LEASE:
        return "unknown"
    if parent.get("status") in {"completed", "result_ready", "failed", "interrupted"}:
        completed = _timestamp(parent.get("latest_turn_completed_at"), now)
        if parent.get("result_is_latest"):
            completed = max(completed, _timestamp(parent.get("result_completed_at"), now))
        if parent.get("runtime_source") == "local_events":
            completed = max(completed, _timestamp(parent.get("runtime_observed_at"), now))
        if not completed or not started or started <= completed:
            return "unknown"
    return "running"


def _stopped_in_window(row: tuple, now: float) -> bool:
    # An archived/closed edge can confirm a stop without supplying its time.
    # Only a terminal turn supplies a timestamp for the rolling badge.
    _, _, _, status, started_at, completed_at = row
    completed = _timestamp(completed_at, now)
    started = _timestamp(started_at, now)
    return (status in TERMINAL and now - RECENT_STOP_WINDOW_SECONDS < completed <= now
            and completed > 0 and completed >= started)


def snapshot(codex_home: Path, cards: list[dict[str, Any]], *, now: float | None = None) -> dict[str, dict[str, Any]]:
    """Summarize distinct direct children per conversation; expose counts only.

    Open edges identify related children across turns. Latest child-turn
    status, bounded freshness and parent lifecycle qualify active evidence.
    The recent stopped bucket uses known terminal times in a rolling 24 hours.
    A missing/incompatible projection supplies no current observation.
    """
    if not cards:
        return {}
    now = time.time() if now is None else now
    root = codex_home.resolve()
    result: dict[str, dict[str, Any]] = {}
    remaining = MAX_ROWS
    seen = set()
    try:
        with closing(sqlite3.connect(_database(root, "state"), uri=True, timeout=0.05)) as db:
            db.execute("ATTACH DATABASE ? AS history", (_database(root, "thread_history"),))
            db.execute("PRAGMA query_only=ON")
            db.execute("BEGIN")
            for card in cards[:MAX_PARENTS]:
                parent = card.get("id")
                if not isinstance(parent, str) or not 0 < len(parent) <= 256 or parent in seen:
                    continue
                seen.add(parent)
                limit = min(MAX_CHILDREN, remaining)
                if not limit:
                    break
                rows = db.execute(_CHILDREN, (parent, limit + 1)).fetchall()
                if not rows:
                    continue
                summary = {"running": 0, "stopped": 0, "stopped_recent": 0,
                           "unknown": 0, "partial": len(rows) > limit}
                for row in rows[:limit]:
                    state = _status(row, card, now)
                    summary[state] += 1
                    if state == "stopped" and _stopped_in_window(row, now):
                        summary["stopped_recent"] += 1
                result[parent] = summary
                remaining -= min(len(rows), limit)
    except (OSError, ValueError, sqlite3.Error):
        return {}
    return result
