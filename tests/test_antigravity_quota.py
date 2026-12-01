import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from twin_shell.antigravity_quota import _parse, read_quota
from twin_shell.antigravity_cli_quota import _empty as empty_cli
from twin_shell.antigravity_tasks import native_request


NOW = datetime(2026, 11, 27, 12, 30, tzinfo=timezone.utc)


def parsed(*lines):
    return _parse({"ok": True, "lines": list(lines)}, NOW)


class AntigravityDesktopQuotaTest(unittest.TestCase):
    def test_two_groups_and_separate_windows_from_models_ui(self):
        result = parsed("section:", "group:Gemini Models", "Weekly Limit Remaining",
                        "fully refresh in 6 days, 23 hours", "95%", "Five Hour Limit Remaining",
                        "fully refresh in 4 hours, 32 minutes", "83%", "group:Claude and GPT models",
                        "Weekly Limit Remaining", "100%", "Five Hour Limit Remaining", "0%")
        self.assertEqual(result["state"], "fresh")
        self.assertEqual(result["source"], "desktop_models")
        self.assertEqual(result["observed_at"], "2026-11-27T12:30:00Z")
        gemini, partner = result["groups"]
        self.assertEqual([w["remaining_percent"] for w in gemini["windows"]], [95, 83])
        self.assertEqual([w["label"] for w in gemini["windows"]], ["weekly", "5h"])
        self.assertEqual([w["remaining_percent"] for w in partner["windows"]], [100, 0])
        self.assertTrue(all(w["resets_at"] is None for g in (gemini, partner) for w in g["windows"]))

    def test_only_named_remaining_windows_count_and_ranges_are_validated(self):
        result = parsed("group:Gemini Models", "95%", "Weekly Limit Remaining", "132%",
                        "Five Hour Limit Used", "18%", "section:", "Weekly Limit Remaining", "30%")
        self.assertEqual(result["groups"], [])
        self.assertIsNone(result["observed_at"])
        self.assertEqual(result["state"], "unavailable")

    def test_old_windows_and_models_are_never_reused(self):
        result = parsed("group:Gemini Models", "Weekly Limit Remaining", "fully refresh in 2 hours",
                        "section:", "100%", "group:Claude and GPT models", "Five Hour Limit Remaining", "9.5%")
        self.assertEqual(result["groups"], [{"label": "Claude and GPT models",
                                              "windows": [{"label": "5h", "remaining_percent": 9.5, "resets_at": None}]}])

    def test_ambiguous_duplicate_does_not_guess(self):
        result = parsed("group:Gemini Models", "Weekly Limit Remaining", "0%", "Weekly Limit Remaining", "100%")
        self.assertFalse(result["groups"])

    def test_passive_desktop_read_never_synthesizes_a_reset_deadline(self):
        result = parsed("group:Gemini Models", "Weekly Limit Remaining", "fully refresh in 2 hours", "28%")
        self.assertEqual(result["groups"][0]["windows"], [
            {"label": "weekly", "remaining_percent": 28, "resets_at": None}
        ])

    def test_retired_refresh_action_is_rejected_before_launching_helper(self):
        with patch("twin_shell.antigravity_tasks.subprocess.run") as invoke:
            self.assertEqual(native_request("quota-refresh")["code"], "invalid_target")
        invoke.assert_not_called()

    def test_cli_has_priority_and_desktop_fallback_is_passive(self):
        cli = {**empty_cli(None), "state": "fresh"}
        with patch("twin_shell.antigravity_quota.read_cli_quota", side_effect=[cli, empty_cli("cli_unavailable")]) as reader, \
                patch("twin_shell.antigravity_quota.native_request", return_value={
                    "ok": True, "lines": ["group:Gemini Models", "Weekly Limit Remaining", "76%"]}) as desktop:
            self.assertEqual(read_quota(), cli)
            desktop.assert_not_called()
            self.assertEqual(read_quota(manual=True)["source"], "desktop_models")
            reader.assert_called_with(manual=True)
            desktop.assert_called_once_with("quota")

    def test_panel_closure_and_permission_loss_clear_previous_account(self):
        with patch("twin_shell.antigravity_quota.read_cli_quota", return_value=empty_cli("cli_unavailable")), \
                patch("twin_shell.antigravity_quota.native_request", side_effect=[
            {"ok": True, "lines": ["group:Gemini Models", "Weekly Limit Remaining", "76%"]},
            {"ok": False, "code": "quota_panel_unavailable"},
            {"ok": False, "code": "permission_required"},
        ]) as sample:
            self.assertEqual(read_quota()["state"], "fresh")
            for _ in range(2):
                result = read_quota()
                self.assertEqual(result, empty_cli("cli_unavailable"))
            self.assertEqual(sample.call_args.args, ("quota",))


if __name__ == "__main__":
    unittest.main()
