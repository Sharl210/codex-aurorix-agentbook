import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { backendFor, runtimePaths } from '../plugins/codex-aurorix-agentbook/lib/runtime.mjs'

const android = process.platform === 'android'
const node = process.env.AURORIX_TEST_NODE || (android ? join(homedir(), 'runtime/bin/node') : process.execPath)
const server = fileURLToPath(new URL('../plugins/codex-aurorix-agentbook/lib/mcp.mjs', import.meta.url))
const uri = 'ui://aurorix/memory-panel/v1.html'
const pageSize = 8192
const readOnlyAppTools = ['aurorix_panel_search', 'aurorix_panel_read']

async function fixture(t) {
  const directory = await mkdtemp(join(android ? homedir() : tmpdir(), '.aurorix-app-test-'))
  const paths = runtimePaths({ CODEX_HOME: directory })
  const child = spawn(node, [server], {
    env: { ...process.env, CODEX_HOME: directory, AURORIX_DATA_DIR: paths.dataDir },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const reader = createInterface({ input: child.stdout })
  const pending = new Map()
  const finished = new Promise(resolve => child.once('close', resolve))
  function rejectPending(error) {
    for (const { reject } of pending.values()) reject(error)
    pending.clear()
  }
  child.on('error', rejectPending)
  child.stdin.on('error', rejectPending)
  child.on('close', (code, signal) => rejectPending(new Error(`MCP server closed (${code ?? signal})`)))
  reader.on('line', line => {
    try {
      const message = JSON.parse(line)
      assert.equal(message.jsonrpc, '2.0')
      const request = pending.get(message.id)
      if (!request) {
        assert.equal(typeof message.method, 'string', 'MCP stdout must carry JSON-RPC messages')
        return
      }
      request.resolve(message)
      pending.delete(message.id)
    } catch (error) {
      rejectPending(error)
      child.kill()
    }
  })
  t.after(async () => {
    child.stdin.end()
    const stop = setTimeout(() => child.kill(), 2000)
    await finished
    clearTimeout(stop)
    reader.close()
    await rm(directory, { recursive: true, force: true })
  })

  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }
  let id = 0
  async function rpc(method, params = {}) {
    id++
    const reply = new Promise((resolve, reject) => pending.set(id, { resolve, reject }))
    send({ id, method, params })
    return reply
  }
  async function request(method, params) {
    const reply = await rpc(method, params)
    assert.equal(reply.error, undefined, JSON.stringify(reply.error))
    return reply.result
  }
  const initialize = await request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'aurorix-app-fixture', version: '1' },
  })
  send({ method: 'notifications/initialized' })
  return {
    initialize, rpc, request, backend: backendFor(paths),
    call: (name, args = {}) => request('tools/call', { name: 'aurorix_' + name, arguments: args }),
  }
}

async function add(backend, plane, title, body, readWhen) {
  const result = await backend.write({ plane, title, body, readWhen })
  assert.equal(result.ok, true, result.reason)
  return result.record
}

function payload(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result))
  assert.ok(result._meta?.aurorix)
  return result._meta.aurorix
}

function textContent(result) {
  assert.ok(result.content.length > 0)
  assert.ok(result.content.every(block => block.type === 'text'))
  return result.content.map(block => block.text).join('\n')
}

test('MCP advertises an offline app resource and restricts panel helpers to the app', { timeout: 30000 }, async t => {
  const { initialize, rpc, request } = await fixture(t)
  assert.ok(initialize.capabilities.resources)
  const { resources } = await request('resources/list')
  const resource = resources.find(resource => resource.uri === uri)
  assert.equal(resource?.mimeType, 'text/html;profile=mcp-app')

  const { contents } = await request('resources/read', { uri })
  assert.equal(contents.length, 1)
  const [view] = contents
  assert.equal(view.uri, uri)
  assert.equal(view.mimeType, resource.mimeType)
  assert.match(view.text, /<html(?:\s|>)/i)
  assert.doesNotMatch(view.text, /<(?:script|link|iframe|img)\b[^>]*\b(?:src|href)\s*=\s*["'](?:https?:)?\/\//i)
  const csp = view._meta?.ui?.csp ?? resource._meta?.ui?.csp
  assert.deepEqual(csp?.connectDomains ?? [], [])
  assert.deepEqual(csp?.resourceDomains ?? [], [])
  const missing = await rpc('resources/read', { uri: uri.replace('v1.html', 'unknown.html') })
  assert.ok(missing.error, 'unknown resources must not resolve')

  const { tools } = await request('tools/list')
  const panel = tools.find(tool => tool.name === 'aurorix_memory_panel')
  assert.equal(panel?._meta?.ui?.resourceUri, uri)
  assert.equal(panel._meta['openai/ui']?.preferredModelDisplayMode, 'inline')
  assert.ok((panel._meta.ui.visibility ?? ['model', 'app']).includes('model'))
  for (const name of readOnlyAppTools) {
    const helper = tools.find(tool => tool.name === name)
    assert.deepEqual(helper?._meta?.ui?.visibility, ['app'])
    assert.equal(helper._meta.ui.resourceUri, undefined)
    assert.equal(helper.annotations?.readOnlyHint, true)
  }
})

test('opening the panel supports title matches and a text fallback without leaking record bodies', { timeout: 30000 }, async t => {
  const { backend, call } = await fixture(t)
  const title = '独特标题 海岸灯塔';
  const body = '合成面板正文，不出现在公开工具的文本回退中。'
  const record = await add(backend, 'explicit', title, body)
  const other = await add(backend, 'rules', '独特标题 山顶信号', '独立合成内容')

  const opened = await call('memory_panel', { query: '海岸灯塔', plane: 'explicit' })
  const modelText = textContent(opened)
  assert.ok(modelText.includes(title) && modelText.includes(record.id))
  assert.ok(!modelText.includes(body) && !modelText.includes(other.id))
  const data = payload(opened)
  assert.equal(data.view, 'search')
  assert.equal(data.query, '海岸灯塔')
  assert.equal(data.plane, 'explicit')
  assert.equal(data.total, 1)
  assert.equal(typeof data.loose, 'boolean')
  assert.deepEqual(data.items.map(({ id, title: heading }) => [id, heading]), [[record.id, title]])

  const helper = await call('panel_search', { query: '独特标题', plane: 'rules', limit: 1 })
  assert.deepEqual(payload(helper).items.map(item => item.id), [other.id])
  assert.ok(!textContent(helper).includes(other.id) && !textContent(helper).includes(other.title))
  assert.deepEqual(payload(await call('memory_panel')).items, [])
  assert.deepEqual(payload(await call('memory_panel', { plane: 'explicit' })).items.map(item => item.id), [record.id])
  const query = { query: '独特标题', limit: 1 }
  const pageOne = payload(await call('panel_search', query))
  assert.equal(pageOne.total, 2)
  assert.equal(pageOne.offset, 0)
  assert.equal(pageOne.previous_offset, null)
  assert.equal(pageOne.next_offset, 1)
  const pageTwo = payload(await call('panel_search', { ...query, offset: pageOne.next_offset }))
  assert.equal(pageTwo.offset, 1)
  assert.equal(pageTwo.next_offset, null)
  assert.equal(pageTwo.previous_offset, 0)
  const paginatedIds = [...pageOne.items, ...pageTwo.items].map(item => item.id)
  assert.deepEqual(paginatedIds.sort(), [record.id, other.id].sort())
  const back = payload(await call('panel_search', { ...query, offset: pageTwo.previous_offset }))
  assert.deepEqual(back, pageOne)
  assert.equal(payload(await call('panel_search', { query: 'unsaved-vacuum-identifier' })).total, 0)
  assert.equal((await call('panel_search', { query: '标题', plane: 'credentials' })).isError, true)
  assert.equal((await call('panel_search', {})).isError, true)
})

test('panel records paginate by Unicode code point and reject stale or invalid continuations', { timeout: 30000 }, async t => {
  const { backend, call } = await fixture(t)
  const first = '甲'.repeat(pageSize - 1) + '😀'
  const remainder = '第二页 🌊\n结尾'
  const title = '分页正文'
  const readWhen = '提到合成记录时'
  const record = await add(backend, 'profile', title, first + remainder, readWhen)
  const initial = await call('panel_read', { id: record.id })
  const page = payload(initial)
  assert.deepEqual(page, {
    view: 'record', id: record.id, plane: 'profile', title, revision: Number(record.revision),
    content: first, read_when: readWhen, offset: 0, total: pageSize + [...remainder].length, next_offset: pageSize,
  })
  assert.ok(!textContent(initial).includes('甲甲甲') && !textContent(initial).includes(title))
  const last = payload(await call('panel_read', { id: record.id, offset: page.next_offset, revision: page.revision }))
  assert.equal(last.offset, pageSize)
  assert.equal(last.total, page.total)
  assert.equal(last.next_offset, null)
  assert.equal(last.revision, page.revision)
  assert.equal(last.content, remainder)

  for (const args of [{ id: record.id, offset: pageSize }, { id: record.id, offset: -1 }, { id: '../not-a-record' }]) {
    assert.equal((await call('panel_read', args)).isError, true)
  }
  async function expectError(args, expected) {
    const result = await call('panel_read', args)
    assert.equal(result.isError, true)
    assert.equal(result.structuredContent?.error, expected)
    assert.ok(!JSON.stringify(result).includes(remainder))
  }
  await expectError({ id: record.id, offset: page.total + 1, revision: page.revision }, 'invalid_offset')
  await expectError({ id: 'M-2000000000-' + '0'.repeat(64) }, 'not_found')
  const change = await backend.update({ id: record.id, revision: page.revision, body: '替换后的正文' })
  assert.equal(change.ok, true, change.reason)
  await expectError({ id: record.id, offset: pageSize, revision: page.revision }, 'conflict')
  const current = payload(await call('panel_read', { id: record.id }))
  assert.equal(current.revision, Number(change.record.revision))
  assert.equal(current.content, '替换后的正文')
})
