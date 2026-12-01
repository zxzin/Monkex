import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock

from twin_shell.antigravity_tasks import open_task, read_task_feed


A = "aaaaaaaa-0000-0000-0000-000000000001"
B = "bbbbbbbb-0000-0000-0000-000000000002"
C = "cccccccc-0000-0000-0000-000000000003"


class DesktopConversations(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db = Path(self.temp.name) / "local index.db"
        with sqlite3.connect(self.db) as cx:
            cx.execute("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, status TEXT,"
                       "last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT,"
                       "nesting_depth INTEGER,killed INTEGER, preview TEXT, raw_summary BLOB)")
            for sid, status, parent in [(A, "CASCADE_RUN_STATUS_RUNNING", ""),
                                        (B, "CASCADE_RUN_STATUS_IDLE", ""), (C, "CASCADE_RUN_STATUS_IDLE", A)]:
                cx.execute("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?)",
                           (sid, status, "2026-11-13T01:40:00Z", json.dumps(["file:///work/shared%20project"]),
                            parent, int(bool(parent)), 0, "MUST NEVER BE EXPOSED", b"private"))

    def feed(self, ids, **kwargs):
        rows = [{"id": i, "title": "Same display title"} for i in ids]
        return read_task_feed(request=lambda _: {"ok": True, "rows": rows}, db=self.db, **kwargs)

    def test_scope_dedup_child_and_timestamp(self):
        from datetime import datetime, timezone
        now = datetime(2026, 11, 13, 1, 40, tzinfo=timezone.utc).timestamp()
        items = self.feed([A, A, C, "bad"], now=now)["threads"]
        self.assertEqual([x["id"] for x in items], [A])  # B belongs to another/hidden scope.
        self.assertEqual(items[0]["status"], "running")
        self.assertEqual(items[0]["project_label"], "shared project")
        self.assertIsNone(items[0]["unread"])
        self.assertNotIn("MUST NEVER", str(items))
        self.assertEqual(self.feed([A], now=now + 8*3600)["threads"][0]["status"], "unknown")
        self.assertEqual(self.feed([B])["threads"][0]["status"], "idle")

    def test_same_titles_keep_distinct_ids(self):
        self.assertEqual([x["id"] for x in self.feed([A, B])["threads"]], [A, B])

    def test_unavailable_is_different_from_visible_empty(self):
        self.assertEqual(self.feed([])["state"], "available")
        result = read_task_feed(request=lambda _: {"ok": False, "code": "permission_required"}, db=self.db)
        self.assertEqual(result["state"], "permission_required")
        self.assertEqual(result["threads"], [])

    def test_auxiliary_index_optional_and_readonly(self):
        absent = Path(self.temp.name) / "missing.sqlite"
        rows = [{"id": A, "title": "Visible title"}]
        feed = read_task_feed(request=lambda _: {"ok": True, "rows": rows}, db=absent)
        self.assertFalse(absent.exists())
        self.assertEqual(feed["threads"][0]["status"], "unknown")
        self.assertTrue(feed["threads"][0]["can_open"])

    def test_open_rejects_invalid_targets_without_calling_app(self):
        request = Mock()
        for target in [None, "", "ag:"+A, "../"+A, "https://evil/c/"+A]:
            self.assertFalse(open_task(target, request=request)["ok"])
        request.assert_not_called()

    def test_only_confirmed_exact_destination_succeeds(self):
        for response in [{"ok": True}, {"ok": True, "verified": False, "id": A},
                         {"ok": True, "verified": True, "id": B},
                         {"ok": False, "code": "target_unavailable"}]:
            self.assertFalse(open_task(A, request=Mock(return_value=response))["ok"])
        req = Mock(return_value={"ok": True, "verified": True, "id": A})
        self.assertTrue(open_task(A, request=req)["ok"])
        req.assert_called_once_with("open", A)


if __name__ == "__main__":
    unittest.main()
