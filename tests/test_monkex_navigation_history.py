"""Successful local navigation, independent of result receipts and model runs."""
from copy import deepcopy
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from twin_shell.orchestrator import WorkTwinShell


class Client:
    running = True

    def request(self, method, params=None, **kwargs):
        if method == "thread/read":
            return {"result": {"thread": {"id": params["threadId"], "name": "PRIVATE_TITLE"}}}
        return {"result": {}}


class NavigationHistoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "state.json"
        self.now = 1800000000
        with mock.patch("twin_shell.orchestrator.time.time", return_value=self.now):
            self.shell = WorkTwinShell(state_path=self.path, client=Client())

    def tearDown(self):
        self.tmp.cleanup()

    def opened(self, thread_id, at=None):
        with mock.patch("twin_shell.orchestrator.time.time", return_value=at or self.now), \
                mock.patch("twin_shell.orchestrator.open_codex_thread"):
            return self.shell.open_thread(thread_id)

    def test_success_duplicate_switching_and_fifth_conversation(self):
        first = self.opened("a")
        self.assertEqual(first["navigation"]["open_count"], 1)
        duplicate = self.opened("a", self.now + 1)
        self.assertEqual(duplicate["navigation"]["open_count"], 1)
        for index, identity in enumerate("bcde", 2):
            self.opened(identity, self.now + index)
        again = self.opened("a", self.now + 7)
        self.assertEqual(again["navigation"]["open_count"], 2)
        self.assertEqual(len(self.shell._state["navigation_history_v1"]["threads"]), 5)
        self.assertEqual(again["navigation"]["last_opened_at"], self.now + 7)

    def test_failed_os_dispatch_does_not_record(self):
        with mock.patch("twin_shell.orchestrator.open_codex_thread", side_effect=OSError("unavailable")):
            with self.assertRaises(OSError):
                self.shell.open_thread("a")
        self.assertEqual(self.shell._state.get("navigation_history_v1", {}).get("threads", {}), {})

    def test_history_survives_restart_without_private_titles(self):
        result = self.opened("a")
        with mock.patch("twin_shell.orchestrator.time.time", return_value=self.now + 10):
            restored = WorkTwinShell(state_path=self.path, client=Client())
            self.assertEqual(restored.navigation_snapshot("a")["open_count"], 1)
        self.assertNotIn("PRIVATE_TITLE", self.path.read_text())
        self.assertEqual(result["navigation"]["source"], "monkex_open")

    def test_statistics_save_failure_preserves_successful_navigation(self):
        self.opened("a")
        before = deepcopy(self.shell._state)
        with mock.patch.object(self.shell, "_save_state", side_effect=OSError("disk full")):
            response = self.opened("b", self.now + 10)
        self.assertTrue(response["ok"])
        self.assertFalse(response["navigation_saved"])
        self.assertEqual(self.shell._state, before)

    def test_recent_open_metadata_outlives_counting_window(self):
        self.opened("a")
        with mock.patch("twin_shell.orchestrator.time.time", return_value=self.now + 8 * 86400):
            value = self.shell.navigation_snapshot("a")
        self.assertEqual(value["open_count"], 0)
        self.assertEqual(value["last_opened_at"], self.now)

    def test_feed_snapshot_publishes_latest_navigation_only_for_available_cards(self):
        self.shell._feed_thread = object()
        self.shell._feed_snapshot = {"threads": [{"id": "a", "unread": False}], "health": {}}
        self.shell._feed_at = self.now
        self.opened("a")
        self.opened("unlisted", self.now + 3)
        with mock.patch.object(self.shell, "health", return_value={"app_server": "online"}), \
                mock.patch("twin_shell.orchestrator.time.time", return_value=self.now + 5):
            response = self.shell.list_threads()
        self.assertEqual([card["id"] for card in response["threads"]], ["a"])
        self.assertEqual(response["threads"][0]["navigation"]["open_count"], 1)

    def test_legacy_open_counts_are_not_relabelled_as_new_clicks(self):
        self.path.write_text(json.dumps({"schema_version": 2, "settings": {}, "tasks": {}, "observations": {},
                                         "outbox": {}, "open_frequency": {"a": {"count": 90}}}))
        restored = WorkTwinShell(state_path=self.path, client=Client())
        self.assertEqual(restored.navigation_snapshot("a")["open_count"], 0)

    def test_recent_click_weight_decays_at_day_boundaries(self):
        self.opened("a")
        for days, score in [(0, 3), (1, 2), (3, 1), (7, 0)]:
            with self.subTest(days=days), mock.patch("twin_shell.orchestrator.time.time", return_value=self.now+days*86400):
                value = self.shell.navigation_snapshot("a")
                self.assertEqual(value["weighted_score"], score)

    def test_wrong_thread_identity_preserves_history(self):
        with mock.patch.object(self.shell.client, "request", return_value={"result": {"thread": {"id": "other"}}}), \
                mock.patch("twin_shell.orchestrator.open_codex_thread") as opened:
            with self.assertRaisesRegex(RuntimeError, "定位未确认"):
                self.shell.open_thread("a")
        opened.assert_not_called()
        self.assertEqual(self.shell.navigation_snapshot("a")["open_count"], 0)

    def test_changed_or_malformed_history_schema_fails_closed(self):
        from twin_shell.navigation_history import load
        for malformed in [None, [], {"version": 2, "threads": {}},
                          {"version": 1, "last_thread_id": [], "threads": {"a": {"opens": "private body"}}}]:
            with self.subTest(value=malformed):
                self.assertEqual(load(malformed, self.now)["threads"], {})


if __name__ == "__main__":
    unittest.main()
