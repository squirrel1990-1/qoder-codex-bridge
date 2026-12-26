from datetime import datetime
import os
from pathlib import Path
import subprocess
import time
from urllib.parse import urlencode
import uuid

from .config import load_config
from .qoder_adapter import AdapterError, QoderAdapter, RemoteNotFound, read_result
from .store import Store, utc_now


TERMINAL_STATUSES = {"completed", "failed", "cancelled"}


class Hub:
    def __init__(self, home, listener_path=None, recovery_opener=None):
        self.home = Path(home)
        self.home.mkdir(parents=True, exist_ok=True)
        self.config = load_config(self.home)
        self.store = Store(self.home / "hub.db")
        self.store.recover_after_restart()
        self.adapter = QoderAdapter(listener_path or self.config.get("qoderListener"))
        self.recovery_opener = recovery_opener or self.open_deep_link
        self.last_recovery = 0.0

    def close(self):
        self.store.close()

    @staticmethod
    def validate(body):
        if not isinstance(body, dict):
            raise ValueError("请求体必须是 JSON 对象")
        target = body.get("target", "qoder")
        if target != "qoder":
            raise ValueError("当前版本只支持 target=qoder")
        session_mode = body.get("sessionMode", "active")
        if session_mode not in {"active", "new"}:
            raise ValueError("sessionMode 必须是 active 或 new")
        request_id = body.get("requestId") or uuid.uuid4().hex
        if not isinstance(request_id, str) or not request_id or len(request_id) > 128:
            raise ValueError("requestId 长度或格式无效")
        prompt = body.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 60_000:
            raise ValueError("prompt 必须是非空且不超过 60000 字符的字符串")
        acceptance = body.get("acceptance", "")
        if not isinstance(acceptance, str) or len(acceptance) > 20_000:
            raise ValueError("acceptance 必须是不超过 20000 字符的字符串")
        workspace_value = body.get("workspace") or body.get("cwd")
        if not isinstance(workspace_value, str) or not workspace_value:
            raise ValueError("workspace 必须是绝对项目目录")
        workspace = Path(workspace_value).expanduser().resolve()
        if not workspace.is_dir():
            raise ValueError("workspace 目录不存在或不可访问")
        return target, session_mode, request_id, str(workspace), prompt, acceptance

    def create(self, body):
        target, session_mode, request_id, workspace, prompt, acceptance = self.validate(body)
        job = self.store.create(request_id, target, session_mode, workspace, prompt, acceptance)
        if job["remoteId"] or job["status"] not in {"queued", "submitting"}:
            return job
        return self._submit(job)

    def _submit(self, job):
        prompt, acceptance = self.store.instructions(job["id"])
        try:
            remote = self.adapter.submit(job, prompt, acceptance)
        except AdapterError as error:
            return self.store.update(job["id"], status="queued", error=str(error))
        return self.store.update(
            job["id"],
            remoteId=remote["id"],
            status=remote.get("status", "queued"),
            remoteSessionId=remote.get("sessionId"),
            resultPath=remote.get("resultPath"),
            error=remote.get("error"),
            result=remote.get("result"),
            submittedAt=remote.get("submittedAt"),
            completedAt=remote.get("completedAt"),
        )

    def _read_result(self, job):
        if not job.get("resultPath"):
            return job
        try:
            result = read_result(job["resultPath"])
        except FileNotFoundError:
            return job
        except Exception as error:
            return self.store.update(
                job["id"], status="failed", error=f"结果文件无效：{error}", completedAt=utc_now()
            )
        return self.store.update(
            job["id"],
            status=result["status"],
            result=result,
            error=None,
            completedAt=utc_now(),
        )

    def refresh(self, job_id):
        job = self.store.get(job_id)
        if job is None:
            raise KeyError(job_id)
        job = self._read_result(job)
        if job["status"] in TERMINAL_STATUSES:
            return job
        if not job.get("remoteId"):
            return self._submit(job)
        try:
            remote = self.adapter.status(job["remoteId"])
        except RemoteNotFound:
            if job["status"] == "queued":
                return self._submit(job)
            if job.get("sessionId"):
                return job
            return self.store.update(
                job["id"],
                status="unknown",
                error="Qoder 已丢失任务记录。请检查会话；为避免重复执行，不会自动重试。",
            )
        except AdapterError as error:
            return self.store.update(job["id"], error=str(error))
        return self.store.update(
            job["id"],
            status=remote.get("status", job["status"]),
            remoteSessionId=remote.get("sessionId"),
            resultPath=remote.get("resultPath") or job.get("resultPath"),
            error=remote.get("error"),
            result=remote.get("result"),
            submittedAt=remote.get("submittedAt") or job.get("submittedAt"),
            completedAt=remote.get("completedAt"),
        )

    def health(self):
        try:
            qoder = self.adapter.health()
        except AdapterError as error:
            qoder = {"status": "unavailable", "error": str(error)}
        return {
            "status": "ok",
            "version": "0.1.0",
            "active": len(self.store.active()),
            "qoder": qoder,
        }

    @staticmethod
    def deep_link(session_id):
        return "qoder-cn://chat/open?" + urlencode({
            "sessionId": session_id,
            "threadApp": "open_bridge_thread",
        })

    @staticmethod
    def open_deep_link(url):
        if os.name == "nt":
            os.startfile(url)
        elif os.uname().sysname == "Darwin":
            subprocess.Popen(["open", url])
        else:
            subprocess.Popen(["xdg-open", url])

    def recover(self):
        jobs = self.store.active()
        if not jobs or not self.config.get("autoRecover") or not self.config.get("sessionId"):
            return False
        now = time.monotonic()
        if now - self.last_recovery < self.config.get("recoverCooldownSec", 60):
            return False
        stale_seconds = self.config.get("recoverAfterSec", 15)
        now_utc = datetime.now().timestamp()
        stale = any(
            job["status"] == "queued"
            and now_utc - datetime.fromisoformat(job["createdAt"].replace("Z", "+00:00")).timestamp() >= stale_seconds
            for job in jobs
        )
        if not stale:
            try:
                self.adapter.health()
            except AdapterError:
                stale = True
        if not stale:
            return False
        self.recovery_opener(self.deep_link(self.config["sessionId"]))
        self.last_recovery = now
        return True
