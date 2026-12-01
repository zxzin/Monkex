"""Antigravity quota from the CLI or the already-open desktop settings page."""
from __future__ import annotations

from datetime import datetime, timezone
import re

from .antigravity_cli_quota import read_cli_quota
from .antigravity_tasks import native_request


SOURCE = "desktop_models"
MODEL = re.compile(r"(?:Gemini(?: [A-Za-z0-9. -]{1,40})?|Claude (?:and|&) GPT models|Gemini 模型|Claude 和 GPT 模型)", re.I)
LIMITS = {"weekly limit remaining": "weekly", "five hour limit remaining": "5h", "5 hour limit remaining": "5h"}
PERCENT = re.compile(r"(\d{1,3}(?:\.\d{1,2})?)\s*%")
REASONS = {"quota_panel_unavailable", "permission_required", "app_unavailable", "unsupported",
           "helper_unavailable", "unavailable", "window_unavailable"}


def _iso(date):
    return date.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _empty(reason):
    return {"state": "unavailable", "source": SOURCE, "observed_at": None, "groups": [],
            "reason": reason if isinstance(reason, str) and reason in REASONS else "unavailable"}


def _parse(result, observed):
    if not isinstance(result, dict) or result.get("ok") is not True:
        return _empty(result.get("code") if isinstance(result, dict) else None)
    lines = result.get("lines")
    if not isinstance(lines, list) or len(lines) > 240:
        return _empty("quota_panel_unavailable")
    groups, group, window = {}, None, None
    for line in lines:
        if not isinstance(line, str):
            continue
        if line.startswith("group:") or line == "section:":
            group = line[6:] if line.startswith("group:") and MODEL.fullmatch(line[6:]) else None
            window = None
        elif limit := LIMITS.get(line.lower().replace("-", " ")):
            window = limit
        elif group and window and (match := PERCENT.fullmatch(line)):
            value = float(match.group(1))
            if 0 <= value <= 100:
                records = groups.setdefault(group, {})
                if window in records:  # An ambiguous reading must not be presented as a current quota.
                    return _empty("quota_panel_unavailable")
                # Only the CLI provides an absolute reset timestamp.
                records[window] = {"label": window, "remaining_percent": value, "resets_at": None}
            window = None
    if not groups:
        return _empty("quota_panel_unavailable")
    return {"state": "fresh", "source": SOURCE, "observed_at": _iso(observed), "reason": None,
            "groups": [{"label": name, "windows": list(windows.values())} for name, windows in groups.items()]}


def read_quota(*, manual=False):
    """Prefer the headless source; passively observe an open Models page as fallback."""
    cli = read_cli_quota(manual=manual)
    if cli["state"] in {"fresh", "stale"} or cli["reason"] == "refreshing":
        return cli
    desktop = _parse(native_request("quota"), datetime.now(timezone.utc))
    return desktop if desktop["state"] == "fresh" else cli
