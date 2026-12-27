import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = await mkdtemp(path.join(os.tmpdir(), "codex-desktop-bridge-test-"))
const workspace = path.join(root, "workspace")
const bridgeHome = path.join(root, "bridge-home")
const codexHome = path.join(root, "codex-home")
const fakeCodex = path.join(root, "fake-codex.exe")
const notifyHelper = fileURLToPath(new URL("../delegate-to-qoder/scripts/qoder_notify.py", import.meta.url))
await mkdir(workspace)
await mkdir(codexHome, { recursive: true })
await writeFile(fakeCodex, "")
await writeFile(path.join(codexHome, "session_index.jsonl"), [
  JSON.stringify({ id: "session-a", thread_name: "Alpha session", updated_at: "2026-12-27T01:00:00Z" }),
  JSON.stringify({ id: "session-b", thread_name: "Beta session", updated_at: "2026-12-27T02:00:00Z" }),
].join("\n") + "\n")
const createCodexMetadata = spawnSync("python", ["-I", "-c", `
import sqlite3
con = sqlite3.connect(${JSON.stringify(path.join(codexHome, "state_5.sqlite"))})
con.execute("create table threads (id text primary key, name text, cwd text, updated_at_ms integer, recency_at_ms integer, archived integer)")
con.executemany("insert into threads values (?, ?, ?, ?, ?, 0)", [
  ("session-a", "Alpha session", "D:\\\\work\\\\Alpha", 100, 100),
  ("session-b", "Beta session", "D:\\\\work\\\\Beta", 200, 200),
])
con.commit()
`], { encoding: "utf8" })
assert.equal(createCodexMetadata.status, 0, createCodexMetadata.stderr)
const pending = new Map()
const errors = []
let sequence = 0
let stdout = ""
let child
let exited

function startServer() {
  stdout = ""
  child = spawn(process.execPath, [fileURLToPath(new URL("./server.mjs", import.meta.url))], {
    env: {
      ...process.env,
      QODER_CODEX_BRIDGE_HOME: bridgeHome,
      CODEX_HOME: codexHome,
      CODEX_CLI_PATH: fakeCodex,
      QODER_CODEX_NOTIFY_HELPER: notifyHelper,
    },
    stdio: ["pipe", "pipe", "pipe"],
  })
  exited = new Promise(resolve => child.once("exit", resolve))
  child.stderr.on("data", chunk => errors.push(chunk.toString("utf8")))
  child.stdout.on("data", chunk => {
    stdout += chunk.toString("utf8")
    while (stdout.includes("\n")) {
      const end = stdout.indexOf("\n")
      const line = stdout.slice(0, end)
      stdout = stdout.slice(end + 1)
      if (!line.trim()) continue
      const message = JSON.parse(line)
      const request = pending.get(message.id)
      if (!request) continue
      pending.delete(message.id)
      clearTimeout(request.clock)
      if (message.error) request.reject(new Error(message.error.message))
      else request.resolve(message.result)
    }
  })
}

startServer()

function rpc(method, params) {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const clock = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`RPC timeout: ${method}`))
    }, 10000)
    pending.set(id, { resolve, reject, clock })
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
  })
}

async function waitFor(check, description) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out: ${description}`)
}

async function http(connection, method, route, body, authorized = true) {
  const headers = {}
  if (authorized) headers.Authorization = `Bearer ${connection.token}`
  if (body !== undefined) headers["Content-Type"] = "application/json"
  const response = await fetch(`http://127.0.0.1:${connection.port}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

const watchdog = setTimeout(() => {
  console.error("Test watchdog expired")
  child.kill()
  process.exit(1)
}, 40000)

try {
  let connection = await waitFor(async () => JSON.parse(await readFile(path.join(bridgeHome, "listener.json"), "utf8")), "listener discovery")
  assert.equal(connection.protocol, 1)
  assert.equal((await http(connection, "GET", "/health", undefined, false)).status, 401)
  await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  })
  const listed = await rpc("tools/list", {})
  const entrypoint = listed.tools.find(tool => tool.name === "open_bridge_thread")
  assert.equal(entrypoint?._meta?.["qoder/ui"]?.entrypoints?.[0]?.type, "thread")
  assert.ok(listed.tools.some(tool => tool.name === "open_bridge" && !tool._meta.ui.visibility))
  const globalEntrypoint = listed.tools.find(tool => tool.name === "open_bridge_global")
  assert.equal(globalEntrypoint?._meta?.["qoder/ui"]?.entrypoints?.[0]?.type, "global")
  const panelSubmit = listed.tools.find(tool => tool.name === "bridge_submit")
  assert.deepEqual(panelSubmit?._meta?.ui?.visibility, ["app"])
  assert.ok(listed.tools.some(tool => tool.name === "bridge_codex_notify_status"))
  const resource = await rpc("resources/read", { uri: "ui://codex-desktop-bridge/main.html" })
  assert.match(resource.contents[0].text, /Codex 后台桥接/)
  assert.match(resource.contents[0].text, /id="task-form"/)
  assert.match(resource.contents[0].text, /新建委派任务/)
  assert.match(resource.contents[0].text, /id="notify-form"/)
  assert.match(resource.contents[0].text, /Codex 完成回调/)
  const appSource = await readFile(new URL("./app.js", import.meta.url), "utf8")
  assert.match(appSource, /target: "active"/)
  assert.match(appSource, /job\.sessionMode === "new"/)
  assert.match(appSource, /name: "bridge_submit"/)
  assert.match(appSource, /bridge_codex_notify_status/)
  const submission = {
    requestId: "test-request-0001",
    workspace,
    prompt: "Execute the integration fixture.",
    acceptance: "Return a structured result.",
  }
  let created
  if (process.env.QODER_DELEGATE_CLIENT) {
    const client = spawnSync("python", [
      "-I",
      process.env.QODER_DELEGATE_CLIENT,
      "--connection",
      path.join(bridgeHome, "listener.json"),
      "submit",
      "--workspace",
      workspace,
      "--prompt",
      submission.prompt,
      "--acceptance",
      submission.acceptance,
      "--request-id",
      submission.requestId,
      "--no-wait",
    ], { encoding: "utf8" })
    assert.equal(client.status, 0, client.stderr)
    created = { status: 202, body: JSON.parse(client.stdout) }
  } else {
    created = await http(connection, "POST", "/jobs", submission)
  }
  assert.equal(created.status, 202)
  assert.equal(created.body.status, "queued")
  assert.equal(created.body.sessionMode, "active")
  const duplicate = await http(connection, "POST", "/jobs", submission)
  assert.equal(duplicate.body.id, created.body.id)
  const explicitNew = await http(connection, "POST", "/jobs", { ...submission, requestId: "test-request-new1", sessionMode: "new" })
  assert.equal(explicitNew.body.sessionMode, "new")
  const invalidMode = await http(connection, "POST", "/jobs", { ...submission, requestId: "test-request-bad1", sessionMode: "invalid" })
  assert.equal(invalidMode.status, 400)
  const picked = await rpc("tools/call", { name: "bridge_poll", arguments: {} })
  const job = picked.structuredContent.job
  assert.equal(job.id, created.body.id)
  assert.match(job.message, /result\.json/)
  await rpc("tools/call", { name: "bridge_mark_submitted", arguments: { jobId: job.id, sessionId: "test-session" } })
  await writeFile(created.body.resultPath, JSON.stringify({
    status: "completed",
    summary: "Fixture completed.",
    changedFiles: ["example.txt"],
    tests: [{ command: "fixture-test", status: "passed", summary: "ok" }],
    remainingIssues: [],
  }))
  const completed = await waitFor(async () => {
    const response = await http(connection, "GET", `/jobs/${job.id}`)
    return response.body.status === "completed" ? response.body : null
  }, "structured result")
  assert.equal(completed.result.summary, "Fixture completed.")
  assert.equal(completed.sessionId, "test-session")
  const pickedWithoutReceipt = await rpc("tools/call", { name: "bridge_poll", arguments: {} })
  const noReceiptJob = pickedWithoutReceipt.structuredContent.job
  assert.equal(noReceiptJob.id, explicitNew.body.id)
  assert.equal(noReceiptJob.status, "submitting")
  await writeFile(explicitNew.body.resultPath, JSON.stringify({
    status: "completed",
    summary: "Completed without a submission receipt.",
    changedFiles: [],
    tests: [],
    remainingIssues: [],
  }))
  const noReceiptCompleted = await waitFor(async () => {
    const response = await http(connection, "GET", `/jobs/${noReceiptJob.id}`)
    return response.body.status === "completed" ? response.body : null
  }, "result without submission receipt")
  assert.equal(noReceiptCompleted.result.summary, "Completed without a submission receipt.")
  const streamed = await http(connection, "POST", "/jobs", { ...submission, requestId: "test-request-stream1" })
  assert.equal(streamed.status, 202)
  const pickedForStream = await rpc("tools/call", { name: "bridge_poll", arguments: {} })
  assert.equal(pickedForStream.structuredContent.job.id, streamed.body.id)
  const streamResponse = await fetch(`http://127.0.0.1:${connection.port}/jobs/${streamed.body.id}/events`, {
    headers: { Authorization: `Bearer ${connection.token}`, Accept: "text/event-stream" },
  })
  assert.equal(streamResponse.status, 200)
  assert.match(streamResponse.headers.get("content-type"), /text\/event-stream/)
  const reader = streamResponse.body.getReader()
  const decoder = new TextDecoder()
  let sseBuffer = ""
  async function nextStreamJob() {
    const deadline = Date.now() + 7000
    while (Date.now() < deadline) {
      let end
      while ((end = sseBuffer.indexOf("\n\n")) !== -1) {
        const block = sseBuffer.slice(0, end)
        sseBuffer = sseBuffer.slice(end + 2)
        if (!block.split("\n").includes("event: job")) continue
        const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
        if (data) return JSON.parse(data)
      }
      const chunk = await reader.read()
      if (chunk.done) throw new Error("SSE stream ended before a terminal event")
      sseBuffer += decoder.decode(chunk.value, { stream: true })
    }
    throw new Error("Timed out waiting for SSE job event")
  }
  const initialStreamJob = await nextStreamJob()
  assert.equal(initialStreamJob.status, "submitting")
  await writeFile(streamed.body.resultPath, JSON.stringify({
    status: "completed",
    summary: "Pushed stream fixture.",
    changedFiles: [],
    tests: [],
    remainingIssues: [],
  }))
  const pushedStreamJob = await nextStreamJob()
  assert.equal(pushedStreamJob.status, "completed")
  assert.equal(pushedStreamJob.result.summary, "Pushed stream fixture.")
  await reader.cancel()
  const panelArguments = {
    workspace,
    prompt: "Panel control fixture.",
    acceptance: "Return a panel result.",
    sessionMode: "active",
    requestId: "test-request-panel1",
  }
  const panelCreated = await rpc("tools/call", { name: "bridge_submit", arguments: panelArguments })
  assert.equal(panelCreated.structuredContent.job.status, "queued")
  assert.equal(panelCreated.structuredContent.job.promptPreview, "Panel control fixture.")
  const panelDuplicate = await rpc("tools/call", { name: "bridge_submit", arguments: panelArguments })
  assert.equal(panelDuplicate.structuredContent.job.id, panelCreated.structuredContent.job.id)
  const pickedPanel = await rpc("tools/call", { name: "bridge_poll", arguments: {} })
  assert.equal(pickedPanel.structuredContent.job.id, panelCreated.structuredContent.job.id)
  await writeFile(panelCreated.structuredContent.job.resultPath, JSON.stringify({
    status: "completed",
    summary: "Panel control completed.",
    changedFiles: [],
    tests: [],
    remainingIssues: [],
  }))
  const panelCompleted = await waitFor(async () => {
    const response = await http(connection, "GET", `/jobs/${panelCreated.structuredContent.job.id}`)
    return response.body.status === "completed" ? response.body : null
  }, "panel submitted result")
  assert.equal(panelCompleted.result.summary, "Panel control completed.")
  const restartRunning = await http(connection, "POST", "/jobs", { ...submission, requestId: "test-request-restart-running" })
  const restartQueued = await http(connection, "POST", "/jobs", { ...submission, requestId: "test-request-restart-queued" })
  const pickedRestart = await rpc("tools/call", { name: "bridge_poll", arguments: {} })
  assert.equal(pickedRestart.structuredContent.job.id, restartRunning.body.id)
  await rpc("tools/call", { name: "bridge_mark_submitted", arguments: { jobId: restartRunning.body.id, sessionId: "restart-session" } })
  const oldPid = connection.pid
  const staleListener = connection
  child.kill()
  await exited
  startServer()
  connection = await waitFor(async () => {
    const next = JSON.parse(await readFile(path.join(bridgeHome, "listener.json"), "utf8"))
    return next.pid === oldPid ? null : next
  }, "listener after restart")
  await writeFile(path.join(bridgeHome, "listener.json"), JSON.stringify(staleListener))
  connection = await waitFor(async () => {
    const next = JSON.parse(await readFile(path.join(bridgeHome, "listener.json"), "utf8"))
    return next.pid === oldPid ? null : next
  }, "listener self-repair")
  await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
  })
  const restored = await rpc("tools/call", { name: "open_bridge", arguments: {} })
  const restoredJobs = restored.structuredContent.jobs
  const restoredRunning = restoredJobs.find(item => item.id === restartRunning.body.id)
  const restoredQueued = restoredJobs.find(item => item.id === restartQueued.body.id)
  const restoredCompleted = restoredJobs.find(item => item.id === created.body.id)
  assert.equal(restoredRunning.status, "unknown")
  assert.equal(restoredRunning.sessionId, "restart-session")
  assert.match(restoredRunning.error, /重启/)
  assert.equal(restoredQueued.status, "queued")
  assert.equal(restoredCompleted.status, "completed")
  assert.equal(restoredCompleted.result.summary, "Fixture completed.")
  const duplicateAfterRestart = await http(connection, "POST", "/jobs", { ...submission, requestId: "test-request-restart-queued" })
  assert.equal(duplicateAfterRestart.body.id, restartQueued.body.id)
  await writeFile(restartRunning.body.resultPath, JSON.stringify({
    status: "completed",
    summary: "Recovered after restart.",
    changedFiles: [],
    tests: [],
    remainingIssues: [],
  }))
  const recoveredRunning = await waitFor(async () => {
    const response = await http(connection, "GET", `/jobs/${restartRunning.body.id}`)
    return response.body.status === "completed" ? response.body : null
  }, "result recovery after restart")
  assert.equal(recoveredRunning.result.summary, "Recovered after restart.")
  if (process.env.QODER_DELEGATE_CLIENT) {
    const client = spawnSync("python", [
      "-I",
      process.env.QODER_DELEGATE_CLIENT,
      "--connection",
      path.join(bridgeHome, "listener.json"),
      "wait",
      job.id,
      "--timeout",
      "1",
    ], { encoding: "utf8" })
    assert.equal(client.status, 0, client.stderr)
    assert.equal(JSON.parse(client.stdout).result.summary, "Fixture completed.")
    const streamClient = spawnSync("python", [
      "-I",
      process.env.QODER_DELEGATE_CLIENT,
      "--connection",
      path.join(bridgeHome, "listener.json"),
      "wait",
      streamed.body.id,
      "--mode",
      "stream",
      "--timeout",
      "1",
    ], { encoding: "utf8" })
    assert.equal(streamClient.status, 0, streamClient.stderr)
    assert.equal(JSON.parse(streamClient.stdout).result.summary, "Pushed stream fixture.")
  }
  const initialNotify = await rpc("tools/call", { name: "bridge_codex_notify_status", arguments: {} })
  assert.equal(initialNotify.structuredContent.configured, false)
  assert.equal(initialNotify.structuredContent.sessions[0].id, "session-b")
  assert.equal(initialNotify.structuredContent.sessions[0].project, "Beta")
  assert.equal(initialNotify.structuredContent.sessions[0].name, "Beta session")
  const configuredNotify = await rpc("tools/call", {
    name: "bridge_codex_notify_configure",
    arguments: { thread: "session-b", mode: "queue" },
  })
  assert.equal(configuredNotify.structuredContent.configured, true)
  assert.equal(configuredNotify.structuredContent.mode, "queue")
  const startedNotify = await rpc("tools/call", { name: "bridge_codex_notify_start", arguments: {} })
  assert.equal(startedNotify.structuredContent.running, true)
  assert.ok(startedNotify.structuredContent.pid)
  const stoppedNotify = await rpc("tools/call", { name: "bridge_codex_notify_stop", arguments: {} })
  assert.equal(stoppedNotify.structuredContent.running, false)
  console.log("PASS: discovery, authentication, idempotent submission, MCP pickup, session receipt, result collection, SSE push, panel control, restart persistence, and Codex callback control")
} catch (error) {
  console.error(error.message)
  if (errors.length) console.error(errors.join("").slice(-2000))
  process.exitCode = 1
} finally {
  clearTimeout(watchdog)
  try {
    const pid = Number(await readFile(path.join(codexHome, "qoder-notify.pid"), "utf8"))
    if (pid) process.kill(pid)
  } catch {}
  child.kill()
  await exited
  await rm(root, { recursive: true, force: true })
}
