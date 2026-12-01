"""Current Antigravity desktop sidebar + a narrowly scoped local status lookup.

The sidebar establishes the current user's visible scope. SQLite can enrich those
IDs, never introduce more tasks. No history, prompts, auth data or account files
are read. A click re-resolves an actual app-owned AX link and verifies the final
conversation ID in the foreground desktop window.
"""
from __future__ import annotations

from contextlib import closing
from datetime import datetime
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
from urllib.parse import unquote, urlsplit


UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.ASCII)
ERRORS = {
    "unsupported": "当前平台尚未接入 Antigravity 桌面对话。",
    "app_unavailable": "请打开 Antigravity 桌面客户端。",
    "helper_unavailable": "此版本缺少 Antigravity 桌面读取组件，请更新 Monkex。",
    "permission_required": "请在 macOS「系统设置 → 隐私与安全性 → 辅助功能」中允许 Monkex 读取 Antigravity 侧栏。",
    "window_unavailable": "Antigravity 没有可读取的任务窗口。",
    "client_window_unavailable": "请切换到 Antigravity 主窗口。",
    "sidebar_layout_changed": "暂时无法识别 Antigravity 当前侧栏，请打开任务列表后重试。",
    "sidebar_unavailable": "请在 Antigravity 打开项目侧栏，显示要查看的对话。",
    "invalid_target": "此对话标识无效。",
    "target_unavailable": "该对话已移出当前侧栏。请在 Antigravity 展开项目后刷新。",
    "activate_failed": "未能切换到 Antigravity 窗口，请重试。",
    "press_failed": "该对话入口已变化，请刷新后重试。",
    "target_unconfirmed": "未确认窗口已到达该对话，本次不计入打开记录。",
    "unavailable": "暂时无法读取 Antigravity 桌面窗口。",
}


def valid_id(value):
    return isinstance(value, str) and UUID.fullmatch(value) is not None


def _failure(code):
    return {"ok": False, "code": code, "error": ERRORS.get(code, ERRORS["unavailable"])}


def native_request(command, raw_id=None):
    if command not in {"list", "open", "quota"} or (command == "open" and not valid_id(raw_id)):
        return _failure("invalid_target")
    if sys.platform != "darwin":
        return _failure("unsupported")
    # Installed apps use their own packaged executable. Source checkouts can
    # build once with scripts/build_monkex_release.py --antigravity-helper-only.
    directory = (Path(sys._MEIPASS) if getattr(sys, "frozen", False)
                 else Path(__file__).resolve().parents[1] / "build" / "monkex")
    helper = directory / "monkex-antigravity-access"
    if not helper.is_file():
        return _failure("helper_unavailable")
    args = [str(helper), command] + ([raw_id] if command == "open" else [])
    try:
        result = subprocess.run(args, capture_output=True, timeout=8 if command == "open" else 5)
        if result.returncode or len(result.stdout) > 256 * 1024:
            return _failure("unavailable")
        payload = json.loads(result.stdout)
        if not isinstance(payload, dict):
            return _failure("unavailable")
        if payload.get("ok") is False:
            return _failure(payload.get("code") if isinstance(payload.get("code"), str) else "unavailable")
        return payload
    except (OSError, ValueError, subprocess.SubprocessError):
        return _failure("unavailable")


def _metadata(ids, db):
    if not ids:
        return {}
    path = Path(db).expanduser().resolve()
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.25)) as conn:
        conn.execute("PRAGMA query_only=ON")
        columns = "conversation_id,status,last_modified_time,workspace_uris,parent_conversation_id,nesting_depth,killed"
        rows = conn.execute("SELECT " + columns + " FROM conversation_summaries WHERE conversation_id IN ("
                            + ",".join("?" for _ in ids) + ")", ids)
        return {row[0]: row[1:] for row in rows}


def _time(raw):
    try:
        parsed = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        return parsed.timestamp() if parsed.tzinfo else 0
    except (ValueError, OverflowError, OSError):
        return 0


def _project(raw):
    try:
        paths = json.loads(raw)
        if isinstance(paths, list) and len(paths) == 1 and isinstance(paths[0], str):
            uri = urlsplit(paths[0])
            if uri.scheme == "file" and uri.netloc in {"", "localhost"}:
                return Path(unquote(uri.path)).name[:90]
    except (TypeError, ValueError):
        pass
    return ""


def read_task_feed(*, request=None, db=None, now=None):
    result = (request or native_request)("list")
    rows = result.get("rows")
    if result.get("ok") is not True or not isinstance(rows, list):
        code = result.get("code", "unavailable")
        return {"state": "permission_required" if code == "permission_required" else "unavailable",
                "code": code, "error": ERRORS.get(code, ERRORS["unavailable"]), "threads": []}
    labels = {}
    for row in rows[:512]:
        if isinstance(row, dict) and valid_id(row.get("id")) and row["id"] not in labels:
            title = row.get("title")
            labels[row["id"]] = title.strip()[:190] if isinstance(title, str) else ""
    try:
        meta = _metadata(list(labels), db or Path.home() / ".gemini/antigravity/conversation_summaries.db")
    except (OSError, RuntimeError, sqlite3.Error):
        meta = {}
    cards = []
    clock = time.time() if now is None else now
    for sid, label in labels.items():
        raw, stamp, uris, parent, depth, killed = meta.get(sid, (None,) * 6)
        if parent or depth not in (0, None):
            continue
        timestamp = _time(stamp)
        status = "unknown"
        if raw == "CASCADE_RUN_STATUS_IDLE":
            status = "idle"
        elif raw == "CASCADE_RUN_STATUS_RUNNING" and not killed and 0 <= clock - timestamp < 1200:
            status = "running"
        name = label or "未命名对话"
        project = _project(uris) or "Antigravity"
        cards.append({"id": sid, "provider": "antigravity", "name": name, "title": name,
                      "project_label": project, "project_key": "antigravity:" + project,
                      "status": status, "unread": None, "updated_at": timestamp, "can_open": True,
                      "summary": "", "observation": "Antigravity 当前侧栏"})
    return {"state": "available", "scope": "visible_sidebar", "threads": cards}


def list_tasks():
    feed = read_task_feed()
    if feed["state"] != "available":
        raise OSError(feed["error"])
    return feed["threads"]


def open_task(raw_id, *, request=None):
    if not valid_id(raw_id):
        return _failure("invalid_target")
    result = (request or native_request)("open", raw_id)
    if result.get("ok") is True and result.get("verified") is True and result.get("id") == raw_id:
        return {"ok": True, "id": raw_id, "verified": True}
    return _failure(result.get("code", "target_unconfirmed"))
