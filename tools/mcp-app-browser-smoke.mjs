// Usage: node tools/mcp-app-browser-smoke.mjs
// Open the printed loopback URL in Chromium. The widget and all its tool
// responses come from a real Aurorix stdio server and an isolated fixture.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { backendFor, runtimePaths } from '../plugins/codex-aurorix-agentbook/lib/runtime.mjs'

const uri = 'ui://aurorix/memory-panel/v1.html'
const mimeType = 'text/html;profile=mcp-app'
const readOnlyTools = new Set(['aurorix_panel_search', 'aurorix_panel_read'])
const onAndroid = process.platform === 'android'
const node = onAndroid ? join(homedir(), 'runtime/bin/node') : process.execPath
const temporary = await mkdtemp(join(onAndroid ? homedir() : tmpdir(), '.aurorix-card-'))
const paths = runtimePaths({ CODEX_HOME: temporary })
const env = { ...process.env, CODEX_HOME: paths.codexHome, AURORIX_DATA_DIR: paths.dataDir }
delete env.ABOOK_BIN
delete env.ABOOK_ROOT

const bridge = String.raw`
(() => {
  const frame = document.querySelector("iframe")
  const send = (message) => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*")
  const notify = (method, params) => send({ method, params })
  addEventListener("message", async (event) => {
    if (event.source !== frame.contentWindow || event.origin !== "null") return
    const msg = event.data
    if (!msg || msg.jsonrpc !== "2.0") return
    if (msg.method === "ui/initialize" && typeof msg.id === "string") {
      send({ id: msg.id, result: {
        protocolVersion: "2026-01-26",
        hostInfo: { name: "Aurorix browser fixture", version: "1" },
        hostCapabilities: { serverTools: {} },
        hostContext: { locale: "zh-CN", theme: "light", displayMode: "inline" },
      } })
    } else if (msg.method === "ui/notifications/initialized") {
      const initial = await fetch("/initial").then(response => response.json())
      notify("ui/notifications/tool-input", { arguments: {} })
      notify("ui/notifications/tool-result", initial)
    } else if (msg.method === "ui/notifications/size-changed" && Number.isFinite(msg.params?.height)) {
      frame.height = String(Math.max(100, Math.min(msg.params.height + 2, 1200)))
    } else if (msg.method === "tools/call" && typeof msg.id === "string") {
      try {
        const response = await fetch("/tools", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(msg.params),
        })
        if (!response.ok) throw new Error("Tool request failed")
        send({ id: msg.id, result: await response.json() })
      } catch {
        send({ id: msg.id, error: { code: -32602, message: "Tool request failed" } })
      }
    }
  })
})()
`

const hostPage = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>Aurorix Memory</title><style>body{margin:0;padding:12px;background:#f8fafc}' +
  'iframe{display:block;border:0;width:min(100%,680px);margin:auto}</style>' +
  '<iframe title="Aurorix" sandbox="allow-scripts" src="/widget" height="410"></iframe>' +
  '<script src="/bridge.js"></script>'

let child
let exited
let server
let end
let requestId = 0
const pending = new Map()
const stats = { searches: 0, reads: 0 }
const stop = new Promise(resolve => { end = resolve })
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, end)

function send(message) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
}

async function request(method, params) {
  const id = ++requestId
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('MCP request timed out: ' + method))
    }, 10_000)
    pending.set(id, result => {
      clearTimeout(timer)
      if (result.error) reject(new Error(result.error.message))
      else resolve(result.result)
    })
    send({ id, method, params })
  })
}

async function body(request) {
  let length = 0
  const chunks = []
  for await (const chunk of request) {
    length += chunk.length
    if (length > 8192) throw new Error('Request is too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks))
}

function reply(response, bytes, type = 'application/json', status = 200, headers = {}) {
  response.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  })
  response.end(bytes)
}

try {
  const backend = backendFor(paths)
  const sample = await backend.write({
    plane: 'explicit',
    title: '合成记忆：晨间清单',
    body: '第一行：雪山 😀\n' + '晨间检查。'.repeat(1650) + '\n末行：测试完毕 🌱',
    readWhen: '只用于浏览器验证',
  })
  assert.equal(sample.ok, true, sample.reason)
  for (let index = 1; index <= 13; index++) {
    const result = await backend.write({
      plane: 'explicit', title: '合成记忆：晨间记录 ' + index, body: '分页合成数据 ' + index,
    })
    assert.equal(result.ok, true, result.reason)
  }

  child = spawn(node, [fileURLToPath(new URL('../plugins/codex-aurorix-agentbook/lib/mcp.mjs', import.meta.url))], {
    cwd: temporary, env, stdio: ['pipe', 'pipe', 'inherit'],
  })
  exited = Promise.race([once(child, 'error').catch(() => {}), once(child, 'close').catch(() => {})])
  child.stdin.on('error', () => {})
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    const message = JSON.parse(line)
    const waiter = pending.get(message.id)
    if (waiter) {
      pending.delete(message.id)
      waiter(message)
    }
  })
  const init = await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'aurorix-browser-smoke', version: '1' },
  })
  assert.ok(init.capabilities.resources)
  send({ method: 'notifications/initialized' })
  const tools = (await request('tools/list')).tools
  const render = tools.find(tool => tool.name === 'aurorix_memory_panel')
  assert.equal(render?._meta?.ui?.resourceUri, uri)
  assert.equal(render._meta['openai/ui'].preferredModelDisplayMode, 'inline')
  const resource = (await request('resources/read', { uri })).contents[0]
  assert.equal(resource.mimeType, mimeType)
  assert.equal(resource.uri, uri)
  const initial = await request('tools/call', { name: render.name, arguments: {} })
  assert.equal(initial.isError ?? false, false)

  let origin
  server = createServer(async (req, res) => {
    if (req.headers.host !== new URL(origin).host) {
      return reply(res, '', 'text/plain', 403)
    }
    const path = req.url
    if (req.method === 'GET' && path === '/') {
      return reply(res, hostPage, 'text/html; charset=utf-8', 200, {
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-src 'self'; connect-src 'self'",
      })
    }
    if (req.method === 'GET' && path === '/bridge.js') return reply(res, bridge, 'text/javascript; charset=utf-8')
    if (req.method === 'GET' && path === '/widget') {
      return reply(res, resource.text, 'text/html; charset=utf-8', 200, {
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:",
      })
    }
    if (req.method === 'GET' && path === '/initial') return reply(res, JSON.stringify(initial))
    if (req.method === 'GET' && path === '/stats') return reply(res, JSON.stringify(stats))
    if (req.method === 'POST' && path === '/tools' && req.headers.origin === origin) {
      try {
        const args = await body(req)
        if (!readOnlyTools.has(args?.name)) return reply(res, '{}', 'application/json', 403)
        const result = await request('tools/call', { name: args.name, arguments: args.arguments })
        stats[args.name === 'aurorix_panel_search' ? 'searches' : 'reads']++
        return reply(res, JSON.stringify(result))
      } catch {
        return reply(res, '{}', 'application/json', 400)
      }
    }
    reply(res, '', 'text/plain', 404)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  origin = 'http://127.0.0.1:' + server.address().port
  console.log(origin)
  await stop
} finally {
  if (server?.listening) {
    const closed = new Promise(resolve => server.close(resolve))
    server.closeAllConnections()
    await closed
  }
  if (child) {
    child.stdin.end()
    const kill = setTimeout(() => child.kill(), 1500)
    await exited
    clearTimeout(kill)
  }
  await rm(temporary, { recursive: true, force: true })
}
