"""WorkBuddy desktop observer. Source databases and transcripts stay read-only.

The adapter reads a versioned local storage contract, never credentials or IPC
secrets. Only the operating system's existing chat deep link performs navigation.
"""
from __future__ import annotations

from contextlib import closing
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import plistlib
import re
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

from .orchestrator import EventHub, WorkTwinShellError
from .usage_frequency import RunFrequency, unknown_frequency, BACKFILL_BUDGET

READ_LIMIT = 1024 * 1024
LINE_LIMIT = 2 * READ_LIMIT
ACTIVE = {"running", "working", "processing", "planning"}
WAITING = {"waiting", "waiting_user", "awaiting_input", "waiting_permission"}
COMPLETED = {"completed", "complete", "done"}
FAILED = {"error", "failed", "interrupted", "cancelled", "canceled", "aborted"}
SCHEMA = {"id", "cwd", "user_id", "title", "status", "created_at", "updated_at", "deleted_at", "unread"}


def valid_id(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,100}", value) is not None


def seconds(value):
    try:
        if isinstance(value, bool):
            return 0
        if isinstance(value, (int, float)):
            return (value / 1000 if value > 100_000_000_000 else float(value)) if math.isfinite(value) and value > 0 else 0
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()
    except (ValueError, TypeError, OverflowError):
        return 0


def run_identity(record):
    data = record.get("providerData") or {}
    if not isinstance(data, dict):
        return None
    if record.get("type") != "message" or record.get("role") != "user":
        return None
    if any(data.get(key) is True for key in ("skipRun", "isMeta", "isSummary", "isCompactInternal")):
        return None
    if data.get("startsNewUserRequest") is False:
        return None
    identity = data.get("conversationRequestId") or record.get("id")
    return identity if isinstance(identity,str) and 0 < len(identity) <= 256 and identity.isprintable() else None


class WorkBuddyFrequency(RunFrequency):
    def observe(self, record, thread_id, now):
        if record.get("sessionId", thread_id) != thread_id:
            return
        identity = run_identity(record)
        if not identity:
            return
        at = seconds(record.get("timestamp"))
        if not 0 < at <= now + 30:
            self.mark_gap(now)
            return
        super().observe({"type": "event_msg", "timestamp": datetime.fromtimestamp(at, timezone.utc).isoformat(),
                         "payload": {"type": "task_started", "turn_id": identity}}, thread_id, now)

    def snapshot(self, now):
        result = super().snapshot(now)
        result["source"] = "workbuddy_run"
        return result


@dataclass
class Transcript:
    identity: tuple
    offset: int = 0
    pending: bytes = field(default=b"", repr=False)
    skipping: bool = False
    frequency: WorkBuddyFrequency = field(default_factory=WorkBuddyFrequency)
    turn: str | None = None
    result: str | None = None
    phase: str = "unknown"
    at: float = 0
    tools: dict = field(default_factory=dict)
    questions: dict = field(default_factory=dict)

    def consume(self, block, session_id, now):
        lines = (self.pending + block).split(b"\n")
        self.pending = lines.pop()
        for line in lines:
            if self.skipping:
                self.skipping = False
                continue
            if not line:
                continue
            if len(line) > LINE_LIMIT:
                self.frequency.mark_gap(now)
                continue
            try:
                record = json.loads(line)
            except (ValueError, RecursionError):
                self.frequency.mark_gap(now)
                continue
            if not isinstance(record, dict) or record.get("sessionId", session_id) != session_id:
                continue
            self.frequency.observe(record, session_id, now)
            at = seconds(record.get("timestamp"))
            if not 0 < at <= now + 30 or at < self.at:
                continue
            kind = record.get("type")
            if not isinstance(kind,str) or kind not in {"message", "reasoning", "function_call", "function_call_result"}:
                continue
            self.at = at
            turn = run_identity(record)
            if turn:
                self.turn, self.result, self.phase = str(turn), None, "starting"
                self.tools.clear()
                self.questions.clear()
            elif kind == "reasoning":
                self.phase = "thinking"
            elif kind == "message" and record.get("role") == "assistant":
                identity = record.get("id")
                if isinstance(identity,str) and 0 < len(identity) <= 256 and identity.isprintable():
                    self.result = identity
                self.phase = "response"
            elif kind == "function_call":
                call = record.get("callId")
                if not isinstance(call, str) or not 0 < len(call) <= 256:
                    continue
                self.tools[call] = at
                if len(self.tools) > 64:
                    self.tools.pop(next(iter(self.tools)))
                self.phase = "tool"
                if record.get("name") == "AskUserQuestion" and self.turn:
                    arguments = record.get("arguments")
                    if isinstance(arguments, str):
                        try:
                            arguments = json.loads(arguments)
                        except (ValueError, RecursionError):
                            arguments = None
                    questions = arguments.get("questions") if isinstance(arguments, dict) else None
                    self.questions[call] = min(999, len(questions)) if isinstance(questions, list) and questions else 1
                    if len(self.questions) > 16:
                        self.questions.pop(next(iter(self.questions)))
            elif kind == "function_call_result":
                call = record.get("callId")
                if not isinstance(call,str):
                    continue
                self.tools.pop(call, None)
                self.questions.pop(call, None)
                self.phase = "response"
        if len(self.pending) > LINE_LIMIT:
            self.pending = b""
            self.skipping = True
            self.frequency.mark_gap(now)


def workbuddy_running():
    try:
        if sys.platform == "darwin":
            result = subprocess.run(["ps", "-axo", "comm="], capture_output=True, text=True, timeout=2)
            if result.returncode:
                return None
            for command in result.stdout.splitlines():
                if ".app/Contents/MacOS/" not in command:
                    continue
                bundle = Path(command.strip().split(".app/Contents/MacOS/", 1)[0]+".app")
                try:
                    with (bundle/"Contents/Info.plist").open("rb") as stream:
                        if plistlib.load(stream).get("CFBundleIdentifier") in {"com.tencent.workbuddy.mac", "com.tencent.workbuddy"}:
                            return True
                except (OSError, ValueError, plistlib.InvalidFileException):
                    continue
            return False
        if sys.platform == "win32":
            result = subprocess.run(["tasklist", "/FI", "IMAGENAME eq WorkBuddy.exe", "/FO", "CSV", "/NH"],
                                    capture_output=True, timeout=2, creationflags=subprocess.CREATE_NO_WINDOW)
            return b'"WorkBuddy.exe"' in result.stdout
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def open_workbuddy_thread(thread_id):
    if not valid_id(thread_id):
        raise WorkTwinShellError("WorkBuddy 任务 ID 无效")
    # WorkBuddy 5.9.3 uses this route in its own task-notification handler.
    uri = "workbuddy://chat/" + thread_id
    if sys.platform == "darwin":
        subprocess.run(["open", uri], check=True, timeout=5)
    elif sys.platform == "win32":
        os.startfile(uri)
    else:
        subprocess.run(["xdg-open", uri], check=True, timeout=5)


class WorkBuddyShell:
    provider = {"id": "workbuddy", "label": "WorkBuddy", "source": "local_database",
                "capabilities": {"quota": False, "network_score": False, "native_unread": True}}

    def __init__(self, *, root=None, state_path=None, clock=time.time, opener=open_workbuddy_thread, running=workbuddy_running):
        self.root = Path(root or os.environ.get("WORKBUDDY_CONFIG_DIR") or Path.home()/".workbuddy").expanduser().resolve()
        if state_path is None:
            from .platform_support import data_directory
            state_path = data_directory()/"workbuddy"/"viewed.json"
        self.state_path = Path(state_path)
        self.clock, self.opener, self.running = clock, opener, running
        self.events = EventHub()
        self._lock = threading.RLock()
        self._owner = None
        self._cursors = {}
        self._history_index = 0
        self._cards = []
        self._error = ""
        self._available = False
        self._receipts = self._load_receipts()

    def _load_receipts(self):
        try:
            value = json.loads(self.state_path.read_text())
            return value if isinstance(value, dict) and value.get("provider") == "workbuddy" and isinstance(value.get("viewed"), dict) else {"provider": "workbuddy", "viewed": {}}
        except (OSError, ValueError):
            return {"provider": "workbuddy", "viewed": {}}

    def _rows(self):
        database = self.root/"workbuddy.db"
        if not database.is_file():
            raise WorkTwinShellError("请先安装并登录 WorkBuddy，完成一次本地任务后刷新")
        with closing(sqlite3.connect(database.as_uri()+"?mode=ro", uri=True, timeout=1)) as db:
            db.execute("PRAGMA query_only=ON")
            columns = {row[1] for row in db.execute("PRAGMA table_info(sessions)")}
            if not SCHEMA <= columns:
                raise WorkTwinShellError("WorkBuddy 数据格式已变化，请更新 Monkex WorkBuddy")
            owners = [r[0] for r in db.execute("SELECT DISTINCT user_id FROM sessions WHERE deleted_at IS NULL OR deleted_at<=0") if r[0]]
            selected = os.environ.get("MONKEX_WORKBUDDY_USER_ID")
            if selected and selected not in owners:
                raise WorkTwinShellError("所选 WorkBuddy 账号暂无本地任务，请核对账号后刷新")
            if len(owners) > 1 and not selected:
                raise WorkTwinShellError("检测到多个 WorkBuddy 账号，请用 MONKEX_WORKBUDDY_USER_ID 指定本次查看的账号")
            owner = selected or (owners[0] if owners else None)
            optional = [name if name in columns else "NULL AS "+name for name in ("custom_title", "last_activity_at", "transport")]
            order = "COALESCE(last_activity_at,updated_at)" if "last_activity_at" in columns else "updated_at"
            query = "SELECT id,cwd,title,status,created_at,updated_at,unread,"+",".join(optional)+" FROM sessions WHERE user_id=? AND (deleted_at IS NULL OR deleted_at<=0) ORDER BY "+order+" DESC LIMIT 500"
            db.row_factory = sqlite3.Row
            return owner, [dict(row) for row in db.execute(query, (owner,))]

    def _read_transcripts(self, rows, now):
        history, available = [], set()
        folders = list((self.root/"projects").glob("*"))[:512]
        budget = BACKFILL_BUDGET
        for row in rows:
            sid = row["id"]
            if not valid_id(sid):
                continue
            path = next((folder/(sid+".jsonl") for folder in folders if (folder/(sid+".jsonl")).is_file()), None)
            if path is None:
                continue
            try:
                path = path.resolve()
                if not path.is_relative_to(self.root/"projects"):
                    continue
                stat = path.stat()
                identity = (str(path), stat.st_dev, stat.st_ino)
                cursor = self._cursors.get(sid)
                if cursor is None or cursor.identity != identity or stat.st_size < cursor.offset:
                    cursor = self._cursors[sid] = Transcript(identity)
                start = max(cursor.offset, stat.st_size-READ_LIMIT)
                if start != cursor.offset:
                    cursor.pending = b""
                    cursor.skipping = True
                    cursor.turn = cursor.result = None
                    cursor.tools.clear()
                    cursor.questions.clear()
                with path.open("rb") as stream:
                    stream.seek(start)
                    block = stream.read(READ_LIMIT)
                if cursor.offset == 0 or start != cursor.offset:
                    cursor.frequency.seed_tail(start, block, now)
                cursor.offset = start+len(block)
                cursor.consume(block, sid, now)
                available.add(sid)
                if not cursor.frequency.complete:
                    history.append((sid, path, cursor))
            except (OSError, ValueError):
                continue
        for offset in range(len(history)):
            index = (self._history_index+offset) % len(history)
            sid, path, cursor = history[index]
            try:
                budget -= cursor.frequency.backfill(path, sid, now, budget)
            except (OSError, ValueError):
                cursor.frequency.mark_gap(now)
            if budget <= 0:
                self._history_index = (index+1) % len(history)
                break
        self._cursors = {sid: value for sid,value in self._cursors.items() if sid in {r["id"] for r in rows}}
        return available

    def _card(self, row, available, alive, now):
        sid, raw = row["id"], str(row["status"]).lower()
        cursor = self._cursors.get(sid) if sid in available else None
        question = cursor and bool(cursor.questions) and raw in ACTIVE|WAITING|{"pending"}
        status = "waiting_user" if raw in WAITING or question else "running" if raw in ACTIVE else "result_ready" if raw in COMPLETED else "failed" if raw in FAILED else "unknown"
        pending = status == "unknown" or (status in {"running", "waiting_user"} and alive is not True)
        result = hashlib.sha256((str(self._owner)+":"+sid+":"+(cursor.result if cursor and cursor.result else str(row["updated_at"]))).encode()).hexdigest()
        target = {"turn_id": cursor.turn, "question_id": next(iter(cursor.questions))} if question else None
        input_request = {"pending": bool(question), "available": bool(question and alive is True), "turn_id": cursor.turn if cursor else None,
                         "count": sum(cursor.questions.values()) if question else 0, "target": target, "observed_at": now}
        usage = cursor.frequency.snapshot(now) if cursor else dict(unknown_frequency(now), source="workbuddy_run")
        name = str(row.get("custom_title") or row.get("title") or "未命名任务")[:200]
        cwd = str(row["cwd"] or "")
        standalone = re.fullmatch(r"\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}",Path(cwd).name) is not None
        project = "独立任务" if standalone else Path(cwd).name or "WorkBuddy"
        return {"id": sid, "provider": "workbuddy", "name": name, "cwd": cwd, "project_label": project,
                "project_key": "workbuddy:standalone" if standalone else cwd,
                "project_kind": "standalone" if standalone else "workspace",
                "summary": project, "status": "unknown" if pending else status, "last_observed_status": status,
                "sync_pending": pending, "unread": bool(row["unread"]) and status in {"result_ready", "failed"},
                "updated_at": max(seconds(row.get("last_activity_at")), seconds(row["updated_at"])), "result_version": result,
                "pending_result_version": result if bool(row["unread"]) and status in {"result_ready", "failed"} else None,
                "latest_turn_id": cursor.turn if cursor else None, "input_request": input_request, "usage_frequency": usage,
                "runtime": {"phase": "waiting_user" if question or raw in WAITING else cursor.phase if cursor else "unknown",
                            "activity_at": cursor.at if cursor else 0, "pending_tools": len(cursor.tools) if cursor else 0,
                            "observation_available": cursor is not None and alive is True}}

    def list_threads(self):
        with self._lock:
            now = self.clock()
            try:
                owner, rows = self._rows()
                if owner != self._owner:
                    self._cursors.clear()
                    self._cards.clear()
                    self._owner = owner
                alive = self.running()
                observed = self._read_transcripts(rows, now)
                self._cards = [self._card(row, observed, alive, now) for row in rows if valid_id(row["id"])]
                self._available, self._error = True, ""
                self._running = alive
            except (WorkTwinShellError, sqlite3.Error, OSError) as error:
                # Database failure retains the last owner-bound cards as unconfirmed.
                # An ambiguous account clears cached cards to preserve account isolation.
                ambiguous = isinstance(error, WorkTwinShellError) and ("账号" in str(error) or "格式" in str(error))
                self._available = False
                self._error = str(error) if isinstance(error, WorkTwinShellError) else "WorkBuddy 本地记录暂不可读，请点击金币刷新"
                if ambiguous:
                    self._cards.clear()
                    self._cursors.clear()
                    self._owner = None
                else:
                    for card in self._cards:
                        card["sync_pending"] = True
                        if card["status"] in {"running", "waiting_user"}:
                            card["last_observed_status"], card["status"] = card["status"], "unknown"
                        card["input_request"]["available"] = False
            return {"provider": self.provider, "observed_at": now, "threads": self._cards, "health": self.health(),
                    "weekly_harvest": self._harvest(), "coverage": {"external_runtime": "workbuddy_local_metadata"}, "error": self._error}

    def _harvest(self):
        today = datetime.fromtimestamp(self.clock()).astimezone()
        monday = (today-timedelta(days=today.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
        week = monday.timestamp()
        prefix = hashlib.sha256(str(self._owner).encode()).hexdigest()[:16]+":"
        return {"count": sum(isinstance(at,(int,float)) and week <= at <= self.clock() for key,at in self._receipts["viewed"].items() if key.startswith(prefix)), "week_start": monday.date().isoformat()}

    def health(self):
        return {"provider": self.provider, "app_server": "online" if self._available else "offline", "usage": {},
                "execution_mode": "workbuddy_observer", "data_source": "local_read_only", "shell_task_count": len(self._cards),
                "workbuddy_running": getattr(self,"_running",None)}

    def diagnostics(self, **_kwargs):
        return {"provider": self.provider, "observed_at": self.clock(), "data_state": "unsupported", "score": {"value": None},
                "assessment": {"code": "workbuddy_local_observer"}}

    def refresh_dashboard(self):
        with self._lock:
            self._cursors.clear()
        return self.list_threads()

    def open_thread(self, thread_id):
        if not valid_id(thread_id):
            raise WorkTwinShellError("WorkBuddy 任务 ID 无效")
        snapshot = self.list_threads()
        if not self._available or not any(c["id"] == thread_id for c in snapshot["threads"]):
            raise WorkTwinShellError("WorkBuddy 任务已变更，请刷新后重试")
        self.opener(thread_id)
        return {"ok": True, "thread_id": thread_id}

    def open_input(self, thread_id, *, turn_id, question_id):
        card = next((c for c in self.list_threads()["threads"] if c["id"] == thread_id), None)
        request = card.get("input_request") if card else None
        if not self._available or not request or not request["available"] or request["target"] != {"turn_id": turn_id, "question_id": question_id}:
            raise WorkTwinShellError("WorkBuddy 提醒已更新，请重新查看")
        self.opener(thread_id)
        return {"ok": True, "thread_id": thread_id}

    def acknowledge_result(self, thread_id, version):
        with self._lock:
            card = next((c for c in self.list_threads()["threads"] if c["id"] == thread_id), None)
            if not self._available or not card or card["result_version"] != version:
                raise WorkTwinShellError("WorkBuddy 结果已更新，请重新查看")
            if card["unread"]:
                raise WorkTwinShellError("WorkBuddy 已打开，未读状态正在同步")
            prefix = hashlib.sha256(str(self._owner).encode()).hexdigest()[:16]+":"
            key = prefix+version
            previous = self._receipts["viewed"].copy()
            self._receipts["viewed"].setdefault(key, self.clock())
            self._receipts["viewed"] = dict(sorted(self._receipts["viewed"].items(), key=lambda item:item[1], reverse=True)[:2000])
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            temporary = None
            try:
                with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.state_path.parent, delete=False) as stream:
                    temporary = Path(stream.name)
                    json.dump(self._receipts, stream)
                os.replace(temporary, self.state_path)
            except OSError as error:
                self._receipts["viewed"] = previous
                if temporary:
                    temporary.unlink(missing_ok=True)
                raise WorkTwinShellError("已读回执保存失败，请刷新确认") from error
            return {"ok": True, "weekly_harvest": self._harvest()}

    def start(self):
        self.list_threads()

    def close(self):
        pass
