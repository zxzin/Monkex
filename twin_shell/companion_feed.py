"""Independent, read-only Antigravity observations for the combined board."""
from copy import deepcopy
from datetime import datetime, timezone
import threading
import time
from uuid import UUID

from .antigravity_cli_quota import MAX_STALE_SECONDS


def raw_id(identifier):
    """Accept exactly the canonical source-qualified ID emitted on the wire."""
    if not isinstance(identifier, str) or not identifier.startswith("ag:"):
        return None
    value = identifier[3:]
    try:
        return value if str(UUID(value)) == value else None
    except ValueError:
        return None


def _tasks():
    from .antigravity_tasks import read_task_feed
    return read_task_feed()


def _quota(*, manual=False):
    from .antigravity_quota import read_quota
    return read_quota(manual=manual)


def _open(value):
    from .antigravity_tasks import open_task
    return open_task(value)


def empty_quota(state):
    return {"state": state, "groups": [], "observed_at": None}


QUOTA_PERIOD = 60
QUOTA_VIEW_TTL = 100  # Covers one normal interval plus the bounded next probe.


def _utc_date(value):
    try:
        date = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return date if date.tzinfo else None
    except (AttributeError, TypeError, ValueError):
        return None


class AntigravityFeed:
    def __init__(self, tasks=_tasks, quota=_quota, opener=_open):
        self._readers = {"tasks": tasks, "quota": quota}
        self._quota_manual = quota is _quota
        self._opener = opener
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._wake = {kind: threading.Event() for kind in self._readers}
        self._workers = []
        self._data = {"state": "loading", "threads": [], "quota": empty_quota("loading")}
        self._quota_expires = 0.0

    def start(self):
        if self._workers:
            return
        for kind, seconds in (("tasks", 10), ("quota", QUOTA_PERIOD)):
            worker = threading.Thread(target=self._loop, args=(kind, seconds),
                                      name=f"monkex-antigravity-{kind}", daemon=True)
            self._workers.append(worker)
            worker.start()

    def _loop(self, kind, seconds):
        self.collect(kind)
        deadline = time.monotonic() + seconds
        while not self._stop.is_set():
            manual = self._wake[kind].wait(max(0, deadline - time.monotonic()))
            self._wake[kind].clear()
            if self._stop.is_set():
                break
            periodic = time.monotonic() >= deadline
            self.collect(kind, manual=manual)
            if periodic:
                deadline = time.monotonic() + seconds

    def collect(self, kind, *, manual=False):
        # A blocked provider never stalls Codex, the UI, or the other reader.
        try:
            value = (self._readers[kind](manual=manual) if kind == "quota" and self._quota_manual
                     else self._readers[kind]())
            if kind == "quota":
                update = {"quota": value if isinstance(value, dict) and isinstance(value.get("groups"), list)
                          else empty_quota("unavailable")}
            else:
                if not isinstance(value, dict) or not isinstance(value.get("threads"), list):
                    raise ValueError("Task list unavailable")
                cards, seen = [], set()
                for item in value["threads"] if value.get("state") in {"available", "partial"} else []:
                    key = "ag:" + str(item.get("id", "")) if isinstance(item, dict) else ""
                    if raw_id(key) and key not in seen:
                        cards.append({**item, "id": key, "provider": "antigravity",
                                      "can_send": False, "can_interrupt": False})
                        seen.add(key)
                update = {"threads": cards, "state": value["state"], "observed_at": time.time(),
                          "error": value.get("error"), "code": value.get("code"), "scope": value.get("scope")}
        except Exception:
            # On a missing source or change of profile, discard the prior identity's data.
            update = ({"threads": [], "state": "unavailable", "observed_at": None, "error": None, "code": None, "scope": None}
                      if kind == "tasks" else {"quota": empty_quota("unavailable")})
        with self._lock:
            if kind == "quota":
                quota = update["quota"]
                now = time.monotonic()
                if quota.get("reason") == "refreshing" and now < self._quota_expires:
                    return
                self._quota_expires = 0.0
                if quota["groups"] and quota.get("state") == "fresh":
                    self._quota_expires = now + QUOTA_VIEW_TTL
                elif quota["groups"] and quota.get("state") == "stale":
                    observed = _utc_date(quota.get("observed_at"))
                    age = (datetime.now(timezone.utc) - observed).total_seconds() if observed else MAX_STALE_SECONDS
                    ttl = min(QUOTA_VIEW_TTL, max(0, MAX_STALE_SECONDS - age))
                    self._quota_expires = now + ttl
            self._data.update(update)

    def snapshot(self):
        with self._lock:
            result = deepcopy(self._data)
            expired = bool(self._quota_expires and time.monotonic() >= self._quota_expires)
        quota = result["quota"]
        if expired:
            result["quota"] = empty_quota("unavailable")
        elif quota.get("state") == "stale":
            now = datetime.now(timezone.utc)

            for group in quota["groups"]:
                group["windows"] = [window for window in group["windows"]
                                    if (reset := _utc_date(window.get("resets_at"))) and reset > now]
            quota["groups"] = [group for group in quota["groups"] if group["windows"]]
            if not quota["groups"]:
                result["quota"] = {**empty_quota("unavailable"), "source": quota.get("source"), "reason": quota.get("reason")}
        return result

    def request_refresh(self):
        for wake in self._wake.values():
            wake.set()

    def close(self):
        self._stop.set()
        for wake in self._wake.values():
            wake.set()

    def open(self, identifier):
        original = raw_id(identifier)
        with self._lock:
            present = any(card["id"] == identifier for card in self._data["threads"])
        if not original or not present:
            return {"ok": False, "error": "对话已变更，请刷新反重力列表。"}
        # The provider independently revalidates the real desktop target before returning success.
        return self._opener(original)
