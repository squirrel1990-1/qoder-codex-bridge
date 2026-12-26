import concurrent.futures
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import urllib.error
import urllib.request
import uuid

from hub.config import load_config, save_config
from hub.daemon import main as daemon_main
from hub.core import Hub
from hub.server import HubHttpServer
from tests.fake_qoder import FakeQoder


class HubTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.home = self.root / "hub"
        self.fake = FakeQoder(self.root)
        save_config(self.home, {"sessionId": "session-research", "qoderListener": str(self.fake.listener_path)})
        self.recoveries = []

    def tearDown(self):
        self.fake.close()
        self.temp.cleanup()

    def new_hub(self):
        return Hub(self.home, recovery_opener=self.recoveries.append)

    def submission(self):
        return {
            "requestId": uuid.uuid4().hex,
            "target": "qoder",
            "sessionMode": "active",
            "workspace": str(self.workspace),
            "prompt": "Run the persistent Hub fixture.",
            "acceptance": "Return a structured result.",
        }

    def write_result(self, job):
        result_path = Path(job["resultPath"])
        result_path.parent.mkdir(parents=True, exist_ok=True)
        result_path.write_text(json.dumps({
            "status": "completed",
            "summary": "Persistent Hub fixture completed.",
            "changedFiles": [],
            "tests": [],
            "remainingIssues": [],
        }), encoding="utf-8")

    def test_submit_idempotency_and_result(self):
        hub = self.new_hub()
        body = self.submission()
        created = hub.create(body)
        self.assertEqual(created["status"], "queued")
        duplicate = hub.create(body)
        self.assertEqual(created["id"], duplicate["id"])
        running = hub.refresh(created["id"])
        self.assertEqual(running["status"], "running")
        self.write_result(running)
        completed = hub.refresh(created["id"])
        self.assertEqual(completed["status"], "completed")
        self.assertEqual(completed["result"]["summary"], "Persistent Hub fixture completed.")
        hub.close()

    def test_running_job_survives_hub_restart(self):
        hub = self.new_hub()
        created = hub.create(self.submission())
        running = hub.refresh(created["id"])
        hub.close()
        restarted = self.new_hub()
        self.write_result(running)
        completed = restarted.refresh(created["id"])
        self.assertEqual(completed["status"], "completed")
        restarted.close()

    def test_remote_restart_does_not_duplicate_running_session(self):
        hub = self.new_hub()
        created = hub.create(self.submission())
        running = hub.refresh(created["id"])
        self.fake.drop = True
        degraded = hub.refresh(created["id"])
        self.assertEqual(degraded["status"], "running")
        self.write_result(running)
        completed = hub.refresh(created["id"])
        self.assertEqual(completed["status"], "completed")
        hub.close()

    def test_recovery_uses_fake_deep_link_only_when_enabled(self):
        hub = self.new_hub()
        hub.create(self.submission())
        self.assertFalse(hub.recover())
        hub.config["autoRecover"] = True
        hub.config["recoverAfterSec"] = 0
        hub.config["recoverCooldownSec"] = 0
        self.assertTrue(hub.recover())
        self.assertEqual(len(self.recoveries), 1)
        self.assertIn("session-research", self.recoveries[0])
        self.assertIn("threadApp=open_bridge_thread", self.recoveries[0])
        hub.close()

    def test_http_loopback_interface(self):
        hub = self.new_hub()
        server = HubHttpServer(hub)
        listener = server.start()
        try:
            request = urllib.request.Request(f"http://127.0.0.1:{listener['port']}/health")
            with self.assertRaises(urllib.error.HTTPError) as unauthorized:
                urllib.request.urlopen(request, timeout=5)
            self.assertEqual(unauthorized.exception.code, 401)
            body = json.dumps(self.submission()).encode("utf-8")
            request = urllib.request.Request(
                f"http://127.0.0.1:{listener['port']}/jobs",
                data=body,
                headers={"Authorization": f"Bearer {listener['token']}", "Content-Type": "application/json"},
                method="POST",
            )
            try:
                with urllib.request.urlopen(request, timeout=5) as response:
                    created = json.loads(response.read())
            except urllib.error.HTTPError as error:
                self.fail(error.read().decode("utf-8"))
            self.assertEqual(created["status"], "queued")
        finally:
            server.close()
            hub.close()
    def test_start_command_no_open_saves_config(self):
        argv = [
            "harness-hub", "--home", str(self.home), "start",
            "--session-id", "session-research", "--workspace", str(self.workspace),
            "--qoder-listener", str(self.fake.listener_path),
            "--enable-recovery", "--no-open",
        ]
        with mock.patch("hub.daemon.time.sleep", side_effect=KeyboardInterrupt), mock.patch.object(sys, "argv", argv):
            daemon_main()
        config = load_config(self.home)
        self.assertEqual(config["sessionId"], "session-research")
        self.assertEqual(config["workspace"], str(self.workspace))
        self.assertTrue(config["autoRecover"])
        self.assertEqual(self.recoveries, [])

    def test_concurrent_submissions(self):
        hub = self.new_hub()
        def create(index):
            body = self.submission()
            body["requestId"] = f"concurrent-{index:02d}"
            return hub.create(body)
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            jobs = list(pool.map(create, range(8)))
        self.assertEqual(len({job["id"] for job in jobs}), 8)
        hub.close()

    def test_client_cli_end_to_end(self):
        hub = self.new_hub()
        server = HubHttpServer(hub)
        listener = server.start()
        client = Path(__file__).parents[1] / "client.py"
        request_id = uuid.uuid4().hex
        try:
            submitted = subprocess.run([
                sys.executable, str(client), "--connection", str(server.listener_path),
                "submit", "--workspace", str(self.workspace), "--prompt", "CLI fixture",
                "--request-id", request_id, "--no-wait",
            ], check=True, capture_output=True, text=True)
            job = json.loads(submitted.stdout)
            running = hub.refresh(job["id"])
            self.assertEqual(running["status"], "running")
            self.write_result(running)
            waited = subprocess.run([
                sys.executable, str(client), "--connection", str(server.listener_path),
                "wait", job["id"], "--timeout", "5",
            ], check=True, capture_output=True, text=True)
            completed = json.loads(waited.stdout)
            self.assertEqual(completed["status"], "completed")
        finally:
            server.close()
            hub.close()


if __name__ == "__main__":
    unittest.main()
