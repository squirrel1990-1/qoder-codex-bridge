import { createServer } from "node:http"
import { spawn } from "node:child_process"
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const version = "0.6.2"
const resourceUri = "ui://codex-desktop-bridge/main.html"
const bridgeHome = path.resolve(process.env.QODER_CODEX_BRIDGE_HOME || path.join(os.homedir(), ".qoder-codex-bridge"))
const listenerPath = path.join(bridgeHome, "listener.json")
const storePath = path.join(bridgeHome, "jobs.json")
const codexHome = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"))
const notifyConfigPath = path.join(codexHome, "qoder-notify-config.json")
const notifyPidPath = path.join(codexHome, "qoder-notify.pid")
const notifyEnabledPath = path.join(codexHome, "qoder-notify.enabled")
const notifyLogPath = path.join(codexHome, "qoder-notify.log")
const notifyHelper = path.resolve(process.env.QODER_CODEX_NOTIFY_HELPER || path.join(codexHome, "skills", "delegate-to-qoder", "scripts", "qoder_notify.py"))
const notifyPython = process.env.QODER_CODEX_NOTIFY_PYTHON || "python"
const token = randomBytes(32).toString("base64url")
const jobs = new Map()
const requestIndex = new Map()
const queue = []
const streams = new Map()
const terminalStatuses = new Set(["completed", "failed", "unknown"])
let streamTimer
const maxConcurrent = 3
const submissionTimeoutMs = 12 * 60 * 60 * 1000
const maxResultBytes = 512 * 1024
const pageScript = (await readFile(new URL("./app.js", import.meta.url), "utf8")).replaceAll("</script", "<\\/script")
const html = (await readFile(new URL("./app.html", import.meta.url), "utf8")).replace("/* APP_SCRIPT */", () => pageScript)
const emptySchema = { type: "object", properties: {}, additionalProperties: false }
const tools = [
  {
    name: "open_bridge",
    title: "打开 Codex 桥接",
    description: "在当前 Qoder 会话中打开 Codex 后台桥接页面。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri } },
  },
  {
    name: "open_bridge_global",
    title: "Codex 桥接控制台",
    description: "从左侧 More 菜单打开 Codex 后台桥接控制台。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri, visibility: ["app"] }, "qoder/ui": { entrypoints: [{ type: "global" }] } },
  },
  {
    name: "open_bridge_thread",
    title: "Codex 后台桥接",
    description: "在当前工作区旁打开 Codex 后台任务桥接页面。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri, visibility: ["app"] }, "qoder/ui": { entrypoints: [{ type: "thread" }] } },
  },
  {
    name: "bridge_codex_notify_status",
    description: "读取 Codex 会话列表和完成回调状态，仅供桥接页面调用。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "bridge_codex_notify_configure",
    description: "配置目标 Codex 会话和完成回调模式，仅供桥接页面调用。",
    inputSchema: {
      type: "object",
      properties: {
        thread: { type: "string", minLength: 1, maxLength: 200 },
        mode: { type: "string", enum: ["resume", "queue"] },
      },
      required: ["thread", "mode"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "bridge_codex_notify_start",
    description: "启动 Qoder 到 Codex 的完成回调，仅供桥接页面调用。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "bridge_codex_notify_stop",
    description: "停止 Qoder 到 Codex 的完成回调，仅供桥接页面调用。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "bridge_submit",
    description: "从桥接控制面板加入一个委派任务，仅供桥接页面调用。",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string", minLength: 1, maxLength: 4096 },
        prompt: { type: "string", minLength: 1, maxLength: 60000 },
        acceptance: { type: "string", maxLength: 20000 },
        sessionMode: { type: "string", enum: ["active", "new"] },
        requestId: { type: "string", pattern: "^[A-Za-z0-9_-]{8,128}$" },
      },
      required: ["workspace", "prompt", "requestId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "bridge_poll",
    description: "读取桥接状态并领取一个待提交任务，仅供桥接页面调用。",
    inputSchema: emptySchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "bridge_mark_submitted",
    description: "记录 Qoder 已接受的后台会话，仅供桥接页面调用。",
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string" }, sessionId: { type: "string", minLength: 1, maxLength: 128 } },
      required: ["jobId", "sessionId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
  {
    name: "bridge_mark_unconfirmed",
    description: "记录提交结果未确认，禁止自动重试，仅供桥接页面调用。",
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string" }, message: { type: "string", maxLength: 500 } },
      required: ["jobId", "message"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    _meta: { ui: { visibility: ["app"] } },
  },
]

let offersApps = false

function publicJob(job, includeMessage = false) {
  const value = {
    id: job.id,
    requestId: job.requestId,
    sessionMode: job.sessionMode,
    status: job.status,
    workspace: job.workspace,
    promptPreview: job.prompt.length > 120 ? `${job.prompt.slice(0, 120)}…` : job.prompt,
    resultPath: job.resultPath,
    sessionId: job.sessionId,
    error: job.error,
    result: job.result,
    createdAt: job.createdAt,
    submittedAt: job.submittedAt,
    completedAt: job.completedAt,
  }
  if (includeMessage) value.message = job.message
  return value
}

function snapshot(job) {
  return {
    version,
    listener: "127.0.0.1",
    job: job ? publicJob(job, true) : null,
    jobs: [...jobs.values()].reverse().slice(0, 30).map(item => publicJob(item)),
  }
}

function toolResult(data, text = "桥接状态已更新。") {
  return { content: [{ type: "text", text }], structuredContent: data }
}

function stopStreamTimerIfIdle() {
  if (!streamTimer || [...streams.values()].some(responses => responses.size > 0)) return
  clearInterval(streamTimer)
  streamTimer = undefined
}

function removeStream(jobId, response) {
  const responses = streams.get(jobId)
  if (!responses) return
  responses.delete(response)
  if (responses.size === 0) streams.delete(jobId)
  stopStreamTimerIfIdle()
}

function writeJobEvent(response, job) {
  if (response.destroyed || response.writableEnded) return
  response.write(`event: job\ndata: ${JSON.stringify(publicJob(job))}\n\n`)
}

function publishJob(job) {
  const responses = streams.get(job.id)
  if (!responses) return
  for (const response of [...responses]) {
    if (response.destroyed || response.writableEnded) {
      removeStream(job.id, response)
      continue
    }
    writeJobEvent(response, job)
    if (terminalStatuses.has(job.status)) response.end()
  }
}

async function refreshAndPublish(job) {
  const previous = JSON.stringify([job.status, job.sessionId, job.error, job.completedAt])
  await refreshJob(job)
  if (previous !== JSON.stringify([job.status, job.sessionId, job.error, job.completedAt])) publishJob(job)
}

function ensureStreamTimer() {
  if (streamTimer) return
  streamTimer = setInterval(() => {
    for (const [jobId, responses] of streams) {
      const job = jobs.get(jobId)
      if (job) void refreshAndPublish(job).catch(error => process.stderr.write(`SSE refresh error: ${error.message}\n`))
      for (const response of responses) {
        if (!response.destroyed && !response.writableEnded) response.write(": ping\n\n")
      }
    }
  }, 1000)
}

function startStream(request, response, job) {
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    "Connection": "keep-alive",
    "X-Content-Type-Options": "nosniff",
  })
  response.flushHeaders?.()
  let responses = streams.get(job.id)
  if (!responses) {
    responses = new Set()
    streams.set(job.id, responses)
  }
  responses.add(response)
  response.once("close", () => removeStream(job.id, response))
  writeJobEvent(response, job)
  if (terminalStatuses.has(job.status)) response.end()
  else ensureStreamTimer()
}

function validateResult(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("结果必须是 JSON 对象")
  if (!["completed", "failed"].includes(value.status)) throw new Error("status 必须是 completed 或 failed")
  if (typeof value.summary !== "string" || !value.summary.trim()) throw new Error("summary 必须是非空字符串")
  if (value.changedFiles !== undefined && (!Array.isArray(value.changedFiles) || value.changedFiles.some(item => typeof item !== "string"))) {
    throw new Error("changedFiles 必须是字符串数组")
  }
  if (value.remainingIssues !== undefined && (!Array.isArray(value.remainingIssues) || value.remainingIssues.some(item => typeof item !== "string"))) {
    throw new Error("remainingIssues 必须是字符串数组")
  }
  if (value.tests !== undefined && !Array.isArray(value.tests)) throw new Error("tests 必须是数组")
  return value
}

async function refreshJob(job) {
  const previous = JSON.stringify([job.status, job.error, job.completedAt, job.result])
  if (job.status === "submitting" && Date.now() - job.pickedAt > submissionTimeoutMs) {
    job.status = "unknown"
    job.error = "提交状态未确认。请检查 Qoder 会话；为避免重复执行，不会自动重试。"
  }
  if (["queued", "completed", "failed"].includes(job.status)) return
  try {
    const info = await stat(job.resultPath)
    if (info.size > maxResultBytes) throw new Error("结果文件超过 512 KiB")
    const result = validateResult(JSON.parse(await readFile(job.resultPath, "utf8")))
    job.result = result
    job.status = result.status
    job.completedAt = new Date().toISOString()
    job.error = undefined
  } catch (error) {
    if (error?.code !== "ENOENT") {
      job.status = "failed"
      job.error = `结果文件无效：${error.message}`
      job.completedAt = new Date().toISOString()
    }
  }
  if (previous !== JSON.stringify([job.status, job.error, job.completedAt, job.result])) persistJobs()
}

async function refreshJobs() {
  await Promise.all([...jobs.values()].map(refreshJob))
}

function buildMessage(job) {
  return [
    "你是 Codex 委派给 Qoder Desktop 的后台执行端。",
    `工作区：${job.workspace}`,
    "只在上述工作区内完成任务。不要提交或推送 Git，不要访问或修改其他项目。",
    "",
    "任务：",
    job.prompt,
    "",
    "验收标准：",
    job.acceptance || "完成任务，并运行与修改相关的合理验证；无法验证时明确说明原因。",
    "",
    "无论成功、失败或受阻，结束时都必须写结构化结果。先写入 result.tmp，再重命名为 result.json，目标路径：",
    job.resultPath,
    "",
    "JSON 格式：",
    "{",
    '  "status": "completed 或 failed",',
    '  "summary": "简要结果",',
    '  "changedFiles": ["相对工作区的文件路径"],',
    '  "tests": [{"command": "实际命令", "status": "passed、failed 或 not_run", "summary": "结果"}],',
    '  "remainingIssues": ["尚未解决的问题"]',
    "}",
    "结果文件不是任务完成的替代品；必须先完成实际修改与验证。",
  ].join("\n")
}

async function resolveWorkspace(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || value.includes("\0")) throw httpError(400, "workspace 必须是有效的绝对目录")
  if (!path.isAbsolute(value)) throw httpError(400, "workspace 必须是绝对路径")
  try {
    const resolved = await realpath(path.resolve(value))
    if (!(await stat(resolved)).isDirectory()) throw new Error("not a directory")
    return resolved
  } catch {
    throw httpError(400, "workspace 目录不存在或不可访问")
  }
}

function validateText(value, name, maxLength, required) {
  if (value === undefined && !required) return ""
  if (typeof value !== "string" || value.length > maxLength || (required && !value.trim())) {
    throw httpError(400, `${name} 长度或格式无效`)
  }
  return value
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"))
  } catch {
    return null
  }
}

function codexSessionsFromIndex() {
  let text
  try {
    text = readFileSync(path.join(codexHome, "session_index.jsonl"), "utf8")
  } catch {
    return []
  }
  const byId = new Map()
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const value = JSON.parse(line)
      if (typeof value.id !== "string" || !value.id) continue
      byId.set(value.id, {
        id: value.id,
        name: typeof value.thread_name === "string" && value.thread_name ? value.thread_name : value.id,
        project: "",
        cwd: "",
        updatedAtMs: Date.parse(value.updated_at) || 0,
      })
    } catch {}
  }
  return [...byId.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs)
}

let sessionCacheTime = 0
let sessionCache = []

async function codexSessions() {
  if (Date.now() - sessionCacheTime < 30000) return sessionCache
  try {
    const output = await runNotifyHelper(["sessions"])
    const value = JSON.parse(output)
    if (!Array.isArray(value.sessions)) throw new Error("会话列表格式无效")
    sessionCache = value.sessions
  } catch {
    sessionCache = codexSessionsFromIndex()
  }
  sessionCacheTime = Date.now()
  return sessionCache
}

async function notifyStatus() {
  const config = readJsonFile(notifyConfigPath) || {}
  let pid = 0
  try {
    pid = Number(readFileSync(notifyPidPath, "utf8").trim())
  } catch {}
  const running = Number.isInteger(pid) && pid > 0 && processAlive(pid)
  return {
    configured: typeof config.thread === "string" && Boolean(config.thread.trim()),
    thread: typeof config.thread === "string" ? config.thread : "",
    mode: config.mode === "queue" ? "queue" : "resume",
    codexPath: typeof config.codexPath === "string" ? config.codexPath : "",
    running,
    pid: running ? pid : null,
    logPath: notifyLogPath,
    sessions: await codexSessions(),
  }
}

function runNotifyHelper(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(notifyPython, ["-I", notifyHelper, ...args], {
      env: { ...process.env, CODEX_HOME: codexHome, QODER_CODEX_BRIDGE_HOME: bridgeHome },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", chunk => { stdout = `${stdout}${chunk}`.slice(-2000000) })
    child.stderr.on("data", chunk => { stderr = `${stderr}${chunk}`.slice(-8000) })
    child.once("error", reject)
    child.once("exit", code => code === 0 ? resolve(stdout) : reject(new Error((stderr || stdout).trim() || `通知器配置命令返回 ${code}`)))
  })
}

async function startNotify() {
  const current = await notifyStatus()
  if (current.running) return current
  if (!current.configured) throw new Error("请先选择并保存目标 Codex 会话。")
  await mkdir(codexHome, { recursive: true })
  const logFd = openSync(notifyLogPath, "a")
  const child = spawn(notifyPython, ["-I", notifyHelper, "run"], {
    env: { ...process.env, CODEX_HOME: codexHome, QODER_CODEX_BRIDGE_HOME: bridgeHome },
    detached: true,
    stdio: ["ignore", logFd, logFd],
    windowsHide: true,
  })
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve)
    child.once("error", reject)
  })
  child.unref()
  closeSync(logFd)
  writeFileSync(notifyPidPath, String(child.pid), { mode: 0o600 })
  writeFileSync(notifyEnabledPath, "1", { mode: 0o600 })
  return await notifyStatus()
}

async function stopNotify() {
  const current = await notifyStatus()
  if (current.pid) process.kill(current.pid)
  for (let attempt = 0; attempt < 20 && processAlive(current.pid); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  if (current.pid && processAlive(current.pid)) throw new Error("通知器进程尚未停止。")
  try {
    unlinkSync(notifyPidPath)
  } catch {}
  try {
    writeFileSync(notifyEnabledPath, "0", { mode: 0o600 })
  } catch {}
  return await notifyStatus()
}

async function autoStartNotify() {
  let flag = ""
  try {
    flag = readFileSync(notifyEnabledPath, "utf8").trim()
  } catch {}
  if (flag === "0") return
  const current = await notifyStatus()
  if (current.running || !current.configured) return
  await startNotify()
}

async function configureNotify(thread, mode) {
  if (typeof thread !== "string" || !thread.trim() || thread.length > 200 || !["resume", "queue"].includes(mode)) {
    throw new Error("Codex 会话或回调模式无效。")
  }
  const wasRunning = (await notifyStatus()).running
  if (wasRunning) await stopNotify()
  await runNotifyHelper(["configure", "--thread", thread.trim(), "--mode", mode, "--jobs-path", storePath])
  if (wasRunning) await startNotify()
  return await notifyStatus()
}

function persistJobs() {
  const storedJobs = [...jobs.values()].map(job => {
    const stored = { ...job }
    delete stored.message
    return stored
  })
  const body = JSON.stringify({ version: 1, queue: queue.filter(id => jobs.has(id)), jobs: storedJobs })
  const temp = `${storePath}.${process.pid}.tmp`
  writeFileSync(temp, body, { mode: 0o600 })
  renameSync(temp, storePath)
}

function restoreJobs() {
  let data
  try {
    data = JSON.parse(readFileSync(storePath, "utf8"))
    if (data?.version !== 1 || !Array.isArray(data.jobs) || !Array.isArray(data.queue)) throw new Error("任务存储格式无效")
  } catch (error) {
    if (error?.code === "ENOENT") return
    try {
      const backup = `${storePath}.corrupt-${Date.now()}`
      renameSync(storePath, backup)
      process.stderr.write(`Invalid job store moved to ${backup}: ${error.message}\n`)
    } catch (backupError) {
      process.stderr.write(`Unable to back up invalid job store: ${backupError.message}\n`)
    }
    return
  }
  for (const raw of data.jobs) {
    if (!raw || typeof raw.id !== "string" || typeof raw.requestId !== "string" || typeof raw.prompt !== "string" || typeof raw.workspace !== "string" || typeof raw.resultPath !== "string") continue
    const job = { ...raw }
    if (["submitting", "running"].includes(job.status)) {
      job.status = "unknown"
      job.error = "插件服务重启，Qoder 执行状态待确认；不会自动重试。若结果文件已落盘，刷新后会自动完成。"
    }
    job.message = buildMessage(job)
    jobs.set(job.id, job)
    requestIndex.set(job.requestId, job.id)
  }
  for (const id of data.queue) {
    if (jobs.get(id)?.status === "queued" && !queue.includes(id)) queue.push(id)
  }
  for (const job of jobs.values()) {
    if (job.status === "queued" && !queue.includes(job.id)) queue.push(job.id)
  }
}

async function createJob(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "请求体必须是 JSON 对象")
  const requestId = body.requestId === undefined ? randomUUID() : validateText(body.requestId, "requestId", 128, true)
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) throw httpError(400, "requestId 只能包含字母、数字、下划线和连字符")
  if (requestIndex.has(requestId)) return jobs.get(requestIndex.get(requestId))
  const prompt = validateText(body.prompt, "prompt", 60_000, true)
  const acceptance = validateText(body.acceptance, "acceptance", 20_000, false)
  const sessionMode = body.sessionMode === undefined ? "active" : body.sessionMode
  if (!["active", "new"].includes(sessionMode)) throw httpError(400, "sessionMode 必须是 active 或 new")
  const workspace = await resolveWorkspace(body.workspace)
  const id = randomUUID()
  const resultPath = path.join(workspace, ".qoder-codex-bridge", id, "result.json")
  await mkdir(path.dirname(resultPath), { recursive: true })
  const job = {
    id,
    requestId,
    prompt,
    acceptance,
    sessionMode,
    workspace,
    resultPath,
    status: "queued",
    createdAt: new Date().toISOString(),
  }
  job.message = buildMessage(job)
  jobs.set(id, job)
  requestIndex.set(requestId, id)
  queue.push(id)
  persistJobs()
  return job
}

async function pickJob() {
  await refreshJobs()
  const active = [...jobs.values()].filter(job => ["submitting", "running"].includes(job.status)).length
  if (active >= maxConcurrent || queue.length === 0) return null
  const job = jobs.get(queue.shift())
  job.status = "submitting"
  job.pickedAt = Date.now()
  persistJobs()
  return job
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status })
}

function sendJson(response, status, value) {
  if (response.headersSent) return
  const body = JSON.stringify(value)
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  })
  response.end(body)
}

function authorize(request) {
  if (request.headers.origin) throw httpError(403, "不接受浏览器跨源请求")
  const actual = request.headers.authorization || ""
  const expected = `Bearer ${token}`
  const left = Buffer.from(actual)
  const right = Buffer.from(expected)
  if (left.length !== right.length || !timingSafeEqual(left, right)) throw httpError(401, "连接密钥无效")
}

async function requestBody(request) {
  if (!String(request.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
    throw httpError(415, "Content-Type 必须是 application/json")
  }
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > 128 * 1024) throw httpError(413, "请求体超过 128 KiB")
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw httpError(400, "请求体不是有效 JSON")
  }
}

async function handleHttp(request, response) {
  try {
    authorize(request)
    const url = new URL(request.url, "http://127.0.0.1")
    if (request.method === "GET" && url.pathname === "/health") {
      await refreshJobs()
      return sendJson(response, 200, {
        status: "ok",
        version,
        queued: queue.length,
        active: [...jobs.values()].filter(job => ["submitting", "running"].includes(job.status)).length,
      })
    }
    if (request.method === "POST" && url.pathname === "/jobs") {
      const job = await createJob(await requestBody(request))
      return sendJson(response, 202, publicJob(job))
    }
    const streamMatch = url.pathname.match(/^\/jobs\/([a-f0-9-]{36})\/events$/)
    if (request.method === "GET" && streamMatch) {
      const job = jobs.get(streamMatch[1])
      if (!job) throw httpError(404, "任务不存在；桥接服务重启后不会恢复内存中的任务")
      await refreshJob(job)
      startStream(request, response, job)
      return
    }
    const match = url.pathname.match(/^\/jobs\/([a-f0-9-]{36})$/)
    if (request.method === "GET" && match) {
      const job = jobs.get(match[1])
      if (!job) throw httpError(404, "任务不存在；桥接服务重启后不会恢复内存中的任务")
      await refreshJob(job)
      return sendJson(response, 200, publicJob(job))
    }
    throw httpError(404, "接口不存在")
  } catch (error) {
    sendJson(response, error.status || 500, { error: error.status ? error.message : "桥接服务内部错误" })
  }
}

await mkdir(bridgeHome, { recursive: true })
restoreJobs()
await refreshJobs()
if (jobs.size > 0) persistJobs()
const httpServer = createServer((request, response) => { void handleHttp(request, response) })
await new Promise((resolve, reject) => {
  httpServer.once("error", reject)
  httpServer.listen(0, "127.0.0.1", resolve)
})
const listener = {
  protocol: 1,
  version,
  host: "127.0.0.1",
  port: httpServer.address().port,
  token,
  pid: process.pid,
  createdAt: new Date().toISOString(),
}
function publishListener() {
  const listenerTemp = `${listenerPath}.${process.pid}.tmp`
  writeFileSync(listenerTemp, `${JSON.stringify(listener, null, 2)}\n`, { mode: 0o600 })
  renameSync(listenerTemp, listenerPath)
}

function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function repairListener() {
  try {
    const current = JSON.parse(readFileSync(listenerPath, "utf8"))
    if (current.pid === process.pid) return
    if (Number.isInteger(current.pid) && processAlive(current.pid)) return
  } catch {}
  try {
    publishListener()
  } catch (error) {
    process.stderr.write(`Unable to repair listener.json: ${error.message}\n`)
  }
}

publishListener()
const listenerRepairTimer = setInterval(repairListener, 2000)
listenerRepairTimer.unref()
autoStartNotify().catch(error => process.stderr.write(`Unable to auto-start notifier: ${error.message}\n`))

const reply = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)

async function handleRpc(request) {
  if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    reply({ id: null, error: { code: -32600, message: "Invalid request" } })
    return
  }
  if (request.id === undefined) return
  if (typeof request.id !== "string" && typeof request.id !== "number") {
    reply({ id: null, error: { code: -32600, message: "Invalid request identifier" } })
    return
  }
  const { id, method, params = {} } = request
  const fail = (code, message) => reply({ id, error: { code, message } })
  if (!params || typeof params !== "object" || Array.isArray(params)) return fail(-32602, "Parameters must be an object")
  switch (method) {
    case "initialize": {
      const mimeTypes = params.capabilities?.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes
      offersApps = Array.isArray(mimeTypes) && mimeTypes.includes("text/html;profile=mcp-app")
      return reply({ id, result: {
        protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(params.protocolVersion) ? params.protocolVersion : "2025-11-25",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "codex-desktop-bridge", version },
      } })
    }
    case "ping": return reply({ id, result: {} })
    case "tools/list": return reply({ id, result: { tools: offersApps ? tools : [] } })
    case "resources/list": return reply({ id, result: { resources: offersApps ? [{ uri: resourceUri, name: "Codex 后台桥接", mimeType: "text/html;profile=mcp-app" }] : [] } })
    case "resources/read": {
      if (!offersApps || params.uri !== resourceUri) return fail(-32602, "Resource not found")
      return reply({ id, result: { contents: [{
        uri: resourceUri,
        mimeType: "text/html;profile=mcp-app",
        text: html,
        _meta: { "qoder/ui": { availableDisplayModes: ["fullscreen"], preferredDisplayMode: "fullscreen" } },
      }] } })
    }
    case "tools/call": {
      const args = params.arguments ?? {}
      if (!args || typeof args !== "object" || Array.isArray(args)) return fail(-32602, "Tool arguments must be an object")
      if (["open_bridge", "open_bridge_global", "open_bridge_thread"].includes(params.name) && Object.keys(args).length === 0) {
        await refreshJobs()
        return reply({ id, result: toolResult(snapshot(), "Codex 桥接已就绪。保持此页面存活，即可接收本机 Codex 的后台委派。") })
      }
      if (["bridge_codex_notify_status", "bridge_codex_notify_configure", "bridge_codex_notify_start", "bridge_codex_notify_stop"].includes(params.name)) {
        try {
          let value
          if (params.name === "bridge_codex_notify_status" && Object.keys(args).length === 0) value = await notifyStatus()
          else if (params.name === "bridge_codex_notify_configure") value = await configureNotify(args.thread, args.mode)
          else if (params.name === "bridge_codex_notify_start" && Object.keys(args).length === 0) value = await startNotify()
          else if (params.name === "bridge_codex_notify_stop" && Object.keys(args).length === 0) value = await stopNotify()
          else throw new Error("工具参数无效。")
          return reply({ id, result: toolResult(value, "Codex 完成回调状态已更新。") })
        } catch (error) {
          return reply({ id, result: { isError: true, content: [{ type: "text", text: error.message }] } })
        }
      }
      if (params.name === "bridge_submit") {
        try {
          const job = await createJob(args)
          return reply({ id, result: toolResult({ ...snapshot(), job: publicJob(job) }, "任务已加入桥接队列。") })
        } catch (error) {
          return reply({ id, result: { isError: true, content: [{ type: "text", text: error.message }] } })
        }
      }
      if (params.name === "bridge_poll" && Object.keys(args).length === 0) {
        const job = await pickJob()
        return reply({ id, result: toolResult(snapshot(job)) })
      }
      if (params.name === "bridge_mark_submitted" && typeof args.jobId === "string" && typeof args.sessionId === "string" && args.sessionId.length <= 128) {
        const job = jobs.get(args.jobId)
        if (!job || !["submitting", "running", "unknown"].includes(job.status) || !args.sessionId) {
          return reply({ id, result: { isError: true, content: [{ type: "text", text: "任务状态不允许登记该会话。" }] } })
        }
        job.sessionId = args.sessionId
        job.status = "running"
        job.submittedAt = job.submittedAt || new Date().toISOString()
        job.error = undefined
        persistJobs()
        publishJob(job)
        return reply({ id, result: toolResult(snapshot()) })
      }
      if (params.name === "bridge_mark_unconfirmed" && typeof args.jobId === "string" && typeof args.message === "string") {
        const job = jobs.get(args.jobId)
        if (!job || job.status !== "submitting") {
          return reply({ id, result: { isError: true, content: [{ type: "text", text: "只有正在提交的任务可以标记为未确认。" }] } })
        }
        job.status = "unknown"
        job.error = args.message.slice(0, 500)
        persistJobs()
        publishJob(job)
        return reply({ id, result: toolResult(snapshot()) })
      }
      return reply({ id, result: { isError: true, content: [{ type: "text", text: "工具名称或参数无效。" }] } })
    }
    default: return fail(-32601, "Method not supported")
  }
}

const maxLineBytes = 1024 * 1024
let buffer = Buffer.alloc(0)
process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk])
  let end
  while ((end = buffer.indexOf(10)) !== -1) {
    const line = buffer.subarray(0, end)
    buffer = buffer.subarray(end + 1)
    if (line.length > maxLineBytes) {
      process.stderr.write("MCP request exceeds 1 MiB\n")
      process.exit(1)
    }
    if (!line.toString("utf8").trim()) continue
    let parsed
    try {
      parsed = JSON.parse(line.toString("utf8"))
    } catch {
      reply({ id: null, error: { code: -32700, message: "Invalid JSON" } })
      continue
    }
    void handleRpc(parsed).catch(() => reply({ id: parsed.id ?? null, error: { code: -32603, message: "Internal error" } }))
  }
  if (buffer.length > maxLineBytes) {
    process.stderr.write("MCP request exceeds 1 MiB\n")
    process.exit(1)
  }
})
