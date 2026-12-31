#!/usr/bin/env python3
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import time


TERMINAL_STATUSES = {"completed", "failed"}


class NotifyError(Exception):
    pass


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def codex_home():
    return Path(os.environ.get("CODEX_HOME", Path.home() / ".codex")).expanduser().resolve()


def default_config_path():
    return codex_home() / "qoder-notify-config.json"


def default_state_path():
    return codex_home() / "qoder-notify-state.json"


def default_jobs_path():
    root = Path(os.environ.get("QODER_CODEX_BRIDGE_HOME", Path.home() / ".qoder-codex-bridge")).expanduser().resolve()
    return root / "jobs.json"


def read_json(path, default):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default
    except (OSError, json.JSONDecodeError):
        return default


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(temp, path)


def detect_codex_cli():
    override = os.environ.get("CODEX_CLI_PATH")
    if override and Path(override).expanduser().is_file():
        return str(Path(override).expanduser().resolve())
    found = shutil.which("codex")
    if found:
        return str(Path(found).resolve())
    base = Path.home() / "AppData" / "Local" / "OpenAI" / "Codex" / "bin"
    candidates = [path for path in base.glob("*/codex.exe") if path.is_file()]
    if candidates:
        return str(max(candidates, key=lambda path: path.stat().st_mtime).resolve())
    raise NotifyError("未找到 Codex CLI。请使用 configure --codex-path 指定 codex.exe。")


def list_sessions():
    database = codex_home() / "state_5.sqlite"
    if not database.is_file():
        return []
    connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    rows = connection.execute(
        "SELECT id, name, cwd, updated_at_ms, recency_at_ms FROM threads WHERE archived=0"
    ).fetchall()
    sessions = []
    for row in rows:
        cwd = row["cwd"] or ""
        if cwd.startswith("\\\\?\\"):
            cwd = cwd[4:]
        project = cwd.rstrip("\\/").replace("\\", "/").rsplit("/", 1)[-1] if cwd else ""
        sessions.append({
            "id": row["id"],
            "name": row["name"] or "未命名会话",
            "project": project,
            "cwd": cwd,
            "updatedAtMs": row["recency_at_ms"] or row["updated_at_ms"] or 0,
        })
    return sorted(sessions, key=lambda item: item["updatedAtMs"], reverse=True)


def load_config():
    data = read_json(default_config_path(), {})
    thread = data.get("thread")
    if not isinstance(thread, str) or not thread.strip():
        raise NotifyError("尚未配置目标 Codex 会话。先运行 configure --thread \"<会话ID或精确名称>\"。")
    return {
        "thread": thread.strip(),
        "mode": data.get("mode", "resume"),
        "codexPath": data.get("codexPath") or detect_codex_cli(),
        "jobsPath": data.get("jobsPath") or str(default_jobs_path()),
        "pollInterval": data.get("pollInterval", 2),
    }


def load_jobs(path):
    data = read_json(path, {})
    jobs = data.get("jobs") if isinstance(data, dict) else None
    if not isinstance(jobs, list):
        return []
    return [job for job in jobs if isinstance(job, dict) and isinstance(job.get("id"), str)]


def build_message(job):
    return "\n".join([
        "[Qoder 后台桥接完成通知]",
        f"任务 {job['id']} 的 Qoder 执行已结束，报告状态：{job.get('status')}。",
        f"工作区：{job.get('workspace', '')}",
        f"结果文件：{job.get('resultPath', '')}",
        "请读取结果文件并独立审查实际改动、测试证据和遗留问题；不要仅凭摘要判定成功。",
        "如果报告状态为 failed，请区分执行失败、验证失败与科学负结果。",
    ])


def run_codex_cli(command):
    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise NotifyError(f"调用 Codex CLI 失败：{error}")
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "未知错误").strip()[:800]
        raise NotifyError(f"Codex CLI 返回 {completed.returncode}：{detail}")
    return (completed.stderr or "").strip()[:800]


def send_codex_text(config, text):
    queue_command = [config["codexPath"], "queue", "--thread", config["thread"], "--message", text]
    if config.get("mode", "resume") == "queue":
        return run_codex_cli(queue_command)
    resume_command = [config["codexPath"], "exec", "resume", config["thread"], text, "--skip-git-repo-check", "--json"]
    try:
        return run_codex_cli(resume_command)
    except NotifyError as error:
        if "already has an active writer" not in str(error):
            raise
        return run_codex_cli(queue_command)


def send_codex_message(config, job):
    return send_codex_text(config, build_message(job))


class Notifier:
    def __init__(self, config, state_path=None):
        self.config = config
        self.state_path = Path(state_path or default_state_path())
        state = read_json(self.state_path, {})
        self.state = state if state.get("version") == 1 and isinstance(state.get("jobs"), dict) else {"version": 1, "initialized": False, "jobs": {}}
        self.state.setdefault("initialized", False)
        changed = False
        for record in self.state["jobs"].values():
            if record.get("status") == "sending":
                record["status"] = "failed"
                record["error"] = "通知进程在发送期间重启，未自动重试；可用 notify <任务ID> 手动重发。"
                changed = True
        if changed:
            self.save()

    def save(self):
        write_json(self.state_path, self.state)

    def initialize(self):
        if self.state.get("initialized"):
            return
        for job in load_jobs(self.config["jobsPath"]):
            if job.get("status") in TERMINAL_STATUSES and job["id"] not in self.state["jobs"]:
                self.state["jobs"][job["id"]] = {"status": "skipped", "notifiedAt": now_iso()}
        self.state["initialized"] = True
        self.save()

    def notify(self, job, force=False):
        job_id = job["id"]
        if not force and job_id in self.state["jobs"]:
            return False
        self.state["jobs"][job_id] = {"status": "sending", "notifiedAt": now_iso()}
        self.save()
        try:
            warning = send_codex_message(self.config, job)
            record = {"status": "sent", "notifiedAt": now_iso()}
            if warning:
                record["warning"] = warning
            self.state["jobs"][job_id] = record
            self.save()
            print(f"已通知 Codex：{job_id} -> {self.config['thread']}", flush=True)
            if warning:
                print(f"Codex CLI 警告：{warning}", flush=True)
            return True
        except NotifyError as error:
            self.state["jobs"][job_id] = {"status": "failed", "notifiedAt": now_iso(), "error": str(error)}
            self.save()
            print(f"通知失败：{job_id}：{error}", file=sys.stderr, flush=True)
            return False

    def check_once(self):
        self.initialize()
        sent = 0
        for job in load_jobs(self.config["jobsPath"]):
            if job.get("status") in TERMINAL_STATUSES and self.notify(job):
                sent += 1
        return sent

    def run(self):
        self.initialize()
        print(f"开始监听 Qoder 完成事件：{self.config['jobsPath']}", flush=True)
        print(f"目标 Codex 会话：{self.config['thread']}", flush=True)
        while True:
            self.check_once()
            time.sleep(max(0.5, float(self.config["pollInterval"])))


def command_configure(args):
    cli = args.codex_path or detect_codex_cli()
    cli_path = Path(cli).expanduser().resolve()
    if not cli_path.is_file():
        raise NotifyError(f"Codex CLI 不存在：{cli_path}")
    jobs_path = Path(args.jobs_path).expanduser().resolve() if args.jobs_path else default_jobs_path()
    if args.poll_interval <= 0:
        raise NotifyError("poll-interval 必须大于 0。")
    config = {
        "version": 1,
        "thread": args.thread.strip(),
        "mode": args.mode,
        "codexPath": str(cli_path),
        "jobsPath": str(jobs_path),
        "pollInterval": args.poll_interval,
    }
    if not config["thread"]:
        raise NotifyError("Codex 会话 ID 或名称不能为空。")
    write_json(default_config_path(), config)
    print(f"配置已保存：{default_config_path()}")
    print(f"目标 Codex 会话：{config['thread']}")
    print(f"Codex CLI：{config['codexPath']}")
    print(f"任务存储：{config['jobsPath']}")
    return 0


def build_parser():
    parser = argparse.ArgumentParser(description="Qoder 任务完成后向指定 Codex 会话发送通知。")
    commands = parser.add_subparsers(dest="command", required=True)
    configure = commands.add_parser("configure", help="保存目标 Codex 会话和连接配置。")
    configure.add_argument("--thread", required=True, help="Codex 会话 UUID 或精确会话名称。")
    configure.add_argument("--mode", choices=("resume", "queue"), default="resume", help="resume 自动恢复审查（默认）；queue 只排队消息，不立即启动模型。")
    configure.add_argument("--codex-path", help="codex.exe 路径；默认自动检测。")
    configure.add_argument("--jobs-path", help="Qoder 插件 jobs.json 路径。")
    configure.add_argument("--poll-interval", type=float, default=2, help="检查间隔秒数，默认 2。")
    commands.add_parser("run", help="持续监听并自动通知。")
    commands.add_parser("once", help="只检查一次；首次运行不会补发历史完成任务。")
    commands.add_parser("test", help="向目标会话发送一条无需工具操作的回调测试消息。")
    notify = commands.add_parser("notify", help="手动通知指定任务，也可用于重发失败通知。")
    notify.add_argument("job_id")
    commands.add_parser("status", help="查看配置和通知状态。")
    commands.add_parser("sessions", help="列出 Codex 会话名称、项目和 UUID 元数据。")
    return parser


def main():
    args = build_parser().parse_args()
    if args.command == "configure":
        return command_configure(args)
    if args.command == "sessions":
        print(json.dumps({"sessions": list_sessions()}, ensure_ascii=False))
        return 0
    config = load_config()
    if args.command == "test":
        warning = send_codex_text(config, "[Qoder 桥接回调测试] 此消息只验证完成通知通道。无需读取文件或调用工具，请只回复“回调测试成功”。")
        print(f"测试消息已发送到 Codex 会话：{config['thread']}（模式：{config.get('mode', 'resume')}）")
        if warning:
            print(f"Codex CLI 警告：{warning}")
        return 0
    notifier = Notifier(config)
    if args.command == "run":
        try:
            notifier.run()
        except KeyboardInterrupt:
            print("已停止 Qoder 完成通知器。")
        return 0
    if args.command == "once":
        sent = notifier.check_once()
        print(json.dumps({"sent": sent}, ensure_ascii=False))
        return 0
    if args.command == "notify":
        job = next((item for item in load_jobs(config["jobsPath"]) if item["id"] == args.job_id), None)
        if not job:
            raise NotifyError("jobs.json 中不存在该任务。")
        if job.get("status") not in TERMINAL_STATUSES:
            raise NotifyError("该任务尚未处于 completed/failed 状态。")
        return 0 if notifier.notify(job, force=True) else 1
    counts = {}
    for record in notifier.state["jobs"].values():
        status = record.get("status", "unknown")
        counts[status] = counts.get(status, 0) + 1
    print(json.dumps({
        "thread": config["thread"],
        "mode": config.get("mode", "resume"),
        "codexPath": config["codexPath"],
        "jobsPath": config["jobsPath"],
        "statePath": str(notifier.state_path),
        "notifications": counts,
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    try:
        sys.exit(main())
    except NotifyError as error:
        print(f"错误：{error}", file=sys.stderr)
        sys.exit(1)
