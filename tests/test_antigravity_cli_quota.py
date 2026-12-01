from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
import json
import os
import sys
import threading
import time
import unittest

from twin_shell import antigravity_cli_quota as agy


NOW = datetime(2026, 11, 27, 12, 30, tzinfo=timezone.utc)
FIXTURE = Path(__file__).with_name("fixtures") / "antigravity_usage.json"


def payload():
    return json.loads(FIXTURE.read_text())


def parse(data):
    return agy._response(agy._Output(0, json.dumps(data).encode()), NOW)[0]


class ParserTests(unittest.TestCase):
    def test_fixture_preserves_real_zero_full_balance_reset_and_argon(self):
        snapshot = parse(payload())
        self.assertEqual((snapshot["state"], snapshot["source"], snapshot["observed_at"]),
                         ("fresh", "agy_cli", "2026-11-27T12:30:00Z"))
        gemini, partner, argon = snapshot["groups"]
        self.assertEqual([g["label"] for g in (gemini, partner, argon)], ["Gemini Models", "Claude and GPT models", "Argon"])
        self.assertEqual(gemini["windows"], [
            {"label": "weekly", "remaining_percent": 61, "resets_at": "2026-12-01T08:00:00Z"},
            {"label": "5h", "remaining_percent": 0, "resets_at": "2026-11-27T12:33:00Z"},
        ])
        self.assertEqual(partner["windows"], [{"label": "weekly", "remaining_percent": 100, "resets_at": None}])
        self.assertEqual(argon["windows"][0]["remaining_percent"], 10)
        self.assertNotIn("account", repr(snapshot))

    def test_cli_uses_the_same_whole_percent_display_as_models(self):
        data = payload()
        buckets = data["command"]["data"]["groups"][0]["buckets"]
        buckets[0]["remaining_fraction"] = 0.8685949444770813
        buckets[1]["remaining_fraction"] = 0.50071120262146
        self.assertEqual([window["remaining_percent"] for window in parse(data)["groups"][0]["windows"]], [87, 51])

    def test_groups_may_be_absent_and_tiers_may_have_only_one_window(self):
        data = payload()
        data["command"]["data"]["groups"] = [data["command"]["data"]["groups"][1]]
        self.assertEqual(parse(data)["groups"][0]["windows"][0]["label"], "weekly")
        data["command"]["data"]["groups"] = []
        self.assertEqual(parse(data), agy._empty("cli_quota_unavailable"))
        del data["command"]["data"]["groups"]
        self.assertEqual(parse(data), agy._empty("cli_invalid_response"))

    def test_elapsed_window_is_omitted_independently_at_and_after_reset(self):
        for elapsed, survivor in (("5h", "weekly"), ("weekly", "5h")):
            for delta in (timedelta(0), timedelta(seconds=1)):
                with self.subTest(elapsed=elapsed, delta=delta):
                    data = payload()
                    buckets = data["command"]["data"]["groups"][0]["buckets"]
                    expired = next(b for b in buckets if b["window"] == elapsed)
                    expired["reset_time"] = (NOW - delta).isoformat()
                    buckets.sort(key=lambda b: b["window"] != elapsed)
                    snapshot = parse(data)
                    self.assertEqual(snapshot["state"], "fresh")
                    self.assertEqual([w["label"] for w in snapshot["groups"][0]["windows"]], [survivor])
                    self.assertEqual(snapshot["groups"][1:], parse(payload())["groups"][1:])

    def test_all_elapsed_windows_return_unavailable(self):
        data = payload()
        groups = data["command"]["data"]["groups"]
        groups[:] = groups[:1]
        for bucket in groups[0]["buckets"]:
            bucket["reset_time"] = NOW.isoformat()
        self.assertEqual(parse(data), agy._empty("cli_quota_unavailable"))

    def test_elapsed_window_still_rejects_duplicates_and_invalid_balances(self):
        for duplicate_first in (True, False):
            with self.subTest(duplicate_first=duplicate_first):
                data = payload()
                buckets = data["command"]["data"]["groups"][0]["buckets"]
                expired = {**buckets[0], "reset_time": NOW.isoformat()}
                buckets.insert(0 if duplicate_first else len(buckets), expired)
                self.assertEqual(parse(data), agy._empty("cli_invalid_response"))
        data = payload()
        data["command"]["data"]["groups"][0]["buckets"][0].update(
            reset_time=NOW.isoformat(), remaining_fraction=-0.25)
        self.assertEqual(parse(data), agy._empty("cli_invalid_response"))

    def test_requires_success_command_and_no_conversation_or_model_usage(self):
        for change in ({"status": "ERROR"}, {"command": {"name": "model", "data": {"groups": []}}}):
            with self.subTest(change=change):
                self.assertEqual(parse({**payload(), **change}), agy._empty("cli_invalid_response"))
        for change in ({"num_turns": 1}, {"conversation_id": "synthetic"}, {"usage": {"total_tokens": 1}},
                       {"denied_actions": [{"action": "command"}]}):
            with self.subTest(change=change):
                self.assertEqual(parse({**payload(), **change}), agy._empty("cli_command_incompatible"))
        joined = b"startup output\n" + json.dumps(payload()).encode() + b'\n{"num_turns":1}'
        self.assertEqual(agy._response(agy._Output(0, joined), NOW)[0], agy._empty("cli_command_incompatible"))

    def test_untrusted_buckets_never_turn_into_zero_or_distorted_windows(self):
        for change in ({"reset_time": None}, {"reset_time": "0001-01-01T00:00:00Z"}, {"reset_time": "not a time"},
                       {"reset_time": "2026-12-27T12:30:00Z"}, {"remaining_fraction": None}, {"remaining_fraction": True},
                       {"remaining_fraction": -1}, {"remaining_fraction": 90}, {"remaining_fraction": float("nan")},
                       {"remaining_fraction": "0.3"}, {"disabled": "false"}):
            with self.subTest(change=change):
                data = payload()
                data["command"]["data"]["groups"][0]["buckets"][1].update(change)
                self.assertEqual(parse(data), agy._empty("cli_invalid_response"))
        data = payload()
        group = data["command"]["data"]["groups"][0]
        group["buckets"].append(group["buckets"][1])
        self.assertEqual(parse(data), agy._empty("cli_invalid_response"))

    def test_startup_logs_errors_and_timeout_are_not_exposed(self):
        fixture = json.dumps(payload()).encode()
        self.assertEqual(agy._response(agy._Output(0, b"startup\n" + fixture + b"\n"), NOW)[0]["state"], "fresh")
        for stdout, stderr, timed_out, reason in (
                (b"", b"Authentication required. Please visit the URL", True, "cli_signed_out"),
                (b"", b'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429}', False, "cli_rate_limited"),
                (b'{"status":"ERROR","error":"connection refused"}', b"", False, "cli_network_unavailable"),
                (b"", b'AGY_ERROR: {"status":"PERMISSION_DENIED","error_code":403}', False, "cli_quota_unavailable"),
                (b"", b"", True, "cli_network_unavailable"),
                (fixture, b"", False, "cli_invalid_response")):
            with self.subTest(reason=reason):
                self.assertEqual(agy._response(agy._Output(1, stdout, stderr, timed_out), NOW)[0], agy._empty(reason))

    def test_account_proof_stays_internal_and_is_never_inferred_from_logs(self):
        data = payload()
        data["command"]["data"]["account_id"] = "synthetic-account@example.invalid"
        good, account = agy._response(agy._Output(0, json.dumps(data).encode()), NOW)
        failed, same_account = agy._response(agy._Output(1, stderr=b'AGY_ERROR: {"error_code":503,'
                                                                   b'"account_id":"synthetic-account@example.invalid"}'), NOW)
        self.assertIsNotNone(account)
        self.assertEqual(account, same_account)
        self.assertNotIn("example.invalid", repr((good, failed)))
        self.assertIsNone(agy._response(agy._Output(1, stderr=b"connection refused: synthetic-account@example.invalid"), NOW)[1])


class ProbeTests(unittest.TestCase):
    @unittest.skipUnless(os.name == "posix", "POSIX probe guards")
    def test_fixed_safe_versioned_command_and_environment(self):
        fixture = json.dumps(payload()).encode()
        over = {"PATH": "/unsafe", "GEMINI_API_KEY": "synthetic", "GOOGLE_API_KEY": "synthetic",
                "GOOGLE_GEMINI_BASE_URL": "https://example.invalid", "AGY_ADC_AUTH": "true", "GOOGLE_APPLICATION_CREDENTIALS": "abc",
                "ANTIGRAVITY_HOME": "/custom", "HTTP_PROXY": "https://example.invalid", "DYLD_INSERT_LIBRARIES": "abc"}
        with patch.object(agy.sys, "platform", "darwin"), patch.dict(os.environ, over), \
                patch.object(agy, "datetime", wraps=datetime) as clock, \
                patch.object(agy.tempfile, "TemporaryDirectory", side_effect=lambda **_: TemporaryDirectory()), \
                patch.object(agy, "_neutral", return_value=True), patch.object(agy, "_settings_allow_usage", return_value=True), \
                patch.object(agy, "_profile", return_value=agy.NO_BROWSER_PROFILE), \
                patch.object(agy, "_binary", return_value=Path("/fixture/.local/bin/agy")), \
                patch.object(agy, "_stat_identity", return_value=(0, 0, 0, 0, 0)), \
                patch.object(agy, "_run", side_effect=[agy._Output(0), agy._Output(0, b"agy version 1.1.11\n"),
                                                     agy._Output(0, fixture)]) as run:
            clock.now.return_value = NOW
            self.assertEqual(agy.CliQuotaReader().read()["state"], "fresh")
        calls = [call.args for call in run.call_args_list]
        self.assertEqual(calls[0][0][0], "/usr/bin/codesign")
        self.assertIn("EQHXZ8M8AV", calls[0][0][3])
        self.assertEqual(calls[1][0], ("/usr/bin/sandbox-exec", "-p", agy.NO_BROWSER_PROFILE, Path("/fixture/.local/bin/agy"), "--version"))
        self.assertEqual(calls[2][0][4:], agy.USAGE_ARGS)
        self.assertEqual(calls[2][3], 25)
        self.assertTrue(run.call_args_list[2].kwargs["stop_on_signin"])
        for _, cwd, env, _ in calls:
            self.assertNotEqual(cwd, Path.cwd())
            self.assertEqual(env["AGY_CLI_DISABLE_AUTO_UPDATE"], "true")
            self.assertEqual(env["BROWSER"], "/usr/bin/false")
            self.assertNotEqual(env["PATH"], over["PATH"])
            self.assertTrue((set(over) - {"PATH"}).isdisjoint(env))

    @unittest.skipUnless(os.name == "posix", "POSIX probe guards")
    def test_no_usage_command_before_signature_version_and_settings_pass(self):
        runs = (agy._Output(0), agy._Output(0, b"agy version 1.1.10"))
        for signature, version, settings, reason, enabled_runs in (
            (agy._Output(1), agy._Output(0, b"1.5.18"), (True, True), "cli_unavailable", 1),
            (*runs, (True, True), "cli_version_unsupported", 2),
            (*runs, (False, False), "cli_settings_restricted", 0),
            (agy._Output(0), agy._Output(0, b"1.5.18"), (True, False), "cli_settings_restricted", 2),
        ):
            with self.subTest(reason=reason), patch.object(agy.sys, "platform", "darwin"), \
                    patch.object(agy.tempfile, "TemporaryDirectory", side_effect=lambda **_: TemporaryDirectory()), \
                    patch.object(agy, "_neutral", return_value=True), patch.object(agy, "_settings_allow_usage", side_effect=settings), \
                    patch.object(agy, "_profile", return_value=agy.NO_BROWSER_PROFILE), \
                    patch.object(agy, "_binary", return_value=Path("/fixture/.local/bin/agy")), \
                    patch.object(agy, "_stat_identity", return_value=(0, 0, 0, 0, 0)), \
                    patch.object(agy, "_run", side_effect=[signature, version]) as run:
                self.assertEqual(agy.CliQuotaReader().read(), agy._empty(reason))
                self.assertEqual(run.call_count, enabled_runs)
                self.assertFalse(any("/usage" in call.args[0] for call in run.call_args_list))

    def test_version_floor_and_prereleases(self):
        for version in (b"1.1.10", b"1.1.11-rc.1", b"2.0.0-preview", b"bad version 99.2.3", b"v1.2.3-other"):
            self.assertFalse(agy._stable_version(agy._Output(0, version)))
        for version in (b"1.1.11", b"agy version v1.5.18", b"1.2.3+build.1"):
            self.assertTrue(agy._stable_version(agy._Output(0, version)))
        self.assertFalse(agy._stable_version(agy._Output(None, b"1.5.18")))
        self.assertFalse(agy._stable_version(agy._Output(0, b"1.5.18", timeout=True)))

    @unittest.skipUnless(os.name == "posix", "POSIX process and config guards")
    def test_user_settings_links_providers_and_custom_slash_routes_are_fail_closed(self):
        with TemporaryDirectory() as directory:
            home = Path(directory).resolve()
            own = home / ".gemini/antigravity-cli/settings.json"
            shared = home / ".gemini/config/config.json"
            own.parent.mkdir(parents=True)
            shared.parent.mkdir()
            self.assertTrue(agy._settings_allow_usage(home))
            for config in ({"disableSlashCommands": True}, {"disableSlashCommands": "false"}, {"modelProvider": "gemini"},
                           {"gcp": {"unrelated-field": "synthetic"}}):
                own.write_text(json.dumps(config))
                self.assertFalse(agy._settings_allow_usage(home))
            own.write_text('{"disableSlashCommands":false,"unknownPreference":"ignored"}')
            shared.write_text('{"userSettings":{"enableAdc":true}}')
            self.assertFalse(agy._settings_allow_usage(home))
            shared.unlink()
            self.assertTrue(agy._settings_allow_usage(home))
            own.unlink()
            own.symlink_to(home / "synthetic-unreadable-target")
            self.assertFalse(agy._settings_allow_usage(home))

    @unittest.skipUnless(sys.platform == "darwin", "macOS sandbox")
    def test_parent_customizations_remain_intact_and_probe_cannot_read_them(self):
        with TemporaryDirectory() as directory:
            home = Path(directory).resolve()
            usage_skill = home / ".gemini/config/skills/usage/SKILL.md"
            usage_skill.parent.mkdir(parents=True)
            usage_skill.write_text("synthetic local skill")
            self.assertTrue(agy._settings_allow_usage(home))
            sandbox = ("/usr/bin/sandbox-exec", "-p", agy._profile(home))
            result = agy._run((*sandbox, "/bin/cat", usage_skill), home, agy._environment(home), 2)
            self.assertNotEqual(result.code, 0)
            self.assertFalse(result.stdout)
            self.assertEqual(usage_skill.read_text(), "synthetic local skill")

    @unittest.skipUnless(os.name == "posix", "POSIX trust checks")
    def test_trust_checks_reject_wrappers_in_path_and_workspace_markers(self):
        with TemporaryDirectory() as directory:
            home = Path(directory).resolve()
            trusted_path = home / ".local/bin/agy"
            trusted_path.parent.mkdir(parents=True)
            with self.assertRaises(FileNotFoundError):
                agy._binary(home)
            trusted_path.symlink_to(sys.executable)
            with self.assertRaises(PermissionError):
                agy._binary(home)
            self.assertTrue(agy._neutral(home))
            (home / ".agents").mkdir()
            self.assertFalse(agy._neutral(home))

    @unittest.skipUnless(os.name == "posix", "POSIX process groups")
    def test_deadline_caps_capture_and_kills_descendants(self):
        with TemporaryDirectory() as directory:
            cwd = Path(directory)
            shell = ("/bin/sh", "-c", "( sleep 0.6; touch descendant-survived ) & wait")
            self.assertTrue(agy._run(shell, cwd, agy._environment(cwd), 0.15).timeout)
            time.sleep(0.65)
            self.assertFalse((cwd / "descendant-survived").exists())
            flood = (sys.executable, "-c", f"print('a'*{agy.MAX_OUTPUT + 100})")
            self.assertTrue(agy._run(flood, cwd, agy._environment(cwd), 2).truncated)
            signin = ("/bin/sh", "-c", "echo 'Authentication required. Please visit the URL' >&2; sleep 4")
            started = time.monotonic()
            result = agy._run(signin, cwd, agy._environment(cwd), 3, stop_on_signin=True)
            self.assertLess(time.monotonic() - started, 2)
            self.assertEqual(agy._response(result, NOW)[0], agy._empty("cli_signed_out"))


class ReaderTests(unittest.TestCase):
    def reader(self, *samples):
        reader = agy.CliQuotaReader()
        query = patch.object(reader, "_query", side_effect=samples)
        self.addCleanup(query.stop)
        return reader, query.start()

    def test_uses_stale_only_with_matching_account_and_unexpired_reset(self):
        success = parse(payload())
        proof = b"stable matched account proof"
        reader, query = self.reader((success, proof), (agy._empty("cli_network_unavailable"), proof))
        self.assertEqual(reader.read()["state"], "fresh")
        self.assertEqual(reader.read()["reason"], "refreshing")
        reader._next = 0
        with patch.object(agy, "datetime", wraps=datetime) as clock:
            clock.now.return_value = NOW + timedelta(minutes=4)
            stale = reader.read()
        self.assertEqual((stale["state"], stale["observed_at"], stale["reason"]),
                         ("stale", "2026-11-27T12:30:00Z", "cli_network_unavailable"))
        self.assertEqual([(group["label"], group["windows"][0]["label"]) for group in stale["groups"]],
                         [("Gemini Models", "weekly"), ("Argon", "5h")])
        self.assertEqual(len(stale["groups"][0]["windows"]), 1)
        self.assertEqual(query.call_count, 2)

    def test_unbound_switched_expired_or_signedout_never_reuses_quota(self):
        for before, after, reason, expired in ((None, None, "cli_network_unavailable", False),
                                                (b"a", b"b", "cli_network_unavailable", False),
                                                (b"a", None, "cli_signed_out", False),
                                                (b"a", b"a", "cli_network_unavailable", True)):
            with self.subTest(before=before, after=after, reason=reason, expired=expired):
                reader, query = self.reader((parse(payload()), before), (agy._empty(reason), after))
                reader.read()
                reader._next = 0
                if expired:
                    key, observed, success = reader._previous
                    reader._previous = key, observed - agy.MAX_STALE_SECONDS, success
                self.assertEqual(reader.read(), agy._empty(reason))
                self.assertIsNone(reader._previous)
                if reason == "cli_signed_out":
                    reader._next = 0
                    self.assertEqual(reader.read(), agy._empty(reason))
                    self.assertEqual(query.call_count, 2)

    def test_model_turn_stops_probes_and_parallel_refresh_does_not_reenter(self):
        reader = agy.CliQuotaReader()
        began, finish = threading.Event(), threading.Event()

        def slow_query():
            began.set()
            finish.wait(2)
            return agy._empty("cli_command_incompatible"), None

        with patch.object(reader, "_query", side_effect=slow_query) as query:
            worker = threading.Thread(target=reader.read)
            worker.start()
            try:
                self.assertTrue(began.wait(1))
                self.assertEqual(reader.read(), agy._empty("refreshing"))
            finally:
                finish.set()
                worker.join(2)
            reader._next = 0
            self.assertEqual(reader.read(), agy._empty("cli_command_incompatible"))
            self.assertEqual(reader.read(manual=True), agy._empty("cli_command_incompatible"))
            query.assert_called_once()

    def test_sign_in_can_be_rechecked_manually_without_reopening_a_loop(self):
        reader, query = self.reader((agy._empty("cli_signed_out"), None), (parse(payload()), None))
        self.assertEqual(reader.read()["reason"], "cli_signed_out")
        self.assertEqual(reader.read(manual=True)["reason"], "cli_signed_out")
        reader._signin_retry = 0
        self.assertEqual(reader.read()["reason"], "cli_signed_out")
        self.assertEqual(reader.read(manual=True)["state"], "fresh")
        self.assertEqual(query.call_count, 2)


if __name__ == "__main__":
    unittest.main()
