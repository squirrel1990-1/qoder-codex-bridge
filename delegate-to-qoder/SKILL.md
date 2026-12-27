---
name: delegate-to-qoder
description: 将边界明确的编码、调试、重构和测试子任务委派给本机 Qoder Desktop CN 后台执行。用户提到“交给 Qoder”“用 Qoder 执行”“节省 Codex 额度”或需要两个 Harness 协作且不操作前台窗口时使用；不用于读取 Qoder 私有会话、模拟键鼠或无条件执行开放式大任务。
---

# 委派给 Qoder

让 Codex 保留任务拆解、验收标准、关键决策和最终审查，把代码阅读、编辑与测试等执行工作交给 Qoder。不要把 Codex 变成逐条指挥 Qoder 的中间日志处理器。

## 确认桥接前提

确认目标项目与 Qoder 当前工作区一致，并且用户已在该工作区的会话侧边栏打开“Codex 后台桥接”。桥接不可用时，请用户打开页面；不要通过桌面自动化代替打开操作，不要尝试读取 Qoder 私有存储。

默认把后续委派追加到桥接页面所在的当前会话。需要连续研究时，让用户在同一个研究会话中打开桥接，不要每次新建对话；只有用户明确要求独立会话时才考虑 `sessionMode: "new"`。每个桥接页面只服务其继承的工作区和当前会话，最多同时提交三个任务。任务可能需要用户在 Qoder 中处理权限确认。

## 构造可独立执行的委派

给 Qoder 一个边界清楚、可以独立完成的大子任务，而不是大量微小步骤。任务内容必须包含：

- 相关背景和目标文件范围；
- 要修改或验证的实际行为；
- 已知约束和禁止操作；
- 可执行的验收标准；
- 与结果相关的路径或测试命令。

不要在任务中写入密码、令牌或其他凭据。不要要求 Qoder 提交或推送 Git。将长任务和验收标准分别写成 UTF-8 临时文件，避免 shell 引号破坏内容。

## 提交并等待

解析此 Skill 所在目录为 `<skill-dir>`，使用 Python 标准库脚本，不安装依赖：

```bash
python "<skill-dir>/scripts/qoder_delegate.py" submit --workspace "<项目绝对路径>" --prompt-file "<任务文件>" --acceptance-file "<验收文件>"
```

需要并行委派时添加 `--no-wait`，保存返回的任务 ID，随后读取结果：

```bash
python "<skill-dir>/scripts/qoder_delegate.py" wait "<任务 ID>" --timeout 1800
python "<skill-dir>/scripts/qoder_delegate.py" status "<任务 ID>"
```

默认 `poll` 模式每 2 秒轮询。需要插件主动推送完成事件时，使用 `--mode stream`；它通过 SSE 长连接工作，但仍要求 Codex 的等待进程保持在线，连接中断后用原任务 ID 重新 `wait`，不要重新提交任务。

可能重试同一提交时，生成并复用唯一 `--request-id`。提交结果未确认时，不要直接创建另一个请求 ID 重试；先检查 Qoder 会话，避免重复执行。

等待超时或本地中断等待不等于 Qoder 任务已停止。使用原任务 ID 继续等待，不要重复提交。

## 可选原会话完成回调

如果用户已明确配置并运行 `scripts/qoder_notify.py`，Qoder 任务进入 `completed/failed` 后，通知器会通过 Codex 官方 `codex exec resume` 向用户指定的 Codex 会话发送结果路径并恢复审查；用户也可选择仅 `codex queue` 排队消息、不立即启动模型。不要自行选择目标会话、启动常驻通知器或修改其配置；目标会话和是否启用由用户决定。该回调会产生一次 Codex 模型调用，不能把它当作免费通知。

## 审查执行结果

把 Qoder 返回的 JSON 视为工作报告，而不是正确性证明。Codex 必须检查实际 diff、修改范围和测试证据，运行必要的独立验证，并向用户区分：

- Qoder 报告完成与 Codex 独立验证完成；
- 测试通过、测试失败与未运行；
- 实际遗留问题与仅仅未确认的状态。

若结果文件缺失或状态为 `unknown`，先检查 Qoder 会话和任务目录，不要假定失败或成功。
