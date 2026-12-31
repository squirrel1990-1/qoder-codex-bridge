# Qoder Codex Bridge

让 Codex 作为监督者、Qoder Desktop CN 作为后台执行者的本地桥接工具。Codex 负责任务拆解、验收标准和最终审查，Qoder 负责实际的代码阅读、编辑、运行与测试；整个过程通过本地回环接口完成，不需要模拟前台键鼠，也不抢占你的鼠标和键盘。

> 非 Qoder / OpenAI / DeepSeek 官方项目。使用前请阅读[安全与边界](#安全与边界)与[当前限制](#当前限制)。

## 组成

```text
qoder-codex-bridge/
├── codex-desktop-bridge/   # Qoder 本地 MCP App 插件（必需，核心）
├── delegate-to-qoder/      # Codex Skill 与 Python 委派客户端（必需，Codex 侧）
└── harness-hub/            # 可选持久化 Hub：持久化队列、断线恢复、一键启动
```

### 数据流

```text
Codex（读取 delegate-to-qoder Skill）
        │ 回环 HTTP + 每次启动生成的随机密钥
        ▼
codex-desktop-bridge 插件服务（127.0.0.1）
        │ 任务队列
        ▼
桥接页面（Qoder MCP App，ui/message）
        │ 默认 target=active，追加到当前会话
        ▼
Qoder Desktop CN 执行任务
        │ 写入 <工作区>/.qoder-codex-bridge/<任务ID>/result.json
        ▼
Codex 读回结果并独立检查 diff 与测试
```

可选的 Harness Hub 位于 Codex 与插件之间，提供 SQLite 持久化任务、幂等提交、断线恢复和 Deep Link 重新打开桥接页面的能力。

| 目录 | 作用 |
|---|---|
| `codex-desktop-bridge/` | 安装在 Qoder Desktop CN 中的插件。提供 MCP 入口和回环 HTTP API，页面调用 Qoder 官方 `ui/message` 将任务送入会话。详见该目录的 [README](codex-desktop-bridge/README.md)。 |
| `delegate-to-qoder/` | 安装到 Codex 的 Skill。包含 [SKILL.md](delegate-to-qoder/SKILL.md) 和零依赖 Python 客户端 `scripts/qoder_delegate.py`，负责 `submit / wait / status`。 |
| `harness-hub/` | 可选的持久化控制面。默认数据目录为 `~/.harness-hub`，包含统一客户端 `client.py` 和 `python -m hub start` 一键启动。详见该目录的 [README](harness-hub/README.md)。 |

## 特性

- **可视化控制面板**：可在桥接页面直接填写工作区、任务和验收标准，选择当前会话或新后台会话，加入队列并查看自动刷新的执行状态与结果摘要。
- **可选原会话完成回调**：Codex 侧通知器可在 Qoder 完成后调用官方 `codex exec resume`，向指定 Codex 会话发送结果路径并恢复审查；也可仅使用 `codex queue` 排队消息，不立即启动模型。
- **两种结果获取模式**：默认 `poll` 每 2 秒轮询；`--mode stream` 通过 SSE 长连接由插件主动推送完成事件，延迟近乎即时，但 Codex 仍需保持等待进程在线。
- **默认复用当前会话**：`sessionMode` 默认 `active`，后续委派追加到打开桥接页面的当前 Qoder 会话；只有显式指定 `new` 才新建后台会话。
- **不模拟键鼠**：通过 Qoder 官方 `ui/message` 能力发送任务，不读屏、不点击、不占用前台窗口。
- **本地且最小暴露**：服务只绑定 `127.0.0.1`，要求随机 Bearer 密钥并拒绝带 `Origin` 的浏览器跨源请求。
- **不碰凭据**：不读取 Qoder 私有会话、登录数据或模型密钥，也不需要 Qoder CLI 账号。
- **结果契约**：任务通过 `<工作区>/.qoder-codex-bridge/<任务ID>/result.json` 回报结构化结果。
- **可选持久化与恢复**：Hub 将任务存入 SQLite，Qoder 插件重启或连接信息变化后会自动重新读取 `listener.json`，并避免重复创建会话。

## 环境要求

- Windows 10/11（在 Windows 11 + Qoder Desktop CN 0.6.12 上实测）
- Qoder Desktop CN（插件依赖宿主的 MCP Apps 与 `ui/message` 能力）
- Qoder 内置 Node 运行时（插件通过 `.mcp.json` 中的 `${QODER_NODE_RUNTIME}` 使用，无需单独安装）
- Python 3.10+（Codex 委派客户端和 Hub 只使用标准库，无第三方依赖）
- 已在 Codex 中启用本地 Skills（`~/.codex/skills/`）

开发插件测试需要 Node.js 22+，但只安装和使用插件不需要单独运行它。

## 安装

### 1. 安装 Qoder 插件

从 GitHub Releases 下载 `codex-desktop-bridge-<版本>.zip`，在 Qoder Desktop CN 的扩展/插件界面选择安装本地扩展包并启用；如果你的 Qoder 版本只支持目录安装，则解压压缩包后选择 `codex-desktop-bridge` 目录。安装后确认 MCP 服务连接成功（版本 0.6.1）。

也可以直接从源码目录安装 `codex-desktop-bridge/`。

### 2. 安装 Codex Skill

将 `delegate-to-qoder/` 完整复制到 Codex 的 Skills 目录：

```bash
# macOS / Linux
cp -r delegate-to-qoder ~/.codex/skills/delegate-to-qoder

# Windows PowerShell
Copy-Item -Recurse delegate-to-qoder "$env:USERPROFILE\.codex\skills\delegate-to-qoder"
```

如果 Codex 没立即识别新 Skill，重启 Codex。安装后不要求 Codex 自己运行任何安装脚本或依赖。

### 3. （可选）安装 Harness Hub

Hub 不需要安装，直接源码运行即可：

```bash
cd harness-hub
python -m hub start --session-id "<Qoder 会话 ID>" --workspace "<项目绝对路径>" --enable-recovery
```

`start` 会保存配置、启动 Hub，并通过官方 Deep Link 打开指定会话和桥接页面。之后每天启动只需：

```bash
python -m hub start
```

只启动后台服务、不打开页面：

```bash
python -m hub start --no-open
```

将 Hub 设为 Windows 登录后自动启动（可选，当前默认不启用）：

```bash
python install_startup.py
```

## 使用

### 基本流程

1. 在 Qoder Desktop CN 中打开目标项目的本地工作区会话。
2. 打开桥接页面：在会话右侧边栏 **Apps** 中选择 **Codex 后台桥接**，或直接对 Qoder 说“打开 Codex 后台桥接”，或从左侧 **More → Codex 桥接控制台** 打开。页面显示已连接即可，Qoder 窗口可以最小化。
3. 在 Codex 中描述委派任务，例如“把这个任务交给 Qoder 后台执行：……”。Codex 会按 Skill 写任务文件和验收标准，提交给桥接。
4. 如果 Qoder 弹出权限确认，请人工处理；桥接不会绕过权限模型。
5. Codex 读回 `result.json` 并检查实际改动与测试，而不是直接相信摘要。

### 手动调用客户端

直接使用插件客户端（无需 Hub）：

```bash
python delegate-to-qoder/scripts/qoder_delegate.py submit \
  --workspace "<项目绝对路径>" \
  --prompt-file "<UTF-8 任务文件>" \
  --acceptance-file "<UTF-8 验收文件>"

python delegate-to-qoder/scripts/qoder_delegate.py wait "<任务 ID>" --timeout 1800
python delegate-to-qoder/scripts/qoder_delegate.py status "<任务 ID>"
```

默认 `poll` 模式每 2 秒轮询。需要插件主动推送完成事件时，使用 SSE 长连接：

```bash
python delegate-to-qoder/scripts/qoder_delegate.py wait "<任务 ID>" --mode stream --timeout 1800
```

使用 Hub 客户端：

```bash
cd harness-hub
python client.py submit --workspace "<项目绝对路径>" \
  --prompt-file "<任务文件>" --acceptance-file "<验收文件>" --no-wait
python client.py wait "<任务 ID>" --timeout 1800
python client.py status "<任务 ID>"
```

默认均为 `sessionMode=active`。只有明确需要独立对话时才使用 `--new-session`（或 HTTP 参数 `sessionMode: "new"`）。

### 结果契约

每个任务目录为 `<工作区>/.qoder-codex-bridge/<任务ID>/`。Qoder 先写 `result.tmp` 再重命名为 `result.json`：

```json
{
  "status": "completed",
  "summary": "简要结果",
  "changedFiles": ["src/example.ts"],
  "tests": [
    {"command": "npm test", "status": "passed", "summary": "全部通过"}
  ],
  "remainingIssues": []
}
```

`status` 只能是 `completed` 或 `failed`，结果文件最大 512 KiB，并应保持稳定、可复核。

### Qoder 完成后主动通知 Codex 会话

插件 0.6.1+ 可直接在“Codex 完成回调”面板按“项目 / 对话名称 / UUID”列出并选择全部未归档 Codex 会话，然后选择模式、保存并启动，无需手动敲命令。会话列表只读取元数据，不读取聊天正文。

插件 0.5.0+ 已持久化任务，配套 Codex 通知器监听完成事件，并通过 Codex Desktop 自带 CLI 的 `exec resume` 向指定会话发送消息、恢复执行。这样 Codex 不必一直保持 `wait` 进程。

也可以使用命令行配置：

```bash
python delegate-to-qoder/scripts/qoder_notify.py configure --thread "<Codex会话UUID或精确名称>" --mode resume
```

发送一条不需要工具操作的连通性测试：

```bash
python delegate-to-qoder/scripts/qoder_notify.py test
```

确认无误后持续运行：

```bash
python delegate-to-qoder/scripts/qoder_notify.py run
```

首次启动会跳过已有历史完成任务，只通知之后新完成的任务。`completed` 和 `failed` 都会通知；消息包含任务 ID、工作区和结果路径，并要求 Codex 独立审查。通知失败不会自动重试，可用 `notify "<任务ID>"` 手动重发。重启 Qoder 或插件服务后，已启动的回调会在插件启动时自动恢复；在面板里手动点击“停止回调”后不会自动重启。若目标 Codex 会话正在桌面端打开导致 `resume` 写锁冲突，会自动改用 `codex queue` 排队投递。

> 回调使用 Codex 会话当前模型并可能启动一轮审查，因此会消耗 Codex 额度；恢复长会话时还会带入其上下文。若只想排队消息、之后手动处理，可在配置时使用 `--mode queue`，不立即启动模型。通知器需要保持运行；是否启用以及通知哪个会话由用户明确配置。

## 安全与边界

- **本地回环**：插件与 Hub 的 HTTP 服务均只绑定 `127.0.0.1`，要求随机 Bearer 密钥，并拒绝浏览器跨源请求。
- **不读取私有数据**：不读取 Qoder 私有会话、登录令牌或模型密钥；不需要也不要求分享 `listener.json`、`hub.db` 或任务日志中的项目内容。
- **不绕过权限**：首次安装、创建会话和插件授权仍需用户在 Qoder 中手动确认。
- **默认当前会话**：防止无意中创建大量独立对话；只有明确请求才新建会话。
- **防重复提交**：提交未确认时转为 `unknown`，不自动重试；需要重试同一请求时复用同一个 `requestId`。
- **本地数据位置**：
  - 插件连接信息：`~/.qoder-codex-bridge/listener.json`（含随机密钥，请勿公开；若文件指向已退出进程，存活插件会自动修复）
  - 插件任务与面板历史：`~/.qoder-codex-bridge/jobs.json`（含任务内容和结果摘要，请勿公开）
  - 任务结果：`<工作区>/.qoder-codex-bridge/<任务ID>/result.json`
  - Hub 数据：`~/.harness-hub/`（`hub.db`、`config.json`、`listener.json`）
- **超时语义**：等待超时或本地中断等待不等于 Qoder 后台任务已停止；请用原任务 ID 继续查询，不要重复提交。

## 验证

插件（需要 Node.js 22+，无第三方依赖）：

```bash
cd codex-desktop-bridge
npm run check
npm test
```

Hub（需要 Python 3.10+，无第三方依赖）：

```bash
cd harness-hub
python -m unittest discover -s tests -v
```

测试使用隔离临时目录和模拟 Qoder，不会连接真实 Qoder 或打开窗口。

## 当前限制

- 插件链路已在 Qoder Desktop CN 0.6.12 / Windows 11 上实测；其他 Qoder 版本或操作系统未验证，可能缺少所需的 MCP Apps / `ui/message` 宿主能力。
- 首次会话创建和插件授权仍需人工确认，自动化无法绕过。
- 当前桥接只支持一个页面实例，最多同时提交三个任务，不支持主动取消已接受的 Qoder 会话。
- 任务和面板历史持久化在 `jobs.json`。重启后，未开始的 `queued` 任务继续排队；重启前 `submitting/running` 的任务转为 `unknown`，不自动重发，避免重复执行。已有结果文件的任务会在刷新后自动完成。
- Hub 的持久化、恢复和客户端逻辑由隔离测试覆盖；在真实 Qoder 上启用自动恢复后，建议先自行验证一次重启恢复流程。
- 不包含 DeepSeek Harness（DSH）适配器；当前范围仅为 Codex → Qoder。
- Qoder 的摘要和 `result.json` 是工作报告，不是正确性证明；Codex 仍须独立检查实际 diff 和测试证据。

## 许可证

[MIT](LICENSE)
