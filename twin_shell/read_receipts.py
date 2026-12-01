"""Read-only adapter for Codex desktop's persisted local unread state.

This private desktop schema is optional. Missing/changed data preserves Monkex
receipts. Absence alone never establishes that an unknown task was viewed.
"""
from pathlib import Path
from contextlib import closing
import hashlib
import json
import re
import sqlite3


_READ_STATE = "electron-thread-read-state-v1"
_MAX_BYTES = 8 * 1024 * 1024


def result_is_unread(entry: dict) -> bool:
    """Resolve result receipts and later native unread transitions together."""
    version = entry.get("result_version")
    cursor = entry.get("codex_read_cursor")
    native_pending = (isinstance(cursor, dict) and cursor.get("version") == version
                      and cursor.get("unread") is True and entry.get("codex_unread_version") == version)
    return bool(version and (version != entry.get("ack_version") or native_pending))


class CodexReadReceipts:
    def __init__(self, codex_home: Path):
        self.path = codex_home / ".codex-global-state.json"
        self.database = codex_home / ".codex-global-state.sqlite"
        self.authoritative = False
        self.scope = None

    def _payload(self) -> dict | None:
        # After Codex migrates, the JSON file can remain indefinitely as a
        # frozen export. Fall back only when no database has been created.
        try:
            self.database.stat()
        except FileNotFoundError:
            if self.path.stat().st_size > _MAX_BYTES:
                return None
            return json.loads(self.path.read_text(encoding="utf-8"))
        with closing(sqlite3.connect(self.database.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.05)) as db:
            db.execute("PRAGMA query_only=ON")
            row = db.execute(
                "SELECT value FROM settings WHERE scope=? AND key=? AND length(CAST(value AS BLOB))<=?",
                ("global", _READ_STATE, _MAX_BYTES),
            ).fetchone()
        if row is None or not isinstance(row[0], str):
            return None
        return {_READ_STATE: json.loads(row[0])}

    def snapshot(self) -> set[str] | None:
        self.authoritative = False
        self.scope = None
        try:
            payload = self._payload()
            if not isinstance(payload, dict):
                return None
            scope = None
            if _READ_STATE in payload:
                state = payload[_READ_STATE]
                if not isinstance(state, dict) or state.get("version") != 1:
                    return None
                identities = state.get("unreadByIdentity")
                # A single identity/local scope is unambiguous. Multiple saved
                # accounts/hosts require an authenticated scope resolver; never
                # union their unread lists or interpret their absence as read.
                if not isinstance(identities, dict) or len(identities) != 1:
                    return None
                identity, hosts = next(iter(identities.items()))
                if not isinstance(hosts, dict):
                    return None
                local = [(key, value) for key, value in hosts.items() if re.fullmatch(r"local:[a-f0-9]{64}", key)]
                if len(local) != 1:
                    return None
                host, ids = local[0]
                scope = hashlib.sha256((identity + "\0" + host).encode()).hexdigest()
            else:
                ids = payload["electron-persisted-atom-state"]["unread-thread-ids-by-host-v1"]["local"]
            if not isinstance(ids, list) or any(not isinstance(i, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", i) for i in ids):
                return None
            self.scope = scope
            self.authoritative = scope is not None
            return set(ids)
        except (OSError, ValueError, TypeError, KeyError, sqlite3.Error, RecursionError):
            return None

    def record_local_view(self, thread_id: str, version: str, entry: dict) -> None:
        """Bind a successful explicit view to the native snapshot it supersedes."""
        unread = self.snapshot()
        if unread is not None and self.authoritative:
            entry["codex_read_cursor"] = {"scope": self.scope, "version": version, "unread": thread_id in unread}
        elif unread is not None:
            entry.pop("codex_read_cursor", None)
        entry.pop("codex_unread_version", None)

    def reconcile(self, ledger: dict, cards: list[dict]) -> bool:
        unread = self.snapshot()
        if unread is None:
            return False
        changed = False
        for card in cards:
            entry = ledger.get(card["id"])
            if not entry:
                continue
            before = dict(entry)
            version = entry.get("result_version")
            if self.authoritative:
                blue_dot = card["id"] in unread
                cursor = entry.get("codex_read_cursor")
                same_observation = (isinstance(cursor, dict) and cursor.get("scope") == self.scope
                                    and cursor.get("version") == version and cursor.get("unread") is blue_dot)
                if version and blue_dot:
                    # A new native transition restores unread. Repeated polls
                    # retain a newer explicit view of this exact result.
                    if not same_observation:
                        entry["codex_unread_version"] = version
                elif version:
                    entry["ack_version"] = version
                    entry.pop("codex_unread_version", None)
                if version:
                    entry["codex_read_cursor"] = {"scope": self.scope, "version": version, "unread": blue_dot}
                card["unread"] = result_is_unread(entry)
                card["pending_result_version"] = version if card["unread"] else None
                changed |= before != entry
                continue
            entry.pop("codex_read_cursor", None)
            if card["id"] in unread:
                # Bind the positive unread observation to this exact result.
                # A later removal can acknowledge this version only.
                if version:
                    entry["codex_unread_version"] = version
            else:
                seen_version = entry.pop("codex_unread_version", None)
                if seen_version and seen_version == version:
                    entry["ack_version"] = seen_version
            changed |= before != entry
            card["unread"] = bool(version and version != entry.get("ack_version"))
            card["pending_result_version"] = version if card["unread"] else None
        return changed
