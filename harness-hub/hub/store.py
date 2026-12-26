from datetime import datetime, timezone
from functools import wraps
import json
from pathlib import Path
import sqlite3
import threading
import uuid


def synchronized(method):
    @wraps(method)
    def wrapper(self, *args, **kwargs):
        with self.lock:
            return method(self, *args, **kwargs)
    return wrapper


SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    request_id TEXT UNIQUE NOT NULL,
    remote_id TEXT,
    target TEXT NOT NULL,
    session_mode TEXT NOT NULL,
    workspace TEXT NOT NULL,
    prompt TEXT NOT NULL,
    acceptance TEXT NOT NULL,
    status TEXT NOT NULL,
    remote_session_id TEXT,
    result_path TEXT,
    error TEXT,
    result_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    submitted_at TEXT,
    completed_at TEXT
)
"""


def utc_now():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class Store:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.path, check_same_thread=False)
        self.lock = threading.RLock()
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")
        self.db.executescript(SCHEMA)

    @synchronized
    def close(self):
        self.db.close()

    @staticmethod
    def public(row):
        if row is None:
            return None
        return {
            "id": row["id"],
            "requestId": row["request_id"],
            "remoteId": row["remote_id"],
            "target": row["target"],
            "sessionMode": row["session_mode"],
            "status": row["status"],
            "workspace": row["workspace"],
            "resultPath": row["result_path"],
            "sessionId": row["remote_session_id"],
            "error": row["error"],
            "result": json.loads(row["result_json"]) if row["result_json"] else None,
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
            "submittedAt": row["submitted_at"],
            "completedAt": row["completed_at"],
        }

    @synchronized
    def get(self, job_id):
        return self.public(self.db.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone())

    @synchronized
    def get_by_request_id(self, request_id):
        return self.public(self.db.execute("SELECT * FROM jobs WHERE request_id = ?", (request_id,)).fetchone())

    @synchronized
    def list(self, limit=100):
        rows = self.db.execute("SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?", (limit,)).fetchall()
        return [self.public(row) for row in rows]

    @synchronized
    def active(self):
        rows = self.db.execute(
            "SELECT * FROM jobs WHERE status IN ('queued', 'submitting', 'running', 'input-required') ORDER BY created_at"
        ).fetchall()
        return [self.public(row) for row in rows]

    @synchronized
    def create(self, request_id, target, session_mode, workspace, prompt, acceptance):
        existing = self.get_by_request_id(request_id)
        if existing:
            expected = (target, session_mode, workspace, prompt, acceptance)
            actual = (
                existing["target"], existing["sessionMode"], existing["workspace"],
                self._private(existing["id"], "prompt"), self._private(existing["id"], "acceptance"),
            )
            if actual != expected:
                raise ValueError("requestId 已用于另一个任务，请更换请求 ID")
            return existing
        job_id = str(uuid.uuid4())
        now = utc_now()
        self.db.execute(
            """INSERT INTO jobs (
                id, request_id, target, session_mode, workspace, prompt, acceptance,
                status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)""",
            (job_id, request_id, target, session_mode, workspace, prompt, acceptance, now, now),
        )
        self.db.commit()
        return self.get(job_id)

    @synchronized
    def _private(self, job_id, column):
        row = self.db.execute(f"SELECT {column} FROM jobs WHERE id = ?", (job_id,)).fetchone()
        return row[column] if row else None

    @synchronized
    def instructions(self, job_id):
        row = self.db.execute("SELECT prompt, acceptance FROM jobs WHERE id = ?", (job_id,)).fetchone()
        if row is None:
            raise KeyError(job_id)
        return row["prompt"], row["acceptance"]

    @synchronized
    def update(self, job_id, **fields):
        mapping = {
            "remoteId": "remote_id",
            "status": "status",
            "remoteSessionId": "remote_session_id",
            "resultPath": "result_path",
            "error": "error",
            "submittedAt": "submitted_at",
            "completedAt": "completed_at",
        }
        assignments = []
        values = []
        for key, value in fields.items():
            if key == "result":
                assignments.append("result_json = ?")
                values.append(json.dumps(value, ensure_ascii=False) if value is not None else None)
                continue
            column = mapping.get(key)
            if not column:
                raise ValueError(f"不支持更新字段 {key}")
            assignments.append(f"{column} = ?")
            values.append(value)
        assignments.append("updated_at = ?")
        values.append(utc_now())
        values.append(job_id)
        self.db.execute(f"UPDATE jobs SET {', '.join(assignments)} WHERE id = ?", values)
        self.db.commit()
        return self.get(job_id)

    @synchronized
    def recover_after_restart(self):
        now = utc_now()
        self.db.execute(
            """UPDATE jobs SET status = 'unknown',
                error = '桥接重启前正在等待会话回执。请检查 Qoder 会话；为避免重复执行，不会自动重试。',
                updated_at = ?
            WHERE status = 'submitting' AND remote_session_id IS NULL""",
            (now,),
        )
        self.db.commit()
