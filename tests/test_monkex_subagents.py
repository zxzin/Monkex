from pathlib import Path
import sqlite3
import tempfile
import time
import unittest
from unittest import mock

from test_work_twin_activity import FeedClient, turn
from twin_shell import subagents
from twin_shell.orchestrator import WorkTwinShell
from twin_shell.runtime_observer import LocalRuntimeObserver


AUTO_FINISH = object()


class SubagentProjectionTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "示例 # projection"
        self.root.mkdir()
        self.now = int(time.time())
        self.metadata = sqlite3.connect(self.root / "state_5.sqlite")
        self.history = sqlite3.connect(self.root / "thread_history_1.sqlite")
        self.addCleanup(self.metadata.close)
        self.addCleanup(self.history.close)
        self.metadata.executescript("""
            CREATE TABLE threads(id TEXT PRIMARY KEY, archived INT, updated_at INT, rollout_path TEXT);
            CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY, status TEXT);
            CREATE INDEX idx_thread_spawn_edges_parent_status ON thread_spawn_edges(parent_thread_id,status);
        """)
        self.history.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE thread_turns(thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER,
                status TEXT, started_at INTEGER, completed_at INTEGER, PRIMARY KEY(thread_id,turn_id));
            CREATE UNIQUE INDEX idx_thread_turns_page ON thread_turns(thread_id,rollout_ordinal);
        """)

    def child(self, parent, child, state=None, *, archived=0, edge="open", age=0):
        with self.metadata:
            self.metadata.execute("INSERT INTO threads VALUES (?,?,?,?)", (child, archived, self.now - age, None))
            self.metadata.execute("INSERT INTO thread_spawn_edges VALUES (?,?,?)", (parent, child, edge))
        if state:
            self.execution(child, state, age=age)

    def execution(self, child, status, *, order=1, age=0, finished_at=AUTO_FINISH):
        if finished_at is AUTO_FINISH:
            finished_at = self.now if status in subagents.TERMINAL else None
        with self.history:
            self.history.execute("INSERT OR REPLACE INTO thread_turns VALUES (?,?,?,?,?,?)",
                                 (child, f"turn-{order}", order, status, self.now - age, finished_at))

    def check_summary(self, parent="parent", **fields):
        defaults = {"running": 0, "stopped": 0, "stopped_recent": 0, "unknown": 0, "partial": False}
        defaults.update(fields.pop("summary", {}))
        now = fields.pop("now", self.now)
        self.assertEqual(subagents.snapshot(self.root, [{"id": parent, **fields}], now=now), {parent: defaults})

    def test_mixed_children_refresh_to_terminal_even_if_edge_stays_open(self):
        self.child("parent", "research", "completed")
        self.child("parent", "builder", "inProgress")
        self.child("sibling", "sibling-agent", "inProgress")
        self.child("builder", "grandchild-agent", "inProgress")
        self.child("parent", "launch-pending")
        self.check_summary(status="running", summary={"running": 1, "stopped": 1, "stopped_recent": 1, "unknown": 1})
        self.execution("builder", "completed")
        self.check_summary(status="running", summary={"stopped": 2, "stopped_recent": 2, "unknown": 1})
        self.execution("builder", "inProgress", order=2)
        self.check_summary(status="running", summary={"running": 1, "stopped": 1, "stopped_recent": 1, "unknown": 1})
        self.check_summary(parent="sibling", status="running", summary={"running": 1})

    def test_closed_and_terminal_are_distinct_from_unconfirmed(self):
        self.child("parent", "closed", edge="closed")
        self.child("parent", "archived", "inProgress", archived=1)
        self.child("parent", "failed", "failed")
        self.child("parent", "interrupted", "interrupted")
        self.child("parent", "old-in-progress", "inProgress", age=subagents.ACTIVITY_LEASE + 1)
        self.child("parent", "waiting-on-user", "waiting")
        self.child("parent", "live", "inProgress")
        stopped = {"stopped": 4, "stopped_recent": 2}
        self.check_summary(status="running", summary={**stopped, "running": 1, "unknown": 2})
        self.check_summary(status="running", sync_pending=True, summary={**stopped, "unknown": 3})
        self.check_summary(status="result_ready", latest_turn_completed_at=self.now,
                           summary={**stopped, "unknown": 3})
        self.check_summary(status="result_ready", latest_turn_completed_at=self.now - 5,
                           summary={**stopped, "running": 1, "unknown": 2})

    def test_recent_stopped_badge_expires_at_24_hours_without_changing_history(self):
        window = subagents.RECENT_STOP_WINDOW_SECONDS
        for child, finished_at in (("old", self.now - window - 1),
                                   ("on-cutoff", self.now - window),
                                   ("in-window", self.now - window + 1)):
            self.child("parent", child)
            self.execution(child, "completed", age=window + 2, finished_at=finished_at)
        self.check_summary(summary={"stopped": 3, "stopped_recent": 1})
        # The next poll in the rolling window loses the badge but retains the count.
        self.check_summary(now=self.now + 1, summary={"stopped": 3, "stopped_recent": 0})

    def test_missing_or_invalid_terminal_time_does_not_enter_recent_bucket(self):
        for idx, (status, finished_at) in enumerate((("completed", None),
                                                    ("completed", "invalid"),
                                                    ("completed", self.now + 1),
                                                    ("completed", self.now - 1),
                                                    ("idle", self.now))):
            child = f"no-stop-time-{idx}"
            self.child("parent", child)
            self.execution(child, status, finished_at=finished_at)
        # Last-updated metadata on a closed edge is no proof of when it ended.
        self.child("parent", "just-touched", edge="closed")
        self.check_summary(summary={"stopped": 6, "stopped_recent": 0})

    def test_explicit_limit_reports_partial_and_missing_projection_fails_soft(self):
        for child in "abc":
            self.child("parent", child, "completed")
        with mock.patch.object(subagents, "MAX_CHILDREN", 2):
            self.check_summary(summary={"stopped": 2, "stopped_recent": 2, "partial": True})
        self.assertEqual(subagents.snapshot(self.root, [{"id": "unrelated"}], now=self.now), {})
        with self.history:
            self.history.execute("DROP TABLE thread_turns")
        self.assertEqual(subagents.snapshot(self.root, [{"id": "parent"}], now=self.now), {})

    def test_feed_updates_without_fetching_child_conversations(self):
        self.child("thread-0", "synthetic-worker", "inProgress")
        client = FeedClient(self.root)
        client.turns = [turn(status="inProgress", text="合成数据")]
        shell = WorkTwinShell(state_path=self.root / "monkex_state.json", client=client,
                              runtime_observer=LocalRuntimeObserver(self.root))
        card, = shell.feed.collect()["threads"]
        self.assertEqual(card["subagents"], {"running": 1, "stopped": 0, "stopped_recent": 0,
                                              "unknown": 0, "partial": False})
        self.execution("synthetic-worker", "completed")
        card, = shell.feed.collect()["threads"]
        self.assertEqual(card["subagents"], {"running": 0, "stopped": 1, "stopped_recent": 1,
                                              "unknown": 0, "partial": False})
        self.assertNotIn("synthetic-worker", repr(card))
        self.assertTrue(all(params.get("threadId") in {None, "thread-0"} for _, params in client.calls))


if __name__ == "__main__":
    unittest.main()
