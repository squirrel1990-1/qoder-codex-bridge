import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1] / "scripts"))
import qoder_notify


class NotifierTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.jobs_path = root / "jobs.json"
        self.state_path = root / "state.json"
        self.config = {
            "thread": "test-thread",
            "codexPath": "fake-codex",
            "jobsPath": str(self.jobs_path),
            "pollInterval": 0.1,
        }

    def tearDown(self):
        self.temp.cleanup()

    def write_jobs(self, jobs):
        qoder_notify.write_json(self.jobs_path, {"version": 1, "queue": [], "jobs": jobs})

    @patch("qoder_notify.subprocess.run")
    def test_first_run_skips_old_terminal_but_notifies_new_completion(self, run):
        run.return_value = subprocess_result(0)
        old = {"id": "old-job", "status": "completed", "resultPath": "old.json"}
        current = {"id": "new-job", "status": "running", "resultPath": "new.json", "workspace": "workspace"}
        self.write_jobs([old, current])
        notifier = qoder_notify.Notifier(self.config, self.state_path)
        self.assertEqual(notifier.check_once(), 0)
        run.assert_not_called()
        self.assertEqual(notifier.state["jobs"]["old-job"]["status"], "skipped")

        current["status"] = "completed"
        self.write_jobs([old, current])
        self.assertEqual(notifier.check_once(), 1)
        self.assertEqual(run.call_count, 1)
        command = run.call_args[0][0]
        self.assertEqual(command[:4], ["fake-codex", "exec", "resume", "test-thread"])
        self.assertIn("--json", command)
        self.assertIn("new.json", command[4])
        self.assertEqual(notifier.state["jobs"]["new-job"]["status"], "sent")

        self.assertEqual(notifier.check_once(), 0)
        self.assertEqual(run.call_count, 1)

    @patch("qoder_notify.subprocess.run")
    def test_empty_first_run_does_not_skip_future_job(self, run):
        run.return_value = subprocess_result(0)
        self.write_jobs([])
        notifier = qoder_notify.Notifier(self.config, self.state_path)
        self.assertEqual(notifier.check_once(), 0)
        job = {"id": "future-job", "status": "completed", "resultPath": "future.json"}
        self.write_jobs([job])
        self.assertEqual(notifier.check_once(), 1)
        self.assertEqual(notifier.state["jobs"]["future-job"]["status"], "sent")

    @patch("qoder_notify.subprocess.run")
    def test_failed_job_is_notified(self, run):
        run.return_value = subprocess_result(0)
        self.config["mode"] = "queue"
        notifier = qoder_notify.Notifier(self.config, self.state_path)
        notifier.check_once()
        job = {"id": "failed-job", "status": "failed", "resultPath": "failed.json"}
        self.write_jobs([job])
        self.assertEqual(notifier.check_once(), 1)
        command = run.call_args[0][0]
        self.assertIn("queue", command)
        self.assertNotIn("--resume", command)
        message = command[command.index("--message") + 1]
        self.assertIn("failed", message)
        self.assertIn("执行失败", message)

    @patch("qoder_notify.subprocess.run")
    def test_active_writer_falls_back_to_queue(self, run):
        run.side_effect = [
            subprocess_result(1, "thread/resume failed: thread test-thread already has an active writer"),
            subprocess_result(0),
        ]
        qoder_notify.send_codex_text(self.config, "message")
        self.assertEqual(run.call_count, 2)
        self.assertEqual(run.call_args_list[0][0][0][:3], ["fake-codex", "exec", "resume"])
        self.assertEqual(run.call_args_list[1][0][0][:3], ["fake-codex", "queue", "--thread"])

    @patch("qoder_notify.subprocess.run")
    def test_failure_requires_manual_retry(self, run):
        run.return_value = subprocess_result(1, "queue failed")
        notifier = qoder_notify.Notifier(self.config, self.state_path)
        notifier.check_once()
        job = {"id": "retry-job", "status": "completed", "resultPath": "retry.json"}
        self.write_jobs([job])
        self.assertEqual(notifier.check_once(), 0)
        self.assertEqual(notifier.state["jobs"]["retry-job"]["status"], "failed")
        self.assertEqual(notifier.check_once(), 0)
        self.assertEqual(run.call_count, 1)

        run.return_value = subprocess_result(0)
        self.assertTrue(notifier.notify(job, force=True))
        self.assertEqual(run.call_count, 2)
        self.assertEqual(notifier.state["jobs"]["retry-job"]["status"], "sent")

    def test_sending_state_recovers_as_failed_without_retry(self):
        qoder_notify.write_json(self.state_path, {
            "version": 1,
            "initialized": True,
            "jobs": {"interrupted": {"status": "sending"}},
        })
        notifier = qoder_notify.Notifier(self.config, self.state_path)
        self.assertEqual(notifier.state["jobs"]["interrupted"]["status"], "failed")
        self.assertIn("重启", notifier.state["jobs"]["interrupted"]["error"])

    def test_invalid_jobs_file_is_ignored(self):
        self.jobs_path.write_text("not json", encoding="utf-8")
        notifier = qoder_notify.Notifier(self.config, self.state_path)
        self.assertEqual(notifier.check_once(), 0)


def subprocess_result(returncode, stderr=""):
    return qoder_notify.subprocess.CompletedProcess(["codex"], returncode, stdout="", stderr=stderr)


if __name__ == "__main__":
    unittest.main()
