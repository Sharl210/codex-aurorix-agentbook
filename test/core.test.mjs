import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { resolve, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import test from 'node:test'
import { runtimePaths, backendFor } from '../plugins/codex-aurorix-agentbook/lib/runtime.mjs'
import { hookResult } from '../plugins/codex-aurorix-agentbook/lib/hook.mjs'

const app = resolve('plugins/codex-aurorix-agentbook')
const privateTmp = process.platform === 'android' ? homedir() : tmpdir()
const node = process.env.AURORIX_TEST_NODE || (process.platform === 'android' ? join(homedir(), 'runtime/bin/node') : process.execPath)

async function sandbox(t) {
  const dir = await mkdtemp(join(privateTmp, '.aurorix-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return runtimePaths({ CODEX_HOME: dir })
}

async function startMcp(paths) {
  const child = spawn(node, [join(app, 'lib/mcp.mjs')], {
    env: { ...process.env, CODEX_HOME: paths.codexHome, AURORIX_DATA_DIR: paths.dataDir },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  const write = body => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
  const request = async (method, params) => {
    write({ id: ++id, method, params })
    const answer = JSON.parse((await lines.next()).value)
    assert.equal(answer.id, id)
    assert.equal(answer.jsonrpc, '2.0')
    assert.equal(answer.error, undefined, JSON.stringify(answer.error))
    return answer.result
  }
  const init = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  assert.equal(init.protocolVersion, '2025-11-25')
  write({ method: 'notifications/initialized' })
  return {
    request,
    async call(name, args) {
      const response = await request('tools/call', { name: 'aurorix_' + name, arguments: args })
      const text = response.content[0].text
      let value
      try { value = JSON.parse(text) } catch { value = text }
      return { error: response.isError ?? false, value }
    },
    async close() {
      if (child.exitCode !== null) return
      child.stdin.end()
      await once(child, 'exit')
    },
  }
}

test('真实 MCP 跨进程保存和复读，批量预演、修订冲突、转层与永久删除', { timeout: 90000 }, async t => {
  const paths = await sandbox(t)
  let first = await startMcp(paths)
  try {
    const list = await first.request('tools/list')
    assert.equal(list.tools.length, 12)
    const noHit = await first.call('recall', { query: '合成关键字' })
    assert.equal(noHit.error, false, JSON.stringify(noHit))
    assert.deepEqual(noHit.value.items, [])
    const saved = await first.call('remember', { title: '合成关键字', content: '第一行\n雪山 😀\n' })
    assert.equal(saved.error, false, JSON.stringify(saved))
    const id = saved.value.id
    assert.equal(saved.value.verified, true)
    assert.equal(saved.value.plane, 'explicit')
    await first.close()
    first = await startMcp(paths)
    const found = await first.call('recall', { query: '合成关键字' })
    assert.equal(found.value.items[0].id, id)
    const read = (extra = {}) => first.call('abook', { argv: ['memory', 'read', '--id', id, '--json'], ...extra })
    assert.equal((await read()).value.content, '第一行\n雪山 😀\n')
    assert.equal((await read({ content_offset: 7, content_limit: 1 })).value.content, '😀')

    const preview = await first.call('batch', { action: 'update', ids: [id], set: { title: '新标题' } })
    const stale = await first.call('batch', { action: 'update', ids: [id], set: { title: '旧计划' } })
    assert.equal(preview.error, false, JSON.stringify(preview))
    assert.equal((await read()).value.title, '合成关键字')
    assert.equal((await first.call('batch', { action: 'update', ids: [id], set: { title: '直接执行' }, apply: true })).error, true)
    const apply = await first.call('batch', { action: 'update', apply: true, plan: preview.value.plan })
    assert.equal(apply.value.changed, 1, JSON.stringify(apply))
    assert.equal((await read()).value.title, '新标题')
    assert.equal((await first.call('batch', { action: 'update', apply: true, plan: preview.value.plan })).error, true)
    const staleResult = await first.call('batch', { action: 'update', apply: true, plan: stale.value.plan })
    assert.equal(staleResult.value.items[0].result, 'conflict', JSON.stringify(staleResult))

    const moving = await first.call('batch', { action: 'move', ids: [id], to_plane: 'profile' })
    const moved = await first.call('batch', { action: 'move', apply: true, plan: moving.value.plan })
    assert.equal(moved.value.changed, 1, JSON.stringify(moved))
    assert.equal((await read()).value.plane, 'profile')

    const deleting = await first.call('batch', { action: 'delete', ids: [id] })
    const deleted = await first.call('batch', { action: 'delete', apply: true, plan: deleting.value.plan })
    assert.equal(deleted.value.changed, 1, JSON.stringify(deleted))
    assert.equal((await read()).error, true)
    assert.deepEqual((await first.call('recall', { query: '新标题' })).value.items, [])
    assert.equal((await first.call('abook', { argv: ['memory', 'write', 'abc'] })).error, true)
  } finally {
    await first.close()
  }
})

test('全新安装默认注入全量和差量，且尊重显式关闭', { timeout: 90000 }, async t => {
  const paths = await sandbox(t)
  const backend = backendFor(paths)
  const event = { session_id: 'synthetic-session', hook_event_name: 'SessionStart', source: 'startup' }
  assert.deepEqual(await hookResult(event, paths), {})
  assert.equal((await backend.write({ plane: 'rules', title: '按需层', body: '按需专用正文' })).ok, true)
  assert.equal((await backend.write({ plane: 'profile', title: '驻留层', body: '常驻合成正文' })).ok, true)
  await assert.rejects(stat(paths.configFile), { code: 'ENOENT' })
  const full = (await hookResult(event, paths)).hookSpecificOutput.additionalContext
  assert.match(full, /aurorix-memory full/)
  assert.match(full, /常驻合成正文/)
  assert.doesNotMatch(full, /按需专用正文/)
  const submit = { ...event, hook_event_name: 'UserPromptSubmit' }
  assert.deepEqual(await hookResult(submit, paths), {})
  assert.equal((await backend.write({ plane: 'explicit', title: '第二条', body: '差量合成正文' })).ok, true)
  const delta = (await hookResult(submit, paths)).hookSpecificOutput.additionalContext
  assert.match(delta, /aurorix-memory delta/)
  assert.match(delta, /差量合成正文/)
  assert.doesNotMatch(delta, /常驻合成正文/)
  const afterCompact = (await hookResult({ ...event, source: 'compact' }, paths)).hookSpecificOutput.additionalContext
  assert.match(afterCompact, /aurorix-memory full/)
  assert.match(afterCompact, /常驻合成正文/)
  await writeFile(paths.configFile, JSON.stringify({ injectSnapshot: false }))
  assert.deepEqual(await hookResult(event, paths), {})
  assert.deepEqual(await hookResult(submit, paths), {})
})

test('按需句云使用 abook 聚类，可展开，并在成员改动时只发送索引变更', { timeout: 90000 }, async t => {
  const paths = await sandbox(t)
  const book = backendFor(paths)
  const marker = '下层合成正文，仅按 ID 阅读'
  const titles = [
    ['long_term', 'Android release install build compatibility for demo Aurora module installer baseline'],
    ['episodic', 'Android release install build compatibility for demo Aurora module installer retest'],
    ['episodic', 'Android release install build compatibility checklist for demo Aurora module installer'],
    ['long_term', '离线果树灌溉田野日志'],
    ['rules', '合成规则标题'],
  ]
  const ids = []
  for (const [plane, title] of titles) {
    const saved = await book.write({ plane, title, body: marker })
    assert.equal(saved.ok, true, saved.reason)
    ids.push(saved.record.id)
  }
  const resident = '只在基线展示的合成正文'
  const saved = await book.write({ plane: 'profile', title: '合成常驻', body: resident })
  assert.equal(saved.ok, true, saved.reason)
  const mcp = await startMcp(paths)
  try {
    const plain = await mcp.call('snapshot', {})
    assert.equal(plain.error, false)
    assert.equal(plain.value.stats.folded, 0)
    for (const [, title] of titles) assert.ok(!plain.value.text.includes(title))
    const indexed = await mcp.call('snapshot', { includeIndex: true })
    assert.equal(indexed.error, false, JSON.stringify(indexed.value))
    assert.equal(indexed.value.stats.folded, 3)
    assert.match(indexed.value.text, /句云/)
    assert.ok(indexed.value.text.includes(titles[3][1]))
    assert.ok(indexed.value.text.includes(titles[4][1]))
    assert.ok(!indexed.value.text.includes(marker))
    assert.ok(!indexed.value.text.includes(titles[0][1]))
    await assert.rejects(stat(paths.configFile), { code: 'ENOENT' })

    await writeFile(paths.configFile, JSON.stringify({ includeIndex: true }))
    const event = { session_id: 'theme-test', hook_event_name: 'SessionStart', source: 'startup' }
    const parseFrame = answer => JSON.parse(answer.hookSpecificOutput.additionalContext.split('\n')[2])
    const frame = parseFrame(await hookResult(event, paths))
    const [code] = frame.put.theme[0]
    assert.match(code, /^[A-Za-z0-9_-]{8}$/)
    const stamp = indexed.value.text.match(/"theme-open","([a-f0-9]{12})"/)[1]
    for (const argv of [['theme-open-id', code], ['theme-open', stamp, '1']]) {
      const expanded = await mcp.call('abook', { argv })
      assert.equal(expanded.error, false, JSON.stringify(expanded.value))
      const [cluster] = expanded.value.clusters
      assert.deepEqual(new Set(cluster.members.map(row => row.id)), new Set(ids.slice(0, 3)))
      assert.doesNotMatch(JSON.stringify(expanded.value), new RegExp(marker))
    }
    const submit = { ...event, hook_event_name: 'UserPromptSubmit' }
    assert.deepEqual(await hookResult(submit, paths), {})
    const nextTitle = '给试验果园设计合成滴灌日程'
    const { record } = await book.read(ids[3])
    const update = await book.update({ id: record.id, revision: record.revision, title: nextTitle })
    assert.equal(update.ok, true, update.reason)
    const result = await hookResult(submit, paths)
    assert.match(result.hookSpecificOutput.additionalContext, /aurorix-memory delta/)
    assert.ok(!result.hookSpecificOutput.additionalContext.includes(resident))
    const delta = parseFrame(result)
    assert.equal(delta.drop.long_term.length, 1)
    assert.equal(delta.put.long_term[0][1], nextTitle)
    assert.equal(delta.put.profile, undefined)
    assert.deepEqual(await hookResult(submit, paths), {})
  } finally {
    await mcp.close()
  }
})

test('导出导入保留原始 ID 和附件，验证清单并拒绝覆盖现有库', { timeout: 90000 }, async t => {
  const { exportBook, importBook } = await import('../plugins/codex-aurorix-agentbook/lib/transfer.mjs')
  const { addAttachment, listAttachments } = await import('../plugins/codex-aurorix-agentbook/lib/attachments.mjs')
  const source = await sandbox(t)
  const target = await sandbox(t)
  const book = backendFor(source)
  const saved = await book.write({ plane: 'explicit', title: '合成传输', body: '保留原文 😀' })
  assert.equal(saved.ok, true)
  const fixture = join(source.codexHome, 'sample.txt')
  await writeFile(fixture, '附件，合成数据\n')
  assert.ok(await addAttachment(book, saved.record.id, fixture))
  const bundle = join(source.codexHome, 'ordinary')
  assert.equal((await exportBook(source, bundle)).files, 2)
  assert.equal((await importBook(target, bundle)).success, true)
  const restored = backendFor(target)
  assert.equal((await restored.read(saved.record.id)).record.content, saved.record.content)
  assert.equal((await listAttachments(restored, saved.record.id)).count, 1)
  await assert.rejects(importBook(target, bundle), /目标已有记忆库/)
  const untouched = await sandbox(t)
  await writeFile(join(bundle, 'planes', 'explicit', 'records', saved.record.id + '.json'), JSON.stringify({
    ...saved.record, content: '被修改的正文',
  }))
  await assert.rejects(importBook(untouched, bundle), /SHA-256/)
})
