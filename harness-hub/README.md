# Harness Hub

Harness Hub 是 Codex → Qoder 的本地任务控制面。它把现有 Qoder MCP App 插件包装成可持续运行的服务：持久化任务、断线恢复、自动重新打开桥接页面，以及统一的 `submit / wait / status` 客户端。

当前版本只支持 **Codex → Qoder**，不包含 DSH 适配器。

## 架构

```text
Codex / client.py
      │ 127.0.0.1 + Bearer token
      ▼
Harness Hub daemon
      ├── hub.db：SQLite 持久化队列
      ├── 状态恢复与幂等提交
      ├── Deep Link 自动恢复（默认关闭）
      ▼
现有 Qoder Desktop CN 桥接插件
      └── 当前 Qoder 会话
```

Hub 不读取 Qoder 凭据、私有会话或模型密钥。Qoder 仍负责实际模型调用、工具执行和权限审批。

## 一次性初始化

先安装并授权现有 Qoder 插件，确定要持续使用的 Qoder 会话。会话 ID 可从该会话链接或已有桥接回执中获得。

在本目录一键启动：

```bash
python -m hub start --session-id "<Qoder 会话 ID>" --workspace "<项目绝对路径>" --enable-recovery
```

`start` 会保存配置、启动 Hub，并通过官方 Deep Link 打开指定会话和桥接页。之后再次启动只需：

```bash
python -m hub start
```

如果只需要后台服务、不打开页面，使用 `python -m hub start --no-open`。旧命令 `python -m hub daemon --enable-recovery` 仍可单独启动服务。

`--enable-recovery` 允许 Hub 在任务未被领取或 Qoder 连接失效时，通过官方 Deep Link 重新打开指定会话和 `open_bridge_thread`。只有存在活动任务且配置开启时才会触发；空闲状态不会自动打开 Qoder。

首次创建会话和插件授权仍必须由用户确认，Hub 不绕过权限模型。

## 客户端

```bash
python client.py submit --workspace "<项目绝对路径>" --prompt-file "<任务文件>" --acceptance-file "<验收文件>"
```

只提交、不等待：

```bash
python client.py submit --workspace "<项目绝对路径>" --prompt-file "<任务文件>" --no-wait
```

继续等待或查询：

```bash
python client.py wait "<任务 ID>" --timeout 1800
python client.py status "<任务 ID>"
```

默认 `sessionMode=active`，任务追加到当前会话。只有明确需要独立对话时才添加 `--new-session`。

## Windows 登录后自动启动

完成一次性配置后，运行：

```bash
python install_startup.py
```

这会在当前用户的 Startup 目录创建 `harness-hub.cmd`，登录 Windows 后自动启动 Hub。查看启动命令但不写文件：

```bash
python install_startup.py --print
```

停止自动启动时，从 Startup 目录删除该 `.cmd` 文件，并结束当前 Hub 进程。

## 恢复语义

- ** queued**：可以安全重投，始终复用同一个 `requestId`。
- **submitting 且没有会话 ID**：重启后转为 `unknown`，不自动重试，避免重复创建会话。
- **running 且已有会话 ID**：不重复创建会话，直接读取工作区中的 `result.json`，即使 Qoder 插件暂时丢失任务记录也不影响结果收集。
- **unknown**：需要人工检查 Qoder 会话，不自动推断成功或失败。

Hub 每次调用都会重新读取 Qoder 插件的 `listener.json`，因此插件更新端口或连接密钥后无需修改 Hub 配置。

## 数据与安全

默认数据目录为 `~/.harness-hub`：

- `hub.db`：任务内容、状态和结果；
- `config.json`：工作区、会话 ID 和恢复开关；
- `listener.json`：Hub 的回环地址和随机连接密钥。

HTTP 仅绑定 `127.0.0.1`，要求 Bearer 密钥并拒绝浏览器跨源请求。不要分享 `listener.json`、任务数据库或日志中的敏感项目内容。

## 验证

需要 Python 3.10 或更高版本，无第三方依赖：

```bash
python -m unittest discover -s tests -v
```

测试覆盖幂等提交、并发提交、SQLite 持久化、Hub 重启、Qoder 记录丢失、伪造 Deep Link、回环 HTTP 接口和统一客户端端到端流程。测试不会连接真实 Qoder，也不会打开窗口。

## 当前限制

- 仍需要 Qoder Desktop CN 和现有桥接插件；本改造尚未在真实 Qoder 上执行切换验证。
- 自动恢复只提供 Deep Link 能力，不能替代首次人工授权。
- 当前 Qoder 适配器不支持主动取消会话。
- Hub 的恢复逻辑不会读取完整 Qoder 对话内容；Codex 仍须审查实际 diff 和测试证据。
- 本次开发没有修改正在运行的插件、当前会话或已安装的 Codex Skill。
