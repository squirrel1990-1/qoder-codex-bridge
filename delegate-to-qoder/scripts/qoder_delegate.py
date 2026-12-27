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


class BridgeError(Exception):
    pass


def connection_path(value):
    if value:
        return Path(value).expanduser().resolve()
    home = os.environ.get("QODER_CODEX_BRIDGE_HOME")
    root = Path(home).expanduser() if home else Path.home() / ".qoder-codex-bridge"
    return root / "listener.json"


def load_connection(value):
    path = connection_path(value)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise BridgeError("未发现桥接连接信息。请在目标 Qoder 工作区的会话侧边栏打开 Codex 后台桥接。")
    except (OSError, json.JSONDecodeError) as error:
        raise BridgeError(f"无法读取桥接连接信息：{error}")
    if data.get("protocol") != 1 or data.get("host") != "127.0.0.1":
        raise BridgeError("桥接连接信息版本或地址无效。")
    if not isinstance(data.get("port"), int) or not isinstance(data.get("token"), str) or not data["token"]:
        raise BridgeError("桥接连接信息不完整，请重新打开桥接页面。")
    return data


def api(connection, method, route, payload=None):
    headers = {"Authorization": f"Bearer {connection['token']}"}
    body = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    request = urllib.request.Request(
        f"http://127.0.0.1:{connection['port']}{route}",
        data=body,
        headers=headers,
        method=method,
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            detail = json.loads(error.read().decode("utf-8")).get("error", str(error))
        except Exception:
            detail = str(error)
        raise BridgeError(f"桥接接口返回 HTTP {error.code}：{detail}")
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
        raise BridgeError(f"无法连接或解析桥接响应：{error}")


def emit(value):
    print(json.dumps(value, ensure_ascii=False, indent=2))


def terminal_code(status):
    if status == "failed":
        return 2
    if status == "unknown":
        return 3
    return 0


def wait_for_job(connection, job_id, timeout, interval, mode):
    if mode == "stream":
        return wait_for_job_stream(connection, job_id, timeout)
    if timeout < 0 or interval <= 0:
        raise BridgeError("timeout 必须大于等于 0，poll-interval 必须大于 0。")
    deadline = time.monotonic() + timeout
    while True:
        job = api(connection, "GET", f"/jobs/{job_id}")
        if job.get("status") in {"completed", "failed", "unknown"}:
            emit(job)
            return terminal_code(job["status"])
        if time.monotonic() >= deadline:
            emit({
                "waitStatus": "timeout",
                "message": "等待超时，但 Qoder 后台任务可能仍在运行；可使用 wait 子命令继续等待。",
                "job": job,
            })
            return 4
        time.sleep(min(interval, max(0, deadline - time.monotonic())))


def wait_for_job_stream(connection, job_id, timeout):
    if timeout < 0:
        raise BridgeError("timeout 必须大于等于 0。")
    deadline = time.monotonic() + timeout
    request = urllib.request.Request(
        f"http://127.0.0.1:{connection['port']}/jobs/{job_id}/events",
        headers={"Authorization": f"Bearer {connection['token']}", "Accept": "text/event-stream"},
    )
    last_job = None
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            event_name = ""
            data_lines = []
            while True:
                if time.monotonic() >= deadline:
                    emit({
                        "waitStatus": "timeout",
                        "message": "等待超时，但 Qoder 后台任务可能仍在运行；可使用 wait 子命令继续等待。",
                        "job": last_job,
                    })
                    return 4
                raw = response.readline()
                if not raw:
                    raise BridgeError("推送连接已关闭；可使用原任务 ID 重新 wait，Qoder 后台任务不会被取消。")
                line = raw.decode("utf-8").rstrip("\r\n")
                if not line:
                    if event_name == "job" and data_lines:
                        try:
                            job = json.loads("\n".join(data_lines))
                        except json.JSONDecodeError as error:
                            raise BridgeError(f"推送事件不是有效 JSON：{error}")
                        last_job = job
                        if job.get("status") in {"completed", "failed", "unknown"}:
                            emit(job)
                            return terminal_code(job["status"])
                    event_name = ""
                    data_lines = []
                elif line.startswith(":"):
                    continue
                elif line.startswith("event:"):
                    event_name = line[6:].strip()
                elif line.startswith("data:"):
                    data_lines.append(line[5:].lstrip())
    except urllib.error.HTTPError as error:
        try:
            detail = json.loads(error.read().decode("utf-8")).get("error", str(error))
        except Exception:
            detail = str(error)
        raise BridgeError(f"桥接接口返回 HTTP {error.code}：{detail}")
    except (urllib.error.URLError, TimeoutError) as error:
        raise BridgeError(f"推送连接中断：{error}。可使用原任务 ID 重新 wait。")


def read_text(inline, file_path, label):
    if file_path:
        try:
            return Path(file_path).read_text(encoding="utf-8")
        except OSError as error:
            raise BridgeError(f"无法读取{label}文件：{error}")
    return inline


def build_parser():
    parser = argparse.ArgumentParser(description="向本机 Qoder Desktop CN 后台桥接提交任务。")
    parser.add_argument("--connection", help="桥接 listener.json 路径，通常无需指定。")
    commands = parser.add_subparsers(dest="command", required=True)

    submit = commands.add_parser("submit", help="提交一个新任务。")
    submit.add_argument("--workspace", required=True, help="Qoder 当前工作区的绝对路径。")
    prompt = submit.add_mutually_exclusive_group(required=True)
    prompt.add_argument("--prompt", help="任务内容。")
    prompt.add_argument("--prompt-file", help="UTF-8 任务文件。")
    submit.add_argument("--acceptance", help="验收标准。")
    submit.add_argument("--acceptance-file", help="UTF-8 验收标准文件。")
    submit.add_argument("--request-id", help="用于安全重试的唯一请求 ID。")
    submit.add_argument("--no-wait", action="store_true", help="只提交，不等待结果。")
    submit.add_argument("--timeout", type=float, default=1800, help="等待秒数，默认 1800。")
    submit.add_argument("--poll-interval", type=float, default=2, help="轮询间隔秒数，默认 2；仅 poll 模式使用。")
    submit.add_argument("--mode", choices=("poll", "stream"), default="poll", help="结果获取模式：poll 轮询（默认）或 stream 长连接推送。")

    for name in ("wait", "status"):
        command = commands.add_parser(name, help="等待或读取已有任务。")
        command.add_argument("job_id", help="submit 返回的任务 ID。")
        if name == "wait":
            command.add_argument("--timeout", type=float, default=1800, help="等待秒数，默认 1800。")
            command.add_argument("--poll-interval", type=float, default=2, help="轮询间隔秒数，默认 2；仅 poll 模式使用。")
            command.add_argument("--mode", choices=("poll", "stream"), default="poll", help="结果获取模式：poll 轮询（默认）或 stream 长连接推送。")
    return parser


def main():
    args = build_parser().parse_args()
    connection = load_connection(args.connection)
    if args.command == "submit":
        prompt = read_text(args.prompt, args.prompt_file, "任务")
        acceptance = read_text(args.acceptance, args.acceptance_file, "验收标准")
        payload = {
            "requestId": args.request_id or uuid.uuid4().hex,
            "workspace": str(Path(args.workspace).expanduser().resolve()),
            "prompt": prompt,
        }
        if acceptance:
            payload["acceptance"] = acceptance
        job = api(connection, "POST", "/jobs", payload)
        if args.no_wait:
            emit(job)
            return 0
        return wait_for_job(connection, job["id"], args.timeout, args.poll_interval, args.mode)
    if args.command == "wait":
        return wait_for_job(connection, args.job_id, args.timeout, args.poll_interval, args.mode)
    job = api(connection, "GET", f"/jobs/{args.job_id}")
    emit(job)
    return terminal_code(job.get("status"))


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    try:
        sys.exit(main())
    except BridgeError as error:
        print(f"错误：{error}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        print("已停止本地等待；Qoder 后台任务可能仍在运行。", file=sys.stderr)
        sys.exit(130)
