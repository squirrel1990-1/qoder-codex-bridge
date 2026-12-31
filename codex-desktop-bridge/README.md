# Codex 后台桥接

这是一个面向 Qoder Desktop CN 的本地 MCP App 插件。它让 Codex 通过 `127.0.0.1` HTTP 接口提交子任务，插件页面使用 Qoder 官方的 `ui/message` 能力把任务送进当前会话（默认）或显式新建的后台会话，避免模拟前台键鼠。

## 工作方式

```text
Codex / qoder_delegate.py
        │ 回环 HTTP + 随机连接密钥
        ▼
插件 MCP 服务 → 会话侧边栏中的桥接页面
                     │ ui/message: target=active（默认）
                     │ 或 target=new, background=true（显式新建）
                     ▼
              Qoder Desktop CN 后台任务
                     │ 写入 result.json
                     ▼
              Codex 查询并独立审查
```

插件不读取 Qoder 私有会话或登录数据，不需要 Qoder CLI 账号，也不包含任何 Qoder/OpenAI 凭据。

## 使用前提

1. 安装并启用插件，等待其 MCP 服务连接成功。
2. 在 Qoder Desktop CN 中打开目标项目的本地工作区会话。
3. 打开会话右侧边栏，从 **More tools / + → Apps** 中选择 **Codex 后台桥接**。如果希望持续使用同一个研究会话，就在该会话中打开桥接；默认 `sessionMode: "active"` 会把后续任务追加到当前会话，不再每次新建对话。只有明确提交 `sessionMode: "new"` 时才创建独立后台会话。若侧边栏没有显示插件，可从左侧 **More → Codex 桥接控制台** 打开，或直接在 Qoder 中说“打开 Codex 后台桥接”。
4. 确认桥接显示已连接。保持标签页存活即可，Qoder 窗口可以最小化。
5. Codex 提交任务时使用的 `workspace` 必须与该 Qoder 工作区一致；任务继承当前会话的工作区、执行目标和模型。

关闭桥接标签页后，不能再领取新任务；已经被 Qoder 接受的后台任务不会因为本地等待停止而自动取消。

## 面板控制

桥接页面不仅显示连接状态，也可以直接提交任务：

1. 填写与当前 Qoder 工作区一致的绝对路径；成功提交后页面会记住该路径。
2. 选择“追加到当前会话”或“新建独立后台会话”。
3. 填写任务内容和可选验收标准，点击“加入委派队列”。
4. 页面自动投递任务并刷新状态，在任务列表中显示任务摘要、会话模式、执行状态和结果摘要。

面板提交与 Codex HTTP 提交共用同一个幂等队列。提交响应未确认时，先检查任务列表；相同内容的重试会复用请求 ID。当前 Qoder 宿主不支持从面板取消已经接受的会话。

## Codex 完成回调

0.6.0 起可直接在面板选择目标 Codex 会话：

1. 在“Codex 完成回调”区域按“项目 / 对话名称 / UUID”选择会话；列表读取本机 Codex 会话元数据，不读取聊天正文，并显示全部未归档会话。
2. 选择 `resume`（完成后恢复会话并自动审查）或 `queue`（只排队消息，不立即启动模型）。
3. 点击“保存并应用”，再点击“启动回调”。更换配置时，运行中的通知器会自动重启。

该功能复用 `delegate-to-qoder/scripts/qoder_notify.py`，因此需要安装配套 Codex Skill、Python 3.10+ 和支持 `exec resume` 的 Codex CLI。自动恢复会消耗 Codex 额度；通知器停止后不影响 Qoder 执行任务，只是不再主动回调。已启动的回调会在插件服务重启后自动恢复；面板点击“停止回调”后不会自动启动。目标会话正在 Codex Desktop 中打开时，`resume` 可能因写锁冲突失败，会自动降级用 `codex queue` 排队投递。

## Codex 侧调用

配套的 `delegate-to-qoder` Skill 位于同级源码目录。直接使用脚本时：

```bash
python scripts/qoder_delegate.py submit --workspace "<项目绝对路径>" --prompt-file "<UTF-8 任务文件>" --acceptance-file "<UTF-8 验收文件>"
```

并行提交时添加 `--no-wait`，保存返回的任务 ID，再执行：

```bash
python scripts/qoder_delegate.py wait "<任务 ID>" --timeout 1800
```

默认 `poll` 模式每 2 秒查询一次。需要由插件主动推送完成事件时，使用 SSE 长连接模式：

```bash
python scripts/qoder_delegate.py wait "<任务 ID>" --mode stream --timeout 1800
```

`stream` 仍需 Codex 的等待进程保持在线；连接中断后可用原任务 ID 重新 `wait`，不会取消 Qoder 后台任务。

连接信息保存在 `~/.qoder-codex-bridge/listener.json`，其中包含每次服务启动时生成的随机密钥。不要分享该文件；它不包含 Qoder 登录令牌。若该文件意外指向已退出的插件进程，存活实例会在约 2 秒内自动修复端口和密钥。

任务元数据和面板历史保存在 `~/.qoder-codex-bridge/jobs.json`，其中包含任务内容、工作区和结果摘要，也不要公开分享。服务启动时会原子读取并恢复该文件。

## 结果契约

每个任务目录为 `<工作区>/.qoder-codex-bridge/<任务 ID>/`。Qoder 被要求先写 `result.tmp`，再重命名为 `result.json`：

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

`status` 只能是 `completed` 或 `failed`。结果文件最大 512 KiB。该隐藏目录不会自动加入 `.gitignore`，可按项目需要自行添加。

## 安全与边界

- HTTP 服务只绑定 `127.0.0.1`，要求随机 Bearer 密钥，并拒绝带 `Origin` 的浏览器跨源请求。
- 不绕过 Qoder 权限模型；任务仍可能需要人工批准。新建会话的创建授权最长等待 12 小时，页面会提示允许或信任插件，不会把短暂未操作误判为失败。
- 提交结果未确认时不会自动重试，以免创建重复任务。重试 HTTP 提交必须复用同一个 `requestId`。
- 若页面未能登记会话回执但结果文件已经落盘，查询任务状态仍会读取结果并完成收尾，不会一直停留在 `submitting`。
- 最多同时提交三个后台任务。
- 当前版本只支持一个桥接页面实例，不支持主动取消已接受的 Qoder 会话。
- 任务和面板历史持久化在 `jobs.json`。重启后，未开始的 `queued` 任务继续排队；重启前 `submitting/running` 的任务转为 `unknown`，不自动重发，避免重复执行。已有结果文件的任务会在刷新后自动完成。
- 等待超时只停止 Codex 的本地等待，不表示 Qoder 后台任务已停止。
- `stream` 模式只改变结果传输方式，仍需 Codex 在线等待；客户端退出或电脑重启后不会主动唤醒 Codex。
- Qoder 的摘要不是正确性证明，Codex 仍须检查实际 diff 和测试证据。

## 开发验证

需要 Node.js 22 或更高版本，无第三方 Node 依赖；回调控制集成测试还需要 Python 3.10+：

```bash
npm run check
npm test
```

集成测试覆盖连接发现、密钥认证、幂等提交、MCP 领取、会话回执登记和结构化结果收集。实际 Qoder 宿主中的后台创建、页面布局和权限行为仍需在安装后验证。
