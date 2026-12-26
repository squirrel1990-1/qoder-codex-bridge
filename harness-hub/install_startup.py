import argparse
import os
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parent


def startup_directory():
    roaming = os.environ.get("APPDATA")
    if not roaming:
        raise RuntimeError("仅支持 Windows 当前用户启动目录")
    return Path(roaming) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"


def daemon_command():
    executable = Path(sys.executable).with_name("pythonw.exe")
    if not executable.exists():
        executable = Path(sys.executable)
    return subprocess.list2cmdline([str(executable), "-m", "hub", "daemon", "--enable-recovery"])


def main():
    parser = argparse.ArgumentParser(description="注册 Harness Hub 当前用户启动项")
    parser.add_argument("--print", action="store_true", help="只打印启动命令，不写文件")
    parser.add_argument("--startup-dir", help="覆盖启动目录，仅用于测试")
    args = parser.parse_args()
    command = daemon_command()
    if args.print:
        print(command)
        return
    directory = Path(args.startup_dir) if args.startup_dir else startup_directory()
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / "harness-hub.cmd"
    target.write_text(
        f'@echo off\r\ncd /d "{ROOT}"\r\nstart "" {command}\r\n',
        encoding="utf-8",
    )
    print(f"已创建启动项：{target}")


if __name__ == "__main__":
    main()
