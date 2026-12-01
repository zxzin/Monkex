"""Local successful-open metadata; original chats remain owned by Codex."""
import math

from .usage_frequency import valid_thread_id
from .companion_feed import raw_id

DAY = 86400
WINDOW = 7 * DAY
MAX_THREADS = 10000
MAX_OPENS = 4096


def timestamp(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0


def valid_navigation_id(value):
    return valid_thread_id(value) or raw_id(value) is not None


def load(value, now):
    result = {"version": 1, "started_at": now, "serial": 0, "last_thread_id": None, "threads": {}}
    if not isinstance(value, dict) or value.get("version") != 1 or not isinstance(value.get("threads"), dict):
        return result
    if timestamp(value.get("started_at")) and value["started_at"] <= now + 30:
        result["started_at"] = value["started_at"]
    for identity, entry in value["threads"].items():
        if not valid_navigation_id(identity) or not isinstance(entry, dict):
            continue
        at, order = entry.get("last_opened_at"), entry.get("order")
        if not timestamp(at) or at > now + 30 or type(order) is not int or not 0 < order <= 2**53 - 1:
            continue
        opens = entry.get("opens")
        if not isinstance(opens, list):
            continue
        opens = sorted(t for t in opens if timestamp(t) and now - WINDOW < t <= min(at, now + 30))
        omitted_until = entry.get("omitted_until", 0)
        if len(opens) > MAX_OPENS:
            omitted_until = max(opens[-MAX_OPENS-1] + WINDOW, omitted_until if timestamp(omitted_until) else 0)
        result["threads"][identity] = {"last_opened_at": at, "order": order, "opens": opens[-MAX_OPENS:],
                                       "omitted_until": omitted_until if timestamp(omitted_until) else 0}
    if len(result["threads"]) > MAX_THREADS:
        result["threads"] = dict(sorted(result["threads"].items(), key=lambda pair: pair[1]["order"], reverse=True)[:MAX_THREADS])
    result["serial"] = max((row["order"] for row in result["threads"].values()), default=0)
    latest = value.get("last_thread_id")
    if valid_navigation_id(latest) and latest in result["threads"] and result["threads"][latest]["order"] == result["serial"]:
        result["last_thread_id"] = latest
    return result


def record(history, identity, now):
    entry = history["threads"].get(identity)
    # Coalesce adjacent accidental repeats; A -> B -> A remains two opens of A.
    duplicate = (entry and history["last_thread_id"] == identity and 0 <= now - entry["last_opened_at"] < 2)
    if duplicate:
        return False
    if entry is None:
        entry = {"opens": [], "omitted_until": 0}
        history["threads"][identity] = entry
    opens = [at for at in entry["opens"] if now - WINDOW < at <= now + 30]
    opens.append(now)
    if len(opens) > MAX_OPENS:
        entry["omitted_until"] = max(entry["omitted_until"], opens[-MAX_OPENS-1] + WINDOW)
    history["serial"] += 1
    entry.update(opens=opens[-MAX_OPENS:], last_opened_at=now, order=history["serial"])
    history["last_thread_id"] = identity
    if len(history["threads"]) > MAX_THREADS:
        oldest = min(history["threads"], key=lambda key: history["threads"][key]["order"])
        del history["threads"][oldest]
    return True


def snapshot(history, identity, now):
    entry = history["threads"].get(identity, {})
    opens = [at for at in entry.get("opens", []) if now - WINDOW < at <= now + 30]
    return {"source": "monkex_open", "window_days": 7, "available": True,
            "open_count": len(opens), "weighted_score": sum(3 if now-at < DAY else 2 if now-at < 3*DAY else 1 for at in opens),
            "last_opened_at": entry.get("last_opened_at"), "order": entry.get("order", 0),
            "complete": entry.get("omitted_until", 0) <= now, "observed_at": now,
            "tracking_since": history["started_at"]}
