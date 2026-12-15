// Run against an isolated Codex profile and a loopback mock Responses provider.
// Usage: node tools/codex-snapshot-smoke.mjs [absolute native codex executable]
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { backendFor, runtimePaths } from '../plugins/codex-aurorix-agentbook/lib/runtime.mjs'
import { startApplicationPanel } from '../plugins/codex-aurorix-agentbook/lib/lifecycle.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const android = process.platform === 'android'
const node = android ? join(homedir(), 'runtime/bin/node') : process.execPath
const codex = process.argv[2] ?? (android ? join(homedir(), 'runtime/bin/codex') : 'codex')
const isolated = await mkdtemp(join(android ? homedir() : tmpdir(), '.aurorix-provider-'))
const paths = runtimePaths({ CODEX_HOME: join(isolated, 'codex-home') })
const env = {
  ...process.env, CODEX_HOME: paths.codexHome, AURORIX_DATA_DIR: paths.dataDir, AURORIX_CODEX_BIN: codex,
}
for (const key of ['OPENAI_API_KEY', 'ABOOK_BIN', 'ABOOK_ROOT', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID']) delete env[key]

const requests = []
let requestPanelOnNextResponse = false
let panelToolAdvertised
const provider = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/responses') {
    response.writeHead(404).end()
    return
  }
  try {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    requests.push(body)
    const id = 'synthetic-' + requests.length
    let item = { type: 'message', role: 'assistant', id, content: [{ type: 'output_text', text: 'Synthetic local response' }] }
    if (requestPanelOnNextResponse) {
      requestPanelOnNextResponse = false
      const surface = body.tools.flatMap(tool => tool.type === 'namespace'
        ? tool.tools.map(nested => ({ ...nested, namespace: tool.name }))
        : [tool])
      const panelTool = surface.find(tool => tool.name?.endsWith('aurorix_memory_panel'))
      panelToolAdvertised = {
        found: Boolean(panelTool),
        privateTools: surface.filter(tool => /aurorix_panel_(?:read|search)$/.test(tool.name ?? '')).map(tool => tool.name),
      }
      if (panelTool) item = {
        type: 'function_call', call_id: 'panel-smoke', name: panelTool.name,
        ...(panelTool.namespace ? { namespace: panelTool.namespace } : {}),
        arguments: JSON.stringify({ query: 'Synthetic survivor', plane: 'explicit' }),
      }
    }
    const events = [
      { type: 'response.created', response: { id } },
      { type: 'response.output_item.done', item },
      { type: 'response.completed', response: { id, usage: {
        input_tokens: 100, output_tokens: 10, total_tokens: 110,
        input_tokens_details: null, output_tokens_details: null,
      } } },
    ]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
  } catch {
    response.writeHead(400).end()
  }
})
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')
let child
let panel

function invoke(executable, args) {
  const run = spawnSync(executable, args, { env, cwd: isolated, encoding: 'utf8', timeout: 40000 })
  if (run.error) throw run.error
  assert.equal(run.status, 0, run.stderr)
  return run.stdout
}

function frames(request) {
  return request.input.flatMap(item => item.content ?? []).flatMap(part => {
    const text = part.text
    const match = typeof text === 'string' && /\[aurorix-memory (full|delta) ([0-9a-f]{24})\]\n([^\n]*)/.exec(text)
    if (!match) return []
    return [{ kind: match[1], revision: match[2], bytes: Buffer.byteLength(text), data: JSON.parse(match[3]) }]
  })
}

try {
  await mkdir(paths.codexHome)
  const port = provider.address().port
  await writeFile(join(paths.codexHome, 'config.toml'), [
    'model = "synthetic-fixture"',
    'model_provider = "aurorix_test"',
    'model_context_window = 240000',
    'model_auto_compact_token_limit = 180000',
    'web_search = "disabled"',
    '[features]',
    'remote_plugin = false',
    'recommended_plugins = false',
    'memories = false',
    'enable_mcp_apps = true',
    '[model_providers.aurorix_test]',
    'name = "Aurorix mock loopback"',
    `base_url = "http://127.0.0.1:${port}/v1"`,
    'wire_api = "responses"',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    '',
  ].join('\n'))
  invoke(node, [join(root, 'plugins/codex-aurorix-agentbook/scripts/agentbook.mjs'), 'install', '--no-host-patch'])
  const backend = backendFor(paths)
  const payload = '雪😀'.repeat(3200) + 'SYNTHETIC-DEFAULT-END'
  const inserted = await backend.write({ plane: 'soul', title: 'Synthetic long record', body: payload })
  assert.equal(inserted.ok, true, inserted.reason)
  const retained = await backend.write({ plane: 'explicit', title: 'Synthetic survivor', body: 'SYNTHETIC-SURVIVOR' })
  assert.equal(retained.ok, true, retained.reason)

  child = spawn(codex, ['app-server', '--stdio'], { env, cwd: isolated, stdio: ['pipe', 'pipe', 'inherit'] })
  const pending = new Map()
  const notificationQueue = []
  const toolCalls = []
  let waiter = null
  let serial = 0
  const reader = createInterface({ input: child.stdout })
  reader.on('line', line => {
    const item = JSON.parse(line)
    if (pending.has(item.id)) {
      pending.get(item.id)(item)
      pending.delete(item.id)
    } else if (item.method === 'turn/completed') {
      if (waiter) {
        const resolve = waiter
        waiter = null
        resolve(item.params.turn)
      } else notificationQueue.push(item.params.turn)
    } else if (item.method === 'item/completed' && item.params.item?.type === 'mcpToolCall') {
      toolCalls.push(item.params.item)
    }
  })
  function send(body) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
  }
  const deadline = setTimeout(() => child.kill(), 45000)
  deadline.unref()
  child.once('exit', (code, signal) => {
    const error = { error: { message: `Codex shut down (${code ?? signal})` } }
    for (const resolve of pending.values()) resolve(error)
    if (waiter) waiter({ status: 'failed', error: error.error })
  })
  async function request(method, params) {
    const id = ++serial
    const reply = new Promise(resolve => pending.set(id, resolve))
    send({ id, method, params })
    const result = await reply
    assert.equal(result.error, undefined, `${method}: ${JSON.stringify(result.error)}`)
    return result.result
  }
  async function turnDone() {
    const turn = notificationQueue.shift() ?? await new Promise(resolve => { waiter = resolve })
    assert.equal(turn.status, 'completed', JSON.stringify(turn.error))
  }
  await request('initialize', { clientInfo: { name: 'aurorix-snapshot-smoke', version: '1' }, capabilities: { experimentalApi: true } })
  send({ method: 'initialized', params: {} })
  const listing = await request('hooks/list', { cwds: [isolated] })
  const hooks = listing.data.flatMap(entry => entry.hooks)
    .filter(hook => hook.key.startsWith('codex-aurorix-agentbook@aurorix-local:'))
  assert.deepEqual(hooks.map(hook => hook.eventName).sort(), ['sessionStart', 'userPromptSubmit'])
  assert.ok(hooks.every(hook => hook.trustStatus === 'untrusted' && hook.currentHash))
  await request('config/batchWrite', {
    edits: [{ keyPath: 'hooks.state', mergeStrategy: 'upsert',
      value: Object.fromEntries(hooks.map(hook => [hook.key, { trusted_hash: hook.currentHash }])),
    }],
    reloadUserConfig: true,
  })
  const { thread } = await request('thread/start', { model: 'synthetic-fixture', cwd: isolated })
  async function turn(text, threadId = thread.id) {
    await request('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] })
    await turnDone()
    return frames(requests.at(-1))
  }
  const initial = await turn('START')
  assert.equal(initial.length, 1)
  const [full] = initial
  assert.equal(full.kind, 'full')
  assert.ok(full.bytes > 8000 && full.bytes <= 24000, `initial bytes: ${full.bytes}`)
  assert.equal(full.data.put.soul[0][2], payload)
  const key = full.data.put.soul[0][0]
  const unchanged = await turn('UNCHANGED')
  assert.deepEqual(unchanged.map(frame => frame.revision), [full.revision])

  const changed = await backend.update({
    id: inserted.record.id, revision: Number(inserted.record.revision), body: 'SYNTHETIC-UPDATED',
  })
  assert.equal(changed.ok, true, changed.reason)
  const updated = (await turn('UPDATE')).at(-1)
  assert.equal(updated.kind, 'delta')
  assert.equal(updated.data.base, full.revision)
  assert.equal(updated.data.put.soul[0][2], 'SYNTHETIC-UPDATED')

  const deleted = await backend.deleteMemory({
    id: inserted.record.id, revision: Number(changed.record.revision), plane: 'soul',
  })
  assert.equal(deleted.ok, true, deleted.reason)
  const removed = (await turn('DELETE')).at(-1)
  assert.equal(removed.kind, 'delta')
  assert.equal(removed.data.from, updated.revision)
  assert.deepEqual(removed.data.drop.soul, [key])

  await request('thread/compact/start', { threadId: thread.id })
  await turnDone()
  const compacted = await turn('AFTER COMPACTION')
  assert.deepEqual(compacted.map(frame => frame.kind), ['full'])
  assert.equal(compacted[0].revision, removed.revision)
  assert.equal(compacted[0].data.put.explicit[0][2], 'SYNTHETIC-SURVIVOR')
  assert.equal(compacted[0].data.put.soul, undefined)
  panel = await startApplicationPanel({ paths, port: 0 })
  const ticket = new URLSearchParams(new URL(panel.issueOpenUrl()).hash.slice(1)).get('open')
  const session = await fetch(panel.origin + '/aurorix/api/session', {
    method: 'POST', headers: { origin: panel.origin, 'x-aurorix-ticket': ticket },
  })
  assert.equal(session.status, 200)
  const { token } = await session.json()
  const address = panel.origin + '/aurorix/api/snapshot-budget'
  const headers = { authorization: `Bearer ${token}` }
  async function budget(maxContextBytes) {
    const options = maxContextBytes === undefined ? { headers } : {
      headers: { ...headers, origin: panel.origin, 'content-type': 'application/json' },
      method: 'POST', body: JSON.stringify({ maxContextBytes }),
    }
    const response = await fetch(address, options)
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result))
    assert.equal(result.supported, true)
    return result
  }
  const initialBudget = await budget()
  assert.equal(initialBudget.maxContextBytes, 24000)
  assert.equal(initialBudget.customized, false)
  const customBudget = await budget(96000)
  assert.equal(customBudget.maxContextBytes, 96000)
  assert.equal(customBudget.customized, true)
  const expandedPayload = '雪😀'.repeat(13200) + 'SYNTHETIC-EXPANDED-END'
  const extra = await backend.write({ plane: 'soul', title: 'Synthetic expanded record', body: expandedPayload })
  assert.equal(extra.ok, true, extra.reason)
  const expandedThread = await request('thread/start', { model: 'synthetic-fixture', cwd: isolated })
  const expandedFrames = await turn('EXPLICIT 96000-BYTE BUDGET', expandedThread.thread.id)
  assert.deepEqual(expandedFrames.map(frame => frame.kind), ['full'])
  const [expanded] = expandedFrames
  assert.ok(expanded.bytes > 90000 && expanded.bytes <= 96000, `expanded bytes: ${expanded.bytes}`)
  assert.equal(expanded.data.put.soul[0][2], expandedPayload)

  const reduced = await budget(null)
  assert.equal(reduced.maxContextBytes, 24000)
  assert.equal(reduced.customized, false)
  const update = (await turn('RESTORED DEFAULT ON NEXT TURN', expandedThread.thread.id)).at(-1)
  assert.equal(update.kind, 'delta')
  assert.equal(update.data.from, expanded.revision)
  assert.deepEqual(update.data.drop.soul, [expanded.data.put.soul[0][0]])
  assert.ok(update.bytes <= 24000)

  const restoredThread = await request('thread/start', { model: 'synthetic-fixture', cwd: isolated })
  const restoredFrames = await turn('RESTORED DEFAULT ON NEW THREAD', restoredThread.thread.id)
  assert.deepEqual(restoredFrames.map(frame => frame.kind), ['full'])
  const [restored] = restoredFrames
  assert.ok(restored.bytes <= 24000)
  assert.equal(restored.data.put.soul, undefined)
  assert.equal(restored.data.put.explicit[0][2], 'SYNTHETIC-SURVIVOR')

  requestPanelOnNextResponse = true
  await turn('OPEN SYNTHETIC MEMORY PANEL', restoredThread.thread.id)
  assert.deepEqual(panelToolAdvertised, { found: true, privateTools: [] })
  const panelCall = toolCalls.find(item => item.tool === 'aurorix_memory_panel')
  assert.equal(panelCall?.status, 'completed', JSON.stringify(panelCall?.error))
  const uri = 'ui://aurorix/memory-panel/v1.html'
  assert.deepEqual(panelCall.mcpAppUi, { resourceUri: uri, preferredModelDisplayMode: 'inline' })
  const { contents } = await request('mcpServer/resource/read', { threadId: restoredThread.thread.id, server: panelCall.server, uri })
  assert.equal(contents[0].uri, uri)
  assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app')
  const callback = await request('mcpServer/tool/call', {
    threadId: restoredThread.thread.id, server: panelCall.server, tool: 'aurorix_panel_read',
    arguments: { id: retained.record.id },
  })
  assert.equal(callback._meta.aurorix.content, 'SYNTHETIC-SURVIVOR')
  assert.ok(!JSON.stringify(callback.content).includes('SYNTHETIC-SURVIVOR'))

  clearTimeout(deadline)
  console.log(`Codex received ${full.bytes} UTF-8 bytes at the 24,000-byte default and ${expanded.bytes} bytes at the explicit 96,000-byte limit. Unchanged, update, deletion and real compaction passed.`)
  console.log(`Restoring the default through the web API emitted a ${update.bytes}-byte delta on the next turn and a ${restored.bytes}-byte full frame in a new thread.`)
  console.log('Codex announced an inline MCP panel, read its HTML, and returned the private view data through an app-only tool callback.')
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const gone = once(child, 'exit')
    child.stdin.end()
    const stop = setTimeout(() => child.kill(), 1000)
    await gone
    clearTimeout(stop)
  }
  provider.closeAllConnections()
  await new Promise(resolve => provider.close(resolve))
  await panel?.close()
  await rm(isolated, { recursive: true, force: true })
}
