from pathlib import Path
from datetime import datetime, timedelta, timezone
import json
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from twin_shell.companion_feed import AntigravityFeed, QUOTA_VIEW_TTL, raw_id
from twin_shell.orchestrator import WorkTwinShell, WorkTwinShellError


ID = "12345678-1234-4234-a234-123456789abc"
AG = "ag:" + ID


class CompanionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.client = Mock(running=False)
        self.client.request.return_value = {"result": {"thread": {"id": ID}}}
        self.tasks = Mock(return_value={"state": "available", "threads": [
            {"id": ID, "title": "same", "status": "running", "unread": None},
            {"id": ID}, {"id": "../unsafe"}]})
        self.quota = Mock(return_value={"state": "fresh", "groups": [], "observed_at": None})
        self.opener = Mock(return_value={"ok": True})
        self.feed = AntigravityFeed(self.tasks, self.quota, self.opener)
        self.feed.collect("tasks")
        self.path = Path(self.tmp.name) / "state.json"
        self.shell = WorkTwinShell(antigravity=self.feed, state_path=self.path, client=self.client)
        self.shell._feed_thread = object()
        self.shell._publish_feed({"threads": [{"id": ID, "title": "same", "status": "running"}]})

    def test_provider_boundaries_same_id_same_title_codex_offline(self):
        result = self.shell.list_threads()
        self.assertEqual([(t["id"], t["status"], t["provider"]) for t in result["threads"]],
                         [(ID, "unknown", "codex"), (AG, "running", "antigravity")])
        self.assertEqual(result["antigravity"]["state"], "available")
        self.assertNotIn("threads", result["antigravity"])
        self.assertEqual(len(self.shell._feed_snapshot["threads"]), 1)
        self.assertEqual(len(self.feed.snapshot()["threads"]), 1)

    def test_namespaces_are_distinct_after_reload(self):
        with patch("twin_shell.orchestrator.open_codex_thread") as open_codex:
            self.shell.open_thread(ID)
            self.shell.open_thread(AG)
            self.opener.assert_called_once_with(ID)
            open_codex.assert_called_once_with(ID)
        restored = WorkTwinShell(client=self.client, state_path=self.path)
        self.assertEqual(restored.navigation_snapshot(ID)["open_count"], 1)
        self.assertEqual(restored.navigation_snapshot(AG)["open_count"], 1)
        self.assertGreater(restored.navigation_snapshot(AG)["order"], restored.navigation_snapshot(ID)["order"])

    def test_failure_does_not_open_or_acknowledge_codex_or_count(self):
        self.opener.return_value = {"ok": False, "error": "请开启辅助功能"}
        with self.assertRaisesRegex(WorkTwinShellError, "辅助功能"):
            self.shell.open_thread(AG)
        with self.assertRaises(WorkTwinShellError):
            self.shell.acknowledge_result(AG, "r1")
        for key in ["ag:" + ID.upper(), "ag:../../invalid", "ag:" + ID.replace("8", "7")]:
            with self.assertRaises(WorkTwinShellError):
                self.shell.open_thread(key)
        self.opener.assert_called_once_with(ID)
        self.client.request.assert_not_called()
        self.assertEqual(self.shell.navigation_snapshot(AG)["open_count"], 0)

    def test_permission_revocation_and_quota_failure_are_independent(self):
        self.feed.collect("quota")
        self.tasks.return_value = {"state": "permission_required", "threads": []}
        self.feed.collect("tasks")
        self.assertEqual(self.feed.snapshot()["threads"], [])
        self.assertEqual(self.feed.snapshot()["quota"]["state"], "fresh")
        self.assertFalse(self.feed.open(AG)["ok"])
        self.quota.side_effect = OSError()
        self.feed.collect("quota")
        self.assertEqual(self.feed.snapshot()["quota"]["groups"], [])
        self.assertEqual(self.feed.snapshot()["state"], "permission_required")
        self.assertIsNone(raw_id(None))

    def test_blocked_quota_does_not_hold_tasks_or_snapshot(self):
        pending, release, observed = threading.Event(), threading.Event(), threading.Event()
        def slow_quota():
            pending.set()
            release.wait(2)
            return {"state": "unavailable", "groups": []}
        def tasks():
            observed.set()
            return {"state": "available", "threads": []}
        feed = AntigravityFeed(tasks, slow_quota)
        try:
            feed.start()
            self.assertTrue(pending.wait(1))
            self.assertTrue(observed.wait(1))
            self.assertEqual(feed.snapshot()["quota"]["state"], "loading")
        finally:
            release.set()
            feed.close()

    def test_targeted_refresh_leaves_codex_connection_untouched(self):
        with patch.object(self.feed, "request_refresh") as request_refresh:
            self.assertEqual(self.shell.refresh_antigravity(), {"ok": True})
            request_refresh.assert_called_once_with()
            self.assertEqual(self.client.mock_calls, [])

    def test_manual_quota_refresh_does_not_move_the_automatic_deadline(self):
        feed = AntigravityFeed()
        clock = [100.0]

        def wake(delay):
            if clock[0] == 100:
                clock[0] = 140.0
                return True
            if clock[0] == 140:
                clock[0] += delay
                return False
            feed._stop.set()
            return True

        event = feed._wake["quota"] = Mock()
        event.wait.side_effect = wake
        with patch("twin_shell.companion_feed.time.monotonic", side_effect=lambda: clock[0]), \
                patch.object(feed, "collect") as collect:
            feed._loop("quota", 60)
        self.assertEqual([call.args for call in event.wait.call_args_list], [(60,), (20,), (60,)])
        self.assertEqual([call.kwargs for call in collect.call_args_list], [{}, {"manual": True}, {"manual": False}])

    def test_throttled_manual_refresh_retains_reading_without_extending_its_lifetime(self):
        fresh = {"state": "fresh", "source": "agy_cli", "reason": None, "groups": [
            {"label": "Gemini Models", "windows": [{"label": "weekly", "remaining_percent": 60, "resets_at": None}]}]}
        cooling = {"state": "unavailable", "source": "agy_cli", "reason": "refreshing", "groups": []}
        self.quota.side_effect = [fresh, cooling, cooling]
        with patch("twin_shell.companion_feed.time.monotonic", return_value=100) as monotonic:
            self.feed.collect("quota")
            monotonic.return_value = 125
            self.feed.collect("quota", manual=True)
            self.assertEqual(self.feed.snapshot()["quota"], fresh)
            monotonic.return_value = 100 + QUOTA_VIEW_TTL
            self.assertEqual(self.feed.snapshot()["quota"]["groups"], [])
            self.feed.collect("quota", manual=True)
            self.assertEqual(self.feed.snapshot()["quota"], cooling)

    def test_stale_window_disappears_at_its_reset_even_without_a_new_poll(self):
        now = datetime(2026, 11, 27, tzinfo=timezone.utc)
        self.quota.return_value = {"state": "stale", "source": "agy_cli", "observed_at": now.isoformat(),
                                   "reason": "cli_network_unavailable", "groups": [{"label": "Gemini Models", "windows": [
                                       {"label": "5h", "remaining_percent": 99, "resets_at": (now + timedelta(seconds=5)).isoformat()}
                                   ]}]}
        with patch("twin_shell.companion_feed.datetime", wraps=datetime) as clock:
            clock.now.return_value = now
            self.feed.collect("quota")
            self.assertEqual(self.feed.snapshot()["quota"]["state"], "stale")
            clock.now.return_value = now + timedelta(seconds=5)
            self.assertEqual(self.feed.snapshot()["quota"]["state"], "unavailable")
            self.assertFalse(self.feed.snapshot()["quota"]["groups"])

    def test_http_encoded_open_and_targeted_refresh_obey_local_write_guard(self):
        from scripts.work_twin_shell import ShellHTTPServer
        with ShellHTTPServer(("127.0.0.1", 0), self.shell) as server:
            worker = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .02}, daemon=True)
            worker.start()
            try:
                base = f"http://127.0.0.1:{server.server_port}"
                def post(path, headers):
                    req = Request(base + path, data=b"{}", headers=headers)
                    with urlopen(req, timeout=2) as response:
                        return json.load(response)
                headers = {"Content-Type": "application/json", "X-Work-Twin": "1"}
                with self.assertRaises(HTTPError) as denied:
                    post("/api/antigravity/refresh", {**headers, "Origin": "https://outside.invalid"})
                self.assertEqual(denied.exception.code, 403)
                denied.exception.close()
                self.assertEqual(post("/api/antigravity/refresh", headers), {"ok": True})
                self.assertTrue(post("/api/threads/ag%3A" + ID + "/open", headers)["ok"])
                self.opener.assert_called_once_with(ID)
                self.client.request.assert_not_called()
            finally:
                server.shutdown()
                worker.join(1)
