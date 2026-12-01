"""Synthetic WorkBuddy storage, isolation and read-only navigation contracts."""
from contextlib import closing
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch

from twin_shell.workbuddy import WorkBuddyShell, WorkBuddyFrequency, Transcript, open_workbuddy_thread, workbuddy_running
from twin_shell.orchestrator import WorkTwinShellError

NOW = datetime(2026,10,30,12,tzinfo=timezone.utc).timestamp()


def record(kind="message", identity="turn-a", age=20, **kwargs):
    return {"type":kind,"id":identity,"sessionId":"task-a","timestamp":datetime.fromtimestamp(NOW-age,timezone.utc).isoformat(),**kwargs}


class WorkBuddyTests(unittest.TestCase):
    def setUp(self):
        self.temporary=tempfile.TemporaryDirectory()
        self.root=Path(self.temporary.name)
        self.path=self.root/"projects"/"demo"/"task-a.jsonl"
        self.path.parent.mkdir(parents=True)
        self.database=self.root/"workbuddy.db"
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("CREATE TABLE sessions(id TEXT,cwd TEXT,user_id TEXT,title TEXT,custom_title TEXT,status TEXT,created_at INTEGER,updated_at INTEGER,last_activity_at INTEGER,deleted_at INTEGER,unread INTEGER,transport TEXT)")
            db.execute("INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",("task-a","/demo/project","owner-a","Demo task",None,"completed",NOW*1000-60000,NOW*1000-1000,NOW*1000-1000,None,1,"local"))
        self.path.write_text(json.dumps(record(role="user",content="PRIVATE_BODY"))+"\n"+json.dumps(record(identity="result-a",age=1,role="assistant",content="PRIVATE_ANSWER"))+"\n")
        self.opener=Mock()
        self.shell=WorkBuddyShell(root=self.root,state_path=self.root/"monkex"/"viewed.json",clock=lambda:NOW,opener=self.opener,running=lambda:True)
        self.env=patch.dict(os.environ,{},clear=False)
        self.env.start()
        os.environ.pop("MONKEX_WORKBUDDY_USER_ID",None)

    def tearDown(self):
        self.env.stop()
        self.temporary.cleanup()

    def update(self,sql,*args):
        with closing(sqlite3.connect(self.database)) as db,db:
            db.execute(sql,args)

    def card(self):
        return self.shell.list_threads()["threads"][0]

    def test_metadata_unread_and_privacy(self):
        before=hashlib.sha256(self.database.read_bytes()).hexdigest()
        feed=self.shell.list_threads()
        card=feed["threads"][0]
        self.assertEqual(card["status"],"result_ready")
        self.assertTrue(card["unread"])
        self.assertEqual(card["updated_at"],NOW-1)
        self.assertEqual(feed["provider"]["id"],"workbuddy")
        self.assertEqual(card["usage_frequency"]["source"],"workbuddy_run")
        self.assertNotIn("PRIVATE_BODY",json.dumps(feed))
        self.assertNotIn("PRIVATE_ANSWER",repr(self.shell._cursors))
        self.assertEqual(hashlib.sha256(self.database.read_bytes()).hexdigest(),before)
        self.assertFalse(self.shell.state_path.exists())

    def test_native_read_flag_is_authoritative(self):
        self.assertTrue(self.card()["unread"])
        self.update("UPDATE sessions SET unread=0")
        self.assertFalse(self.card()["unread"])
        self.update("UPDATE sessions SET unread=1")
        self.assertTrue(self.card()["unread"])

    def test_running_failure_waiting_and_offline(self):
        self.update("UPDATE sessions SET status='working'")
        self.assertEqual(self.card()["status"],"running")
        self.assertFalse(self.card()["unread"])
        self.shell.running=lambda:False
        card=self.card()
        self.assertEqual(card["status"],"unknown")
        self.assertEqual(card["last_observed_status"],"running")
        self.assertTrue(card["sync_pending"])
        self.shell.running=lambda:True
        self.update("UPDATE sessions SET status='waiting_user'")
        self.assertEqual(self.card()["status"],"waiting_user")
        self.update("UPDATE sessions SET status='error'")
        self.assertEqual(self.card()["status"],"failed")
        self.update("UPDATE sessions SET status='Pending'")
        self.assertEqual(self.card()["status"],"unknown")
        self.assertTrue(self.card()["sync_pending"])

    def test_open_navigates_without_counting_or_writing(self):
        before=self.card()["usage_frequency"]["run_count"]
        self.assertTrue(self.shell.open_thread("task-a")["ok"])
        self.opener.assert_called_once_with("task-a")
        self.assertEqual(self.card()["usage_frequency"]["run_count"],before)
        self.assertFalse(self.shell.state_path.exists())
        for bad in ["../task", "x?prompt=run", "x/other", None]:
            with self.assertRaises(WorkTwinShellError):
                self.shell.open_thread(bad)

    def test_result_receipt_requires_native_read_and_current_version(self):
        version=self.card()["result_version"]
        with self.assertRaises(WorkTwinShellError):
            self.shell.acknowledge_result("task-a",version)
        self.update("UPDATE sessions SET unread=0")
        one=self.shell.acknowledge_result("task-a",version)
        two=self.shell.acknowledge_result("task-a",version)
        self.assertEqual(one["weekly_harvest"]["count"],1)
        self.assertEqual(two["weekly_harvest"]["count"],1)
        self.assertNotIn("PRIVATE",self.shell.state_path.read_text())
        with self.path.open("a") as stream:
            stream.write(json.dumps(record(identity="result-b",age=0,role="assistant"))+"\n")
        with self.assertRaises(WorkTwinShellError):
            self.shell.acknowledge_result("task-a",version)

    def test_pending_question_pair_and_fresh_identity(self):
        self.update("UPDATE sessions SET status='working'")
        question=record("function_call",age=0,name="AskUserQuestion",callId="call-a",arguments={"questions":[{"question":"PRIVATE_QUESTION"}]})
        with self.path.open("a") as stream:
            stream.write(json.dumps(question)+"\n")
        card=self.card()
        self.assertTrue(card["input_request"]["pending"])
        self.assertEqual(card["input_request"]["count"],1)
        self.shell.open_input("task-a",turn_id="turn-a",question_id="call-a")
        self.opener.assert_called_once()
        self.assertFalse(self.shell.state_path.exists())
        with self.path.open("a") as stream:
            stream.write(json.dumps(record("function_call_result",age=0,callId="call-a"))+"\n")
        self.assertFalse(self.card()["input_request"]["pending"])
        with self.assertRaises(WorkTwinShellError):
            self.shell.open_input("task-a",turn_id="turn-a",question_id="call-a")

    def test_deleted_task_and_schema_changes_clear_stale_cards(self):
        self.card()
        self.update("UPDATE sessions SET deleted_at=?",NOW*1000)
        self.assertEqual(self.shell.list_threads()["threads"],[])
        self.update("ALTER TABLE sessions RENAME COLUMN unread TO renamed_unread")
        feed=self.shell.list_threads()
        self.assertEqual(feed["threads"],[])
        self.assertIn("格式",feed["error"])

    def test_ambiguous_accounts_fail_closed_and_selection_is_scoped(self):
        self.card()
        self.update("INSERT INTO sessions SELECT 'task-b',cwd,'owner-b','OTHER_ACCOUNT',NULL,status,created_at,updated_at,last_activity_at,deleted_at,unread,transport FROM sessions LIMIT 1")
        feed=self.shell.list_threads()
        self.assertFalse(self.shell._available)
        self.assertEqual(feed["threads"],[])
        os.environ["MONKEX_WORKBUDDY_USER_ID"]="owner-a"
        self.assertEqual([c["id"] for c in self.shell.list_threads()["threads"]],["task-a"])
        os.environ["MONKEX_WORKBUDDY_USER_ID"]="owner-b"
        self.assertEqual([c["id"] for c in self.shell.list_threads()["threads"]],["task-b"])

    def test_missing_source_keeps_running_task_pending(self):
        self.update("UPDATE sessions SET status='working'")
        self.card()
        self.database.rename(self.root/"offline.db")
        card=self.card()
        self.assertTrue(card["sync_pending"])
        self.assertEqual(card["status"],"unknown")
        self.assertEqual(self.shell.health()["app_server"],"offline")

    def test_missing_database_and_network_score_remain_unknown(self):
        shell=WorkBuddyShell(root=self.root/"absent",state_path=self.root/"other.json",running=lambda:True)
        self.assertIn("安装",shell.list_threads()["error"])
        self.assertIsNone(shell.diagnostics()["score"]["value"])
        self.assertEqual(shell.health()["usage"],{})

    def test_source_symlink_does_not_escape_projects(self):
        outside=self.root/"private.jsonl"
        self.path.rename(outside)
        try:
            self.path.symlink_to(outside)
        except OSError as exc:
            if os.name == "nt" and getattr(exc, "winerror", None) == 1314:
                self.skipTest("Windows runner requires symbolic-link privilege for this fixture")
            raise
        self.assertFalse(self.card()["usage_frequency"]["available"])

    def test_replacement_and_malformed_records_preserve_safe_metadata(self):
        self.card()
        self.path.write_text("\n".join(json.dumps(o) for o in [record(role="user",identity="new"),record(type={"bad":"type"}),record("function_call_result",callId={}),record(role="assistant",id={"body":"PRIVATE"})])+"\n")
        card=self.card()
        self.assertEqual(card["usage_frequency"]["run_count"],1)
        self.assertNotIn("PRIVATE",repr(self.shell._cursors))


class WorkBuddyFrequencyTests(unittest.TestCase):
    def test_deduplicate_submissions_exclude_compaction_steering_tools_and_other_sessions(self):
        value=WorkBuddyFrequency(complete=True)
        for item in [record(role="user"),record(role="user"),record(identity="turn-b",role="user",providerData={"startsNewUserRequest":True,"conversationRequestId":"request-b"}),
                     record(identity="summary",role="user",providerData={"isCompactInternal":True}),record(identity="steer",role="user",providerData={"startsNewUserRequest":False}),
                     record("function_call"),record(identity="foreign",role="user",sessionId="another"),record(identity="skip",role="user",providerData={"skipRun":True})]:
            value.observe(item,"task-a",NOW)
        self.assertEqual(value.snapshot(NOW)["run_count"],2)
        self.assertEqual(value.snapshot(NOW)["source"],"workbuddy_run")

    def test_process_discovery_accepts_electron_name_only_for_workbuddy_bundle(self):
        with patch("twin_shell.workbuddy.sys.platform","darwin"),patch("twin_shell.workbuddy.subprocess.run",return_value=Mock(returncode=0,stdout="/Applications/WorkBuddy.app/Contents/MacOS/Electron\n")),patch("twin_shell.workbuddy.plistlib.load",return_value={"CFBundleIdentifier":"com.tencent.workbuddy.mac"}),patch("pathlib.Path.open"):
            self.assertTrue(workbuddy_running())

    def test_os_uri_dispatch_uses_no_shell_or_mutation_payload(self):
        with patch("twin_shell.workbuddy.sys.platform","darwin"),patch("twin_shell.workbuddy.subprocess.run") as run:
            open_workbuddy_thread("task-a")
        run.assert_called_once_with(["open","workbuddy://chat/task-a"],check=True,timeout=5)


if __name__=="__main__":
    unittest.main()
