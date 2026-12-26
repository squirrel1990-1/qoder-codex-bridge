import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import secrets
import threading


class HubHttpServer:
    def __init__(self, hub):
        self.hub = hub
        self.home = Path(hub.home)
        self.token = secrets.token_urlsafe(32)
        self.listener_path = self.home / "listener.json"
        self.server = None
        self.thread = None

    def start(self):
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def send_json(self, status, value):
                body = json.dumps(value, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(body)

            def authorize(self):
                if self.headers.get("Origin"):
                    self.send_json(403, {"error": "不接受浏览器跨源请求"})
                    return False
                expected = f"Bearer {owner.token}"
                if not hmac.compare_digest(self.headers.get("Authorization", ""), expected):
                    self.send_json(401, {"error": "连接密钥无效"})
                    return False
                return True

            def body(self):
                content_type = self.headers.get("Content-Type", "").lower()
                if not content_type.startswith("application/json"):
                    raise ValueError("Content-Type 必须是 application/json")
                length = int(self.headers.get("Content-Length", "0"))
                if length > 128 * 1024:
                    raise ValueError("请求体超过 128 KiB")
                try:
                    return json.loads(self.rfile.read(length).decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    raise ValueError("请求体不是有效 JSON")

            def do_GET(self):
                if not self.authorize():
                    return
                if self.path == "/health":
                    self.send_json(200, owner.hub.health())
                    return
                if self.path == "/jobs":
                    self.send_json(200, {"items": owner.hub.store.list()})
                    return
                if self.path.startswith("/jobs/"):
                    try:
                        self.send_json(200, owner.hub.refresh(self.path.rsplit("/", 1)[-1]))
                    except KeyError:
                        self.send_json(404, {"error": "任务不存在"})
                    except Exception as error:
                        self.send_json(500, {"error": str(error)})
                    return
                self.send_json(404, {"error": "接口不存在"})

            def do_POST(self):
                if not self.authorize():
                    return
                if self.path == "/jobs":
                    try:
                        self.send_json(202, owner.hub.create(self.body()))
                    except ValueError as error:
                        self.send_json(400, {"error": str(error)})
                    except Exception as error:
                        self.send_json(500, {"error": str(error)})
                    return
                if self.path.startswith("/jobs/") and self.path.endswith("/cancel"):
                    self.send_json(501, {"error": "当前 Qoder 适配器不支持主动取消会话"})
                    return
                self.send_json(404, {"error": "接口不存在"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        listener = {
            "protocol": 1,
            "version": "0.1.0",
            "host": "127.0.0.1",
            "port": self.server.server_address[1],
            "token": self.token,
            "pid": __import__("os").getpid(),
        }
        temporary = self.listener_path.with_suffix(".json.tmp")
        temporary.write_text(json.dumps(listener, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        temporary.replace(self.listener_path)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        return listener

    def close(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()
        if self.thread:
            self.thread.join(timeout=5)
        try:
            current = json.loads(self.listener_path.read_text(encoding="utf-8"))
            if current.get("token") == self.token:
                self.listener_path.unlink()
        except (OSError, json.JSONDecodeError):
            pass

    @property
    def port(self):
        return self.server.server_address[1] if self.server else None
