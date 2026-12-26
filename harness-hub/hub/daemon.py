import argparse
import json
import sys
import time

from .config import hub_home, load_config, save_config
from .core import Hub
from .server import HubHttpServer


def run_server(home, args, open_on_start):
    hub = Hub(home, getattr(args, "qoder_listener", None))
    if args.enable_recovery:
        save_config(home, {"autoRecover": True})
        hub.config["autoRecover"] = True
    server = HubHttpServer(hub)
    listener = server.start()
    print(f"Harness Hub listening on 127.0.0.1:{listener['port']}")
    if open_on_start:
        hub.recovery_opener(hub.deep_link(hub.config["sessionId"]))
        hub.last_recovery = time.monotonic()
    try:
        while True:
            hub.recover()
            time.sleep(5)
    except KeyboardInterrupt:
        pass
    finally:
        server.close()
        hub.close()


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(prog="harness-hub")
    parser.add_argument("--home", help="Hub 数据目录，默认 ~/.harness-hub")
    commands = parser.add_subparsers(dest="command", required=True)

    daemon = commands.add_parser("daemon", help="启动 Hub 与回环 HTTP 服务")
    daemon.add_argument("--qoder-listener", help="Qoder 插件 listener.json 路径")
    daemon.add_argument("--enable-recovery", action="store_true", help="允许通过 Deep Link 自动恢复桥接页面")

    start = commands.add_parser("start", help="一键启动 Hub 并打开绑定桥接页面")
    start.add_argument("--session-id", help="持续使用的 Qoder 会话 ID，首次启动必填")
    start.add_argument("--workspace", help="会话对应的项目目录，首次启动必填")
    start.add_argument("--qoder-listener", help="Qoder 插件 listener.json 路径")
    start.add_argument("--enable-recovery", action="store_true", help="允许通过 Deep Link 自动恢复桥接页面")
    start.add_argument("--no-open", action="store_true", help="只启动服务，不打开 Qoder 页面")

    configure = commands.add_parser("config", help="保存一次性初始化配置")
    configure.add_argument("--session-id", required=True, help="持续使用的 Qoder 会话 ID")
    configure.add_argument("--workspace", required=True, help="会话对应的项目目录")
    configure.add_argument("--qoder-listener", help="Qoder 插件 listener.json 路径")
    configure.add_argument("--enable-recovery", action="store_true", help="允许自动恢复桥接页面")

    commands.add_parser("health", help="读取 Hub 与 Qoder 连接状态")
    args = parser.parse_args()
    home = hub_home(args.home)

    if args.command == "config":
        updates = {
            "sessionId": args.session_id,
            "workspace": args.workspace,
            "autoRecover": args.enable_recovery,
        }
        if args.qoder_listener:
            updates["qoderListener"] = args.qoder_listener
        config = save_config(home, updates)
        print(json.dumps(config, ensure_ascii=False, indent=2))
        return

    if args.command == "start":
        updates = {}
        if args.session_id:
            updates["sessionId"] = args.session_id
        if args.workspace:
            updates["workspace"] = args.workspace
        if args.qoder_listener:
            updates["qoderListener"] = args.qoder_listener
        if args.enable_recovery:
            updates["autoRecover"] = True
        if updates:
            save_config(home, updates)
        config = load_config(home)
        if not config.get("sessionId") or not config.get("workspace"):
            parser.error("首次启动请提供 --session-id 和 --workspace")
        run_server(home, args, not args.no_open)
        return

    if args.command == "health":
        hub = Hub(home, getattr(args, "qoder_listener", None))
        print(json.dumps(hub.health(), ensure_ascii=False, indent=2))
        hub.close()
        return

    run_server(home, args, False)


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    main()
