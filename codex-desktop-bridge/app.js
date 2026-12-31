const statusElement = document.querySelector("#status")
const countsElement = document.querySelector("#counts")
const jobsElement = document.querySelector("#jobs")
const formElement = document.querySelector("#task-form")
const workspaceInput = document.querySelector("#workspace")
const sessionModeInput = document.querySelector("#session-mode")
const promptInput = document.querySelector("#prompt")
const acceptanceInput = document.querySelector("#acceptance")
const submitTaskButton = document.querySelector("#submit-task")
const formStatusElement = document.querySelector("#form-status")
const notifyForm = document.querySelector("#notify-form")
const codexThreadInput = document.querySelector("#codex-thread")
const codexNotifyMode = document.querySelector("#codex-notify-mode")
const saveNotifyButton = document.querySelector("#save-notify")
const toggleNotifyButton = document.querySelector("#toggle-notify")
const notifyStatusElement = document.querySelector("#notify-status")
const pending = new Map()
const statusLabels = {
  queued: "等待提交",
  submitting: "正在提交",
  running: "后台执行中",
  completed: "已完成",
  failed: "失败",
  unknown: "状态未确认",
}
const submissionTimeoutMs = 12 * 60 * 60 * 1000
let sequence = 0
let closed = false
let ready = false
let polling = false
let timer
let hostCapabilities = {}
let panelSubmission = null
let notifyRunning = false
let notifyConfigured = false
let notifyBusy = false
let notifyLoading = false
let notifyDirty = false
let notifyTimer

try {
  workspaceInput.value = localStorage.getItem("codex-bridge-workspace") || ""
} catch {}

const send = message => window.parent.postMessage({ jsonrpc: "2.0", ...message }, "*")

function report(text, error = false) {
  statusElement.textContent = text
  statusElement.dataset.error = String(error)
}

function request(method, params, timeout = 20000) {
  if (closed || pending.size >= 8) return Promise.reject(new Error("桥接页面不可用，请重新打开。"))
  const id = `codex-bridge-${++sequence}`
  return new Promise((resolve, reject) => {
    const clock = setTimeout(() => {
      pending.delete(id)
      reject(new Error("请求结果未确认，不会自动重试写操作。"))
    }, timeout)
    pending.set(id, { resolve, reject, clock })
    try {
      send({ id, method, params })
    } catch {
      clearTimeout(clock)
      pending.delete(id)
      reject(new Error("无法连接 Qoder 宿主，请重新打开桥接页面。"))
    }
  })
}

function applyHostContext(context) {
  if (["light", "dark"].includes(context?.theme)) document.documentElement.dataset.theme = context.theme
}

function jobElement(job) {
  const article = document.createElement("article")
  article.className = "job"
  const head = document.createElement("div")
  head.className = "job-head"
  const id = document.createElement("span")
  id.className = "job-id"
  id.textContent = job.id
  const state = document.createElement("span")
  state.className = "badge"
  state.textContent = statusLabels[job.status] || job.status
  head.append(id, state)
  article.append(head)
  const workspace = document.createElement("p")
  workspace.className = "job-meta"
  workspace.textContent = `${job.sessionMode === "new" ? "独立后台会话" : "当前会话"} · ${job.workspace}`
  article.append(workspace)
  if (job.promptPreview) {
    const prompt = document.createElement("p")
    prompt.className = "job-meta"
    prompt.textContent = job.promptPreview
    article.append(prompt)
  }
  if (job.error) {
    const error = document.createElement("p")
    error.className = "job-result"
    error.textContent = job.error
    article.append(error)
  }
  if (job.result?.summary) {
    const summary = document.createElement("p")
    summary.className = "job-result"
    summary.textContent = job.result.summary
    article.append(summary)
  }
  if (job.sessionMode === "new" && job.sessionId && hostCapabilities.openLinks) {
    const button = document.createElement("button")
    button.type = "button"
    button.textContent = "查看 Qoder 会话"
    button.addEventListener("click", async () => {
      try {
        const params = new URLSearchParams({ sessionId: job.sessionId })
        await request("ui/open-link", { url: `qoder-cn://chat/open?${params}` })
      } catch {
        report("无法打开该会话，请在 Qoder 任务列表中手动查找。", true)
      }
    })
    article.append(button)
  }
  return article
}

function render(data) {
  const jobs = Array.isArray(data?.jobs) ? data.jobs : []
  if (!workspaceInput.value && jobs[0]?.workspace) workspaceInput.value = jobs[0].workspace
  const active = jobs.filter(job => ["queued", "submitting", "running"].includes(job.status)).length
  countsElement.textContent = jobs.length ? `（${active} 个进行中，共显示 ${jobs.length} 个）` : ""
  jobsElement.replaceChildren()
  if (!jobs.length) {
    const empty = document.createElement("p")
    empty.className = "empty"
    empty.textContent = "暂无委派任务"
    jobsElement.append(empty)
    return
  }
  for (const job of jobs) jobsElement.append(jobElement(job))
}

function formReport(text, error = false) {
  formStatusElement.textContent = text
  formStatusElement.dataset.error = String(error)
}

async function enqueueFromPanel(event) {
  event.preventDefault()
  if (!ready) {
    formReport("桥接尚未连接，暂时不能提交。", true)
    return
  }
  const workspace = workspaceInput.value.trim()
  const prompt = promptInput.value.trim()
  const acceptance = acceptanceInput.value.trim()
  const sessionMode = sessionModeInput.value
  if (!workspace || !prompt) {
    formReport("工作区和任务内容不能为空。", true)
    return
  }
  const fingerprint = JSON.stringify([workspace, prompt, acceptance, sessionMode])
  if (!panelSubmission || panelSubmission.fingerprint !== fingerprint) {
    panelSubmission = { fingerprint, requestId: crypto.randomUUID().replaceAll("-", "") }
  }
  submitTaskButton.disabled = true
  try {
    const result = await request("tools/call", {
      name: "bridge_submit",
      arguments: { workspace, prompt, acceptance, sessionMode, requestId: panelSubmission.requestId },
    })
    if (result?.isError) throw new Error(result.content?.[0]?.text || "桥接服务拒绝提交。")
    const job = result?.structuredContent?.job
    if (!job?.id) throw new Error("桥接服务未返回任务 ID。")
    try {
      localStorage.setItem("codex-bridge-workspace", workspace)
    } catch {}
    promptInput.value = ""
    acceptanceInput.value = ""
    panelSubmission = null
    render(result.structuredContent)
    formReport(`任务 ${job.id.slice(0, 8)} 已加入队列，页面会自动投递并刷新状态。`)
  } catch (error) {
    formReport(`${error.message} 请先在任务列表确认是否已创建；相同内容重试会复用请求 ID。`, true)
  } finally {
    submitTaskButton.disabled = !ready
  }
}

formElement.addEventListener("submit", enqueueFromPanel)

function notifyReport(text, error = false) {
  notifyStatusElement.textContent = text
  notifyStatusElement.dataset.error = String(error)
}

function renderNotify(data, force = false) {
  const sessions = Array.isArray(data?.sessions) ? data.sessions : []
  const previous = codexThreadInput.value
  codexThreadInput.replaceChildren()
  const placeholder = document.createElement("option")
  placeholder.value = ""
  placeholder.textContent = sessions.length ? "请选择 Codex 会话" : "未找到 Codex 会话"
  codexThreadInput.append(placeholder)
  for (const session of sessions) {
    const option = document.createElement("option")
    option.value = session.id
    option.textContent = `${session.project || "未标项目"} / ${session.name} · ${session.id}`
    codexThreadInput.append(option)
  }
  if (data?.thread && !sessions.some(session => session.id === data.thread)) {
    const option = document.createElement("option")
    option.value = data.thread
    option.textContent = `当前配置 · ${data.thread}`
    codexThreadInput.append(option)
  }
  if (force || !notifyDirty) {
    codexThreadInput.value = data?.thread || ""
    codexNotifyMode.value = data?.mode === "queue" ? "queue" : "resume"
    notifyDirty = false
  } else codexThreadInput.value = previous
  notifyConfigured = Boolean(data?.configured)
  notifyRunning = Boolean(data?.running)
  toggleNotifyButton.textContent = notifyRunning ? "停止回调" : "启动回调"
  saveNotifyButton.disabled = notifyBusy
  toggleNotifyButton.disabled = notifyBusy || (!notifyRunning && !notifyConfigured)
  const selected = sessions.find(session => session.id === data?.thread)
  const target = selected ? `${selected.project || "未标项目"} / ${selected.name}` : data?.thread || "未配置"
  notifyReport(notifyRunning ? `运行中 · ${target}` : notifyConfigured ? `已配置未启动 · ${target}` : "请选择 Codex 会话并保存。")
}

async function callNotifyTool(name, args = {}) {
  const result = await request("tools/call", { name, arguments: args })
  if (result?.isError) throw new Error(result.content?.[0]?.text || "Codex 回调控制失败。")
  return result?.structuredContent
}

async function refreshNotifyStatus() {
  if (!ready || notifyBusy || notifyLoading) return
  notifyLoading = true
  try {
    renderNotify(await callNotifyTool("bridge_codex_notify_status"))
  } catch (error) {
    notifyReport(error.message, true)
  } finally {
    notifyLoading = false
  }
}

notifyForm.addEventListener("submit", async event => {
  event.preventDefault()
  if (notifyBusy) return
  const thread = codexThreadInput.value.trim()
  if (!thread) {
    notifyReport("请选择或输入目标 Codex 会话。", true)
    return
  }
  notifyBusy = true
  saveNotifyButton.disabled = true
  toggleNotifyButton.disabled = true
  try {
    const data = await callNotifyTool("bridge_codex_notify_configure", { thread, mode: codexNotifyMode.value })
    renderNotify(data, true)
  } catch (error) {
    notifyReport(error.message, true)
  } finally {
    notifyBusy = false
    saveNotifyButton.disabled = false
    toggleNotifyButton.disabled = !notifyRunning && !notifyConfigured
  }
})

toggleNotifyButton.addEventListener("click", async () => {
  if (notifyBusy) return
  notifyBusy = true
  toggleNotifyButton.disabled = true
  try {
    const data = await callNotifyTool(notifyRunning ? "bridge_codex_notify_stop" : "bridge_codex_notify_start")
    renderNotify(data, true)
  } catch (error) {
    notifyReport(error.message, true)
  } finally {
    notifyBusy = false
    toggleNotifyButton.disabled = !notifyRunning && !notifyConfigured
  }
})

codexThreadInput.addEventListener("change", () => { notifyDirty = true })
codexNotifyMode.addEventListener("change", () => { notifyDirty = true })

async function markUnconfirmed(jobId, message) {
  try {
    await request("tools/call", { name: "bridge_mark_unconfirmed", arguments: { jobId, message } })
  } catch {
    // The server expires an unacknowledged submission without requeueing it.
  }
}

async function submitJob(job) {
  const isNewSession = job.sessionMode === "new"
  report(isNewSession
    ? `正在等待 Qoder 创建后台会话 ${job.id.slice(0, 8)}。若出现授权弹窗，请选择允许或信任此插件。`
    : `正在把任务 ${job.id.slice(0, 8)} 追加到当前 Qoder 会话…`)
  const messageMeta = isNewSession
    ? { target: "new", send: true, background: true }
    : { target: "active", send: true }
  const modes = hostCapabilities.experimental?.["qoder/message"]?.permissionModes
  if (isNewSession && Array.isArray(modes) && modes.includes("acceptEdits")) messageMeta.permissionMode = "acceptEdits"
  const messageCapabilities = hostCapabilities.experimental?.["qoder/message"]
  if (isNewSession && !(messageCapabilities?.background && messageCapabilities?.sessionReceipt)) {
    await markUnconfirmed(job.id, "当前 Qoder 会话不支持新建后台会话。请改用当前会话追加模式，或升级 Qoder。")
    report("当前会话不支持新建后台任务，未自动改投其他会话。", true)
    return
  }
  let result
  try {
    result = await request("ui/message", {
      role: "user",
      content: [{ type: "text", text: job.message }],
      _meta: { "qoder/message": messageMeta },
    }, submissionTimeoutMs)
  } catch (error) {
    await markUnconfirmed(job.id, `${error.message} 请检查 Qoder 是否已创建会话，不要直接重复提交。`)
    report("提交结果未确认，请检查 Qoder 会话；未自动重试。", true)
    return
  }
  const sessionId = isNewSession ? result?._meta?.["qoder/message"]?.sessionId : "active"
  if (!sessionId) {
    await markUnconfirmed(job.id, "Qoder 未返回会话 ID。请检查是否已创建会话，不要直接重复提交。")
    report("提交结果未确认，请检查 Qoder 会话；未自动重试。", true)
    return
  }
  const acknowledged = await request("tools/call", {
    name: "bridge_mark_submitted",
    arguments: { jobId: job.id, sessionId },
  })
  if (acknowledged?.isError) throw new Error("无法登记已提交的 Qoder 会话。")
  report(isNewSession ? "任务已在后台运行，可以继续使用电脑。" : "任务已追加到当前 Qoder 会话。")
}

async function poll() {
  if (closed || !ready || polling) return
  polling = true
  try {
    const result = await request("tools/call", { name: "bridge_poll", arguments: {} })
    if (result?.isError) throw new Error("桥接服务拒绝了状态请求。")
    render(result?.structuredContent)
    const job = result?.structuredContent?.job
    if (job) await submitJob(job)
    else report("桥接已连接，等待 Codex 委派。")
  } catch (error) {
    report(error.message, true)
  } finally {
    polling = false
    if (!closed) timer = setTimeout(poll, 1500)
  }
}

function receive(event) {
  if (event.source !== window.parent || closed) return
  const message = event.data
  if (!message || message.jsonrpc !== "2.0" || typeof message !== "object") return
  if (!message.method && pending.has(message.id)) {
    const task = pending.get(message.id)
    if (!("error" in message) && !("result" in message)) return
    pending.delete(message.id)
    clearTimeout(task.clock)
    if (message.error) task.reject(new Error(message.error.message || "Qoder 宿主未完成请求。"))
    else task.resolve(message.result)
    return
  }
  if (message.method === "ui/notifications/tool-result") {
    render(message.params?.structuredContent)
  } else if (message.method === "ui/notifications/host-context-changed") {
    applyHostContext(message.params)
  } else if (message.id !== undefined) {
    if (message.method === "ping") send({ id: message.id, result: {} })
    else if (message.method === "ui/resource-teardown") {
      send({ id: message.id, result: {} })
      dispose()
    } else send({ id: message.id, error: { code: -32601, message: "Method not supported" } })
  }
}

function dispose() {
  if (closed) return
  closed = true
  clearTimeout(timer)
  clearInterval(notifyTimer)
  for (const task of pending.values()) {
    clearTimeout(task.clock)
    task.reject(new Error("桥接页面已关闭。"))
  }
  pending.clear()
  submitTaskButton.disabled = true
  window.removeEventListener("message", receive)
  window.removeEventListener("pagehide", dispose)
  report("桥接页面已关闭")
}

window.addEventListener("message", receive)
window.addEventListener("pagehide", dispose)

if (window.parent === window) {
  report("请在 Qoder Desktop CN 的会话侧边栏中打开此插件。", true)
} else {
  request("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "codex-desktop-bridge", version: "0.6.2" },
    appCapabilities: { availableDisplayModes: ["fullscreen"] },
  }).then(result => {
    if (closed) return
    if (result?.protocolVersion !== "2026-01-26") throw new Error("Qoder MCP Apps 协议版本不匹配。")
    hostCapabilities = result.hostCapabilities || {}
    applyHostContext(result.hostContext)
    ready = Boolean(hostCapabilities.serverTools && hostCapabilities.message)
    submitTaskButton.disabled = !ready
    send({ method: "ui/notifications/initialized", params: {} })
    if (!ready) {
      formReport("当前会话不支持消息投递。", true)
      notifyReport("桥接不可用，无法控制 Codex 回调。", true)
      report("当前 Qoder 会话不支持消息投递。请在本地工作区的会话侧边栏中打开，并升级 Qoder。", true)
      return
    }
    formReport("可手动提交任务，也可等待 Codex 委派。")
    report("桥接已连接，等待 Codex 委派。")
    void refreshNotifyStatus()
    notifyTimer = setInterval(refreshNotifyStatus, 5000)
    void poll()
  }).catch(error => {
    if (!closed) report(error.message, true)
  })
}
