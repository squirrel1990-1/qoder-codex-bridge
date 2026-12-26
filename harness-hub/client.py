#!/usr/bin/env python3
import argparse
import json
import os
from pathlib import Path
import sys
import time
import urllib.error
import urllib.request
import uuid


class HubError(Exception):
    pass


def listener_path(value=None):
    if value:
        return Path(value).expanduser().resolve()
    home = os.environ.get("HARNESS_HUB_HOME")
    root = Path(home).expanduser() if home else Path.home() / ".harness-hub"
    return root / "listener.json"


def load_listener(value=None):
    path = listener_path(value)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise HubError(f"无法读取 Hub 连接信息：{error}")
    if data.get("protocol") != 1 or data.get("host") != "127.0.0.1":
        raise HubError("Hub 连接信息版本或地址无效")
    return data


def api(listener, method, route, payload=None):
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
        try:
            detail = json.loads(error.read().decode("utf-8")).get("error", str(error))
        except Exception:
            detail = str(error)
        raise HubError(f"Hub 返回 HTTP {error.code}：{detail}")
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
        raise HubError(f"无法连接或解析 Hub 响应：{error}")


def emit(value):
    print(json.dumps(value, ensure_ascii=False, indent=2))


def wait_for_job(listener, job_id, timeout, interval):
    deadline = time.monotonic() + timeout
    while True:
        job = api(listener, "GET", f"/jobs/{job_id}")
        status = job.get("status")
        if status in {"completed", "failed", "unknown", "cancelled"}:
            emit(job)
            return {"failed": 2, "unknown": 3, "cancelled": 5}.get(status, 0)
        if time.monotonic() >= deadline:
            emit({"waitStatus": "timeout", "message": "本地等待超时，任务可能仍在执行，可用 wait 继续等待。", "job": job})
            return 4
        time.sleep(min(interval, max(0, deadline - time.monotonic())))


def read_text(inline, file_path, label):
    if file_path:
        try:
            return Path(file_path).read_text(encoding="utf-8")
        except OSError as error:
            raise HubError(f"无法读取{label}文件：{error}")
    return inline


def parser():
    result = argparse.ArgumentParser(description="向本地 Harness Hub 提交任务")
    result.add_argument("--connection", help="Hub listener.json 路径")
    commands = result.add_subparsers(dest="command", required=True)
    submit = commands.add_parser("submit")
    submit.add_argument("--workspace", required=True)
    prompt = submit.add_mutually_exclusive_group(required=True)
    prompt.add_argument("--prompt")
    prompt.add_argument("--prompt-file")
    submit.add_argument("--acceptance")
    submit.add_argument("--acceptance-file")
    submit.add_argument("--request-id")
    submit.add_argument("--target", default="qoder")
    submit.add_argument("--new-session", action="store_true")
    submit.add_argument("--no-wait", action="store_true")
    submit.add_argument("--timeout", type=float, default=1800)
    submit.add_argument("--poll-interval", type=float, default=2)
    for name in ("wait", "status"):
        command = commands.add_parser(name)
        command.add_argument("job_id")
        if name == "wait":
            command.add_argument("--timeout", type=float, default=1800)
            command.add_argument("--poll-interval", type=float, default=2)
    return result


def main():
    args = parser().parse_args()
    listener = load_listener(args.connection)
    if args.command == "submit":
        payload = {
            "requestId": args.request_id or uuid.uuid4().hex,
            "target": args.target,
            "sessionMode": "new" if args.new_session else "active",
            "workspace": str(Path(args.workspace).expanduser().resolve()),
            "prompt": read_text(args.prompt, args.prompt_file, "任务"),
        }
        acceptance = read_text(args.acceptance, args.acceptance_file, "验收标准")
        if acceptance:
            payload["acceptance"] = acceptance
        job = api(listener, "POST", "/jobs", payload)
        if args.no_wait:
            emit(job)
            return 0
        return wait_for_job(listener, job["id"], args.timeout, args.poll_interval)
    if args.command == "wait":
        return wait_for_job(listener, args.job_id, args.timeout, args.poll_interval)
    job = api(listener, "GET", f"/jobs/{args.job_id}")
    emit(job)
    return {"failed": 2, "unknown": 3, "cancelled": 5}.get(job.get("status"), 0)


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    try:
        sys.exit(main())
    except HubError as error:
        print(f"错误：{error}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        print("已停止本地等待；后台任务可能仍在运行。", file=sys.stderr)
        sys.exit(130)
