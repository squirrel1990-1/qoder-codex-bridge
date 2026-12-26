import json
from pathlib import Path
import urllib.error
import urllib.request

from .config import qoder_listener_path


class AdapterError(Exception):
    pass


class RemoteNotFound(AdapterError):
    pass


class QoderAdapter:
    def __init__(self, listener_path=None):
        self.listener_path = qoder_listener_path(listener_path)

    def listener(self):
        try:
            data = json.loads(self.listener_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise AdapterError(f"无法读取 Qoder 桥接连接信息：{error}")
        if data.get("protocol") != 1 or data.get("host") != "127.0.0.1":
            raise AdapterError("Qoder 桥接连接信息版本或地址无效")
        if not isinstance(data.get("port"), int) or not isinstance(data.get("token"), str) or not data["token"]:
            raise AdapterError("Qoder 桥接连接信息不完整")
        return data

    def request(self, method, route, payload=None):
        listener = self.listener()
        headers = {"Authorization": f"Bearer {listener['token']}"}
        body = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            f"http://127.0.0.1:{listener['port']}{route}",
            data=body,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(request, timeout=35) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            if error.code == 404:
                raise RemoteNotFound(str(error))
            try:
                detail = json.loads(error.read().decode("utf-8")).get("error", str(error))
            except Exception:
                detail = str(error)
            raise AdapterError(f"Qoder 桥接返回 HTTP {error.code}：{detail}")
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
            raise AdapterError(f"无法连接或解析 Qoder 桥接：{error}")

    def submit(self, job, prompt, acceptance):
        return self.request("POST", "/jobs", {
            "requestId": job["requestId"],
            "workspace": job["workspace"],
            "prompt": prompt,
            "acceptance": acceptance,
            "sessionMode": job["sessionMode"],
        })

    def status(self, remote_id):
        return self.request("GET", f"/jobs/{remote_id}")

    def health(self):
        return self.request("GET", "/health")


def read_result(result_path):
    path = Path(result_path)
    if path.stat().st_size > 512 * 1024:
        raise ValueError("结果文件超过 512 KiB")
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict) or value.get("status") not in {"completed", "failed"}:
        raise ValueError("result.json 的 status 必须是 completed 或 failed")
    if not isinstance(value.get("summary"), str) or not value["summary"].strip():
        raise ValueError("result.json 的 summary 必须是非空字符串")
    for field in ("changedFiles", "remainingIssues"):
        if field in value and (
            not isinstance(value[field], list) or any(not isinstance(item, str) for item in value[field])
        ):
            raise ValueError(f"result.json 的 {field} 必须是字符串数组")
    if "tests" in value and not isinstance(value["tests"], list):
        raise ValueError("result.json 的 tests 必须是数组")
    return value
