from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import threading
import uuid


class FakeQoder:
    def __init__(self, home):
        self.home = Path(home)
        self.jobs = {}
        self.drop = False
        self.token = "fake-token"
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def reply(self, status, value):
                body = json.dumps(value).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def authorized(self):
                return self.headers.get("Authorization") == f"Bearer {owner.token}"

            def do_GET(self):
                if not self.authorized():
                    return self.reply(401, {"error": "unauthorized"})
                if self.path == "/health":
                    return self.reply(200, {"status": "ok", "version": "fake"})
                if self.path.startswith("/jobs/"):
                    job_id = self.path.rsplit("/", 1)[-1]
                    if owner.drop or job_id not in owner.jobs:
                        return self.reply(404, {"error": "not found"})
                    job = owner.jobs[job_id]
                    if job["status"] == "queued":
                        job["status"] = "running"
                        job["sessionId"] = f"session-{job_id[:8]}"
                    result_path = Path(job["resultPath"])
                    if result_path.exists():
                        job["result"] = json.loads(result_path.read_text(encoding="utf-8"))
                        job["status"] = job["result"]["status"]
                    return self.reply(200, job)
                return self.reply(404, {"error": "not found"})

            def do_POST(self):
                if not self.authorized():
                    return self.reply(401, {"error": "unauthorized"})
                if self.path != "/jobs":
                    return self.reply(404, {"error": "not found"})
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
                existing = next((job for job in owner.jobs.values() if job["requestId"] == body["requestId"]), None)
                if existing:
                    return self.reply(202, existing)
                job_id = str(uuid.uuid4())
                job = {
                    "id": job_id,
                    "requestId": body["requestId"],
                    "status": "queued",
                    "workspace": body["workspace"],
                    "resultPath": str(Path(body["workspace"]) / ".qoder-codex-bridge" / job_id / "result.json"),
                    "sessionId": None,
                    "sessionMode": body.get("sessionMode", "active"),
                }
                owner.jobs[job_id] = job
                return self.reply(202, job)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.listener_path = self.home / "qoder-listener.json"
        self.listener_path.write_text(json.dumps({
            "protocol": 1,
            "host": "127.0.0.1",
            "port": self.server.server_address[1],
            "token": self.token,
        }), encoding="utf-8")

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)
