"""Read quota from the official Antigravity CLI without starting an agent task."""
from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import re
import selectors
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time


SOURCE = "agy_cli"
USAGE_ARGS = ("-p", "/usage", "--output-format", "json", "--print-timeout", "20s", "--disable-slash-commands=false")
MINIMUM_VERSION = (1, 1, 11)
REFRESH_SECONDS = 60
MANUAL_SIGNIN_RETRY_SECONDS = 5
MAX_STALE_SECONDS = 180
MAX_OUTPUT = 128 * 1024
WINDOWS = {"weekly": 7 * 86400, "5h": 5 * 3600}
ZERO_TIME = datetime.min.replace(tzinfo=timezone.utc)
GROUPS = {"gemini models": "Gemini Models", "claude and gpt models": "Claude and GPT models",
          "claude & gpt models": "Claude and GPT models", "argon": "Argon", "argon models": "Argon",
          "orchestrator (argon)": "Argon"}
VERSION = re.compile(r"(?:agy(?: version)?\s+)?v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:\+[a-z\d.-]+)?", re.I)
RFC3339 = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})")
GOOGLE_SIGNATURE = 'identifier "cli" and anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"'
# Documented SSH authentication prints a URL. The OS profile also blocks the
# macOS browser launch path, so this background probe never drives that UI.
NO_BROWSER_PROFILE = ('(version 1)(allow default)(deny process-exec (literal "/usr/bin/open"))'
                      '(deny mach-lookup (global-name "com.apple.lsd.open")'
                      ' (global-name "com.apple.LaunchServices"))')
SIGN_IN = re.compile(rb"not (?:logged|signed) in|not[- ]authenticated|unauthenticated|"
                     rb"(?:please |must )(?:log|sign) in|authentication required|no credentials|"
                     rb"run agy login|waiting for authentication", re.I)
NETWORK = re.compile(rb"deadline exceeded|timed? ?out|connection (?:reset|refused)|"
                     rb"network (?:is unreachable|error)|temporary failure|no such host|"
                     rb"transport is closing|tls handshake|unexpected eof", re.I)
TRANSIENT = {"cli_network_unavailable", "cli_rate_limited"}
SETTINGS_KEYS = {"disableslashcommands", "modelprovider", "gcp", "usersettings", "enableadc"}
CUSTOMIZATIONS = ("commands", "skills", "plugins", "hooks.json", "skills.json", "plugins.json", "mcp_config.json")


def _iso(date):
    return date.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _empty(reason):
    return {"state": "unavailable", "source": SOURCE, "reason": reason, "groups": [], "observed_at": None}


def _time(value):
    if not isinstance(value, str) or not RFC3339.fullmatch(value):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)
    except (ValueError, OverflowError):
        return None


def _unique_json(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("ambiguous JSON")
        result[key] = value
    return result


def _objects(output):
    """One JSON object with optional startup logs, or JSON diagnostics per line."""
    def decode(raw):
        try:
            value = json.loads(raw, object_pairs_hook=_unique_json)
            return value if isinstance(value, dict) else None
        except (ValueError, RecursionError):
            return None

    if value := decode(output):
        yield value
        return
    for line in output.splitlines():
        line = line.strip().removeprefix(b"AGY_ERROR:").lstrip()
        if line.startswith(b"{") and (value := decode(line)):
            yield value


def _model_turn(payload):
    counters = payload.get("usage", {})
    return (payload.get("conversation_id", "") != "" or
            type(payload.get("num_turns", 0)) is not int or payload.get("num_turns", 0) != 0 or
            not isinstance(counters, dict) or any(
                type(value) is not int or value != 0 for key, value in counters.items() if key.endswith("_tokens")) or
            bool(payload.get("denied_actions")))


def _quota_groups(data, observed):
    groups = data.get("groups")
    if not isinstance(groups, list) or len(groups) > 16:
        raise ValueError("invalid groups")
    result = {}
    for group in groups:
        if not isinstance(group, dict) or not isinstance(group.get("name"), str):
            raise ValueError("invalid group")
        name = GROUPS.get(group["name"].strip().lower())
        if name is None:
            continue
        buckets = group.get("buckets")
        if name in result or not isinstance(buckets, list) or len(buckets) > 16:
            raise ValueError("invalid buckets")
        windows = result[name] = {}
        seen_labels = set()
        for bucket in buckets:
            if not isinstance(bucket, dict) or type(bucket.get("disabled", False)) is not bool:
                raise ValueError("invalid bucket")
            if bucket.get("disabled"):
                continue
            label = bucket.get("window")
            if not isinstance(label, str):
                raise ValueError("invalid window")
            if label not in WINDOWS:
                continue
            if label in seen_labels:
                raise ValueError("duplicate window")
            seen_labels.add(label)
            fraction = bucket.get("remaining_fraction")
            if type(fraction) not in (int, float) or not 0 <= fraction <= 1:
                raise ValueError("invalid fraction")
            raw_reset = bucket.get("reset_time")
            reset = _time(raw_reset)
            if raw_reset not in (None, "") and (reset is None or reset == ZERO_TIME or
                                                reset > observed + timedelta(seconds=WINDOWS[label] + 3600)):
                raise ValueError("invalid reset")
            # An empty quota response can default to a numeric zero. A current
            # reset date anchors a zero balance to a real enabled quota window.
            if fraction == 0 and reset is None:
                raise ValueError("unconfirmed exhausted window")
            # The CLI can report an elapsed bucket beside a still-current window.
            if reset is not None and reset <= observed:
                continue
            percent = 0 if fraction == 0 else max(1, math.ceil(fraction * 100 - 1e-10))
            windows[label] = {"label": label, "remaining_percent": percent,
                              "resets_at": _iso(reset) if reset else None}
    return [{"label": name, "windows": list(windows.values())} for name, windows in result.items() if windows]


def _scope(data):
    # Standard /usage output has no account identity. A stable, explicit CLI
    # account ID is the only optional identity proof; absent proof disables reuse.
    value = data.get("account_id")
    if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9._@-]{3,254}", value):
        return sha256(value.encode("ascii")).digest()
    return None


@dataclass(frozen=True)
class _Output:
    code: int | None = None
    stdout: bytes = b""
    stderr: bytes = b""
    timeout: bool = False
    truncated: bool = False


def _response(output, observed):
    values = list(_objects(output.stdout))
    if any(_model_turn(value) for value in values):
        return _empty("cli_command_incompatible"), None
    diagnostics = values + list(_objects(output.stderr))
    log = output.stderr + b"\n" + (output.stdout if not values else b"")
    if SIGN_IN.search(log) or any(value.get("status") == "UNAUTHENTICATED" or value.get("error_code") == 401
                                  for value in diagnostics):
        return _empty("cli_signed_out"), None
    if output.truncated:
        return _empty("cli_invalid_response"), None
    for value in diagnostics:
        status, code = value.get("status"), value.get("error_code")
        if status == "RESOURCE_EXHAUSTED" or code == 429:
            return _empty("cli_rate_limited"), _scope(value)
        if status == "PERMISSION_DENIED" or code == 403:
            return _empty("cli_quota_unavailable"), None
        if status in ("UNAVAILABLE", "DEADLINE_EXCEEDED") or type(code) is int and 500 <= code < 600:
            return _empty("cli_network_unavailable"), _scope(value)
        error = value.get("error")
        if isinstance(error, str):
            if SIGN_IN.search(error.encode("utf-8", "replace")):
                return _empty("cli_signed_out"), None
            if NETWORK.search(error.encode("utf-8", "replace")):
                return _empty("cli_network_unavailable"), _scope(value)
    if output.timeout or NETWORK.search(log):
        return _empty("cli_network_unavailable"), None
    if output.code != 0 or len(values) != 1 or values[0].get("status") != "SUCCESS":
        return _empty("cli_invalid_response"), None
    command = values[0].get("command")
    if not isinstance(command, dict) or command.get("name") != "usage" or not isinstance(command.get("data"), dict):
        return _empty("cli_invalid_response"), None
    data = command["data"]
    try:
        groups = _quota_groups(data, observed)
    except ValueError:
        return _empty("cli_invalid_response"), None
    if not groups:
        return _empty("cli_quota_unavailable"), None
    return {"state": "fresh", "source": SOURCE, "reason": None, "groups": groups, "observed_at": _iso(observed)}, _scope(data)


def _environment(home):
    # A positive allowlist strips inherited keys, custom endpoints, ADC/GCP,
    # app data overrides, login shell startup, and dynamic loader variables.
    return {"HOME": str(home), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8", "TERM": "dumb",
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "BROWSER": "/usr/bin/false",
            "SSH_CONNECTION": "127.0.0.1 0 127.0.0.1 0", "SSH_CLIENT": "127.0.0.1 0 0",
            "AGY_CLI_DISABLE_AUTO_UPDATE": "true"}


def _binary(home):
    # Google's default bootstrap location. Custom paths, wrappers and symlinks
    # are deliberately outside this background operation's trust scope.
    binary = home / ".local/bin/agy"
    for path in (binary, binary.parent, binary.parent.parent):
        info = path.lstat()
        if (not (stat.S_ISREG(info.st_mode) if path == binary else stat.S_ISDIR(info.st_mode)) or
                info.st_uid not in (0, os.getuid()) or info.st_mode & 0o022):
            raise PermissionError("unsafe CLI path")
    if not os.access(binary, os.X_OK):
        raise PermissionError("CLI not executable")
    return binary


def _stat_identity(path):
    info = path.lstat()
    return info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns, info.st_mtime_ns


def _settings(path):
    def selected(pairs):
        return _unique_json((key.lower(), value) for key, value in pairs if key.lower() in SETTINGS_KEYS)

    try:
        # Read only canonical policy settings, never follow symlinks into data
        # files, and retain only the few values that can alter command routing.
        if path.resolve() != path:
            raise PermissionError("settings link")
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise ValueError("invalid settings file")
            contents = stream.read(MAX_OUTPUT + 1)
    except FileNotFoundError:
        return {}
    if len(contents) > MAX_OUTPUT:
        raise ValueError("settings limit")
    settings = json.loads(contents, object_pairs_hook=selected)
    if not isinstance(settings, dict):
        raise ValueError("invalid settings")
    return settings


def _settings_allow_usage(home):
    gemini = home / ".gemini"
    cli, shared = gemini / "antigravity-cli", gemini / "config"
    try:
        own, common = _settings(cli / "settings.json"), _settings(shared / "config.json")
        user = common.get("usersettings", {})
        if not isinstance(user, dict):
            return False
        for config in (own, common, user):
            if (config.get("disableslashcommands", False) is not False or config.get("enableadc", False) is not False
                    or config.get("modelprovider") not in (None, "") or config.get("gcp") is not None):
                return False
    except (OSError, ValueError, RecursionError, RuntimeError):
        return False
    return True


def _profile(home):
    # Personal CLI extensions can own slash names or start helper processes.
    # Hide only their discovery paths from this command, preserving existing
    # user customization files and the CLI's normal account configuration.
    gemini = home / ".gemini"
    roots = [base / name for base in (gemini / "antigravity-cli", gemini / "config", gemini) for name in CUSTOMIZATIONS]
    roots.extend((home / ".agents", home / "AGENTS.md", home / "GEMINI.md"))
    deny = " ".join(f"(subpath {json.dumps(str(path), ensure_ascii=False)})"
                    for path in sorted({p for root in roots for p in (root, root.resolve())}))
    return NO_BROWSER_PROFILE + f"(deny file-read* {deny})"


def _run(args, cwd, env, timeout, *, stop_on_signin=False):
    """Read bounded pipes and terminate the process group before returning."""
    with subprocess.Popen(list(map(str, args)), cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True) as child:
        with selectors.DefaultSelector() as pipes:
            pipes.register(child.stdout, selectors.EVENT_READ, 0)
            pipes.register(child.stderr, selectors.EVENT_READ, 1)
            chunks = [bytearray(), bytearray()]
            deadline = time.monotonic() + timeout
            timed_out = truncated = signed_out = False
            try:
                while pipes.get_map():
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        timed_out = True
                        break
                    for key, _ in pipes.select(remaining):
                        block = os.read(key.fd, 8192)
                        if not block:
                            pipes.unregister(key.fileobj)
                            continue
                        chunks[key.data].extend(block)
                        if sum(map(len, chunks)) > MAX_OUTPUT:
                            truncated = True
                            break
                        if stop_on_signin and SIGN_IN.search(chunks[key.data]):
                            signed_out = True
                            break
                    if truncated or signed_out:
                        break
                if not (timed_out or truncated or signed_out):
                    try:
                        child.wait(timeout=max(0, deadline - time.monotonic()))
                    except subprocess.TimeoutExpired:
                        timed_out = True
            finally:
                # The language server or a hung descendant can outlive its
                # leader. Use the private process group even after leader exit.
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait()
        return _Output(child.returncode, bytes(chunks[0]), bytes(chunks[1]), timed_out, truncated)


def _stable_version(output):
    if output.code != 0 or output.timeout or output.truncated:
        return False
    match = VERSION.fullmatch((output.stdout.strip() or output.stderr.strip()).decode("ascii", "replace"))
    return bool(match and tuple(map(int, match.groups())) >= MINIMUM_VERSION)


def _neutral(cwd):
    markers = (".git", ".agents", ".agent", ".gemini", "AGENTS.md", "GEMINI.md", ".mcp.json")
    return not any(os.path.lexists(root / name) for root in (cwd, *cwd.parents) for name in markers)


class CliQuotaReader:
    def __init__(self):
        self._gate = threading.Lock()
        self._next = 0.0
        self._reason = "refreshing"
        self._latched = None
        self._signin_retry = 0.0
        self._previous = None

    def _query(self):
        if sys.platform != "darwin":
            return _empty("cli_unavailable"), None
        import pwd  # macOS account home independent of the app's launch environment.
        home = Path(pwd.getpwuid(os.getuid()).pw_dir).resolve()
        try:
            binary = _binary(home)
            identity = _stat_identity(binary)
        except OSError:
            return _empty("cli_unavailable"), None
        env = _environment(home)
        try:
            with tempfile.TemporaryDirectory(prefix="monkex-agy-quota-", dir="/private/tmp") as directory:
                cwd = Path(directory).resolve()
                if not _neutral(cwd) or not _settings_allow_usage(home):
                    return _empty("cli_settings_restricted"), None
                signature = _run(("/usr/bin/codesign", "--verify", "--strict", "-R=" + GOOGLE_SIGNATURE, binary),
                                 cwd, env, 5)
                if signature.code != 0 or signature.timeout or signature.truncated or _stat_identity(binary) != identity:
                    return _empty("cli_unavailable"), None
                agy = ("/usr/bin/sandbox-exec", "-p", _profile(home), binary)
                if not _stable_version(_run((*agy, "--version"), cwd, env, 5)):
                    return _empty("cli_version_unsupported"), None
                if _stat_identity(binary) != identity or not _settings_allow_usage(home):
                    return _empty("cli_settings_restricted"), None
                raw = _run((*agy, *USAGE_ARGS), cwd, env, 25, stop_on_signin=True)
                return _response(raw, datetime.now(timezone.utc))
        except (OSError, RuntimeError, subprocess.SubprocessError):
            return _empty("cli_unavailable"), None

    def read(self, *, manual=False):
        if not self._gate.acquire(blocking=False):
            return _empty("refreshing")
        try:
            manual_signin_retry = (manual and self._latched == "cli_signed_out" and
                                   time.monotonic() >= self._signin_retry)
            if self._latched and not manual_signin_retry:
                return _empty(self._latched)
            if time.monotonic() < self._next and not manual_signin_retry:
                return _empty(self._reason)
            self._latched = None
            reading, account = self._query()
            reason = reading.get("reason")
            self._next = time.monotonic() + REFRESH_SECONDS
            self._reason = reason or "refreshing"
            if reason in {"cli_signed_out", "cli_command_incompatible"}:
                self._latched = reason
                self._signin_retry = time.monotonic() + MANUAL_SIGNIN_RETRY_SECONDS
            previous, self._previous = self._previous, None
            if reading["state"] == "fresh" and account is not None:
                self._previous = (account, time.monotonic(), deepcopy(reading))
            if reason in TRANSIENT and previous and account is not None and account == previous[0] and \
                    time.monotonic() - previous[1] < MAX_STALE_SECONDS:
                now = datetime.now(timezone.utc)
                groups = []
                for group in previous[2]["groups"]:
                    windows = [window for window in group["windows"]
                               if (reset := _time(window["resets_at"])) and reset > now]
                    if windows:
                        groups.append({**group, "windows": windows})
                if groups:
                    self._previous = previous
                    return {**previous[2], "groups": deepcopy(groups), "state": "stale", "reason": reason}
            return reading
        finally:
            self._gate.release()


read_cli_quota = CliQuotaReader().read
