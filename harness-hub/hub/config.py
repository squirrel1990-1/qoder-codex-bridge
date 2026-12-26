import json
import os
from pathlib import Path


DEFAULTS = {
    "target": "qoder",
    "workspace": None,
    "sessionId": None,
    "autoRecover": False,
    "recoverAfterSec": 15,
    "recoverCooldownSec": 60,
}


def hub_home(value=None):
    if value:
        return Path(value).expanduser().resolve()
    if os.environ.get("HARNESS_HUB_HOME"):
        return Path(os.environ["HARNESS_HUB_HOME"]).expanduser().resolve()
    return Path.home() / ".harness-hub"


def qoder_listener_path(value=None):
    if value:
        return Path(value).expanduser().resolve()
    if os.environ.get("QODER_CODEX_BRIDGE_HOME"):
        return Path(os.environ["QODER_CODEX_BRIDGE_HOME"]).expanduser().resolve() / "listener.json"
    return Path.home() / ".qoder-codex-bridge" / "listener.json"


def load_config(home):
    path = home / "config.json"
    if not path.exists():
        return dict(DEFAULTS)
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("config.json 必须是对象")
    return {**DEFAULTS, **data}


def save_config(home, updates):
    home.mkdir(parents=True, exist_ok=True)
    config = {**load_config(home), **updates}
    target = home / "config.json"
    temporary = home / "config.json.tmp"
    temporary.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(target)
    return config
