import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { hookResult } from '../plugins/codex-aurorix-agentbook/lib/hook.mjs'
import { backendFor, readSettings, runtimePaths, snapshotFor } from '../plugins/codex-aurorix-agentbook/lib/runtime.mjs'

const root = process.platform === 'android' ? homedir() : tmpdir()

async function fixture(t) {
  const temporary = await mkdtemp(join(root, '.aurorix-budget-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const paths = runtimePaths({ CODEX_HOME: temporary })
  return { paths, backend: backendFor(paths) }
}

async function add(backend, plane, title, body) {
  const result = await backend.write({ plane, title, body })
  assert.equal(result.ok, true, result.reason)
  return result.record
}

function decode(result) {
  const text = result.hookSpecificOutput?.additionalContext
  assert.ok(text, JSON.stringify(result))
  const [, header, encoded] = text.split('\n', 3)
  const frame = /^\[aurorix-memory (full|delta) ([0-9a-f]{24})\]$/.exec(header)
  assert.ok(frame, header)
  return { text, kind: frame[1], revision: frame[2], data: JSON.parse(encoded) }
}

test('hook defaults to 24,000 UTF-8 bytes and honors a 96,000-byte override', { timeout: 90000 }, async t => {
  const { paths, backend } = await fixture(t)
  await assert.rejects(stat(paths.configFile), { code: 'ENOENT' })
  assert.equal((await readSettings(paths)).maxContextBytes, 24000)
  const long = '雪😀'.repeat(13200) + '长正文终点'
  const medium = '林😀'.repeat(3200) + '中等正文终点'
  await add(backend, 'soul', '完整长正文', long)
  await add(backend, 'profile', '中等正文', medium)
  await add(backend, 'rules', '按需规则', '仅按需召回正文')
  const session = { session_id: 'synthetic-budget', hook_event_name: 'SessionStart', source: 'startup' }

  const initial = decode(await hookResult(session, paths))
  assert.equal(initial.kind, 'full')
  const initialBytes = Buffer.byteLength(initial.text)
  assert.ok(initialBytes > 8000 && initialBytes <= 24000, String(initialBytes))
  assert.equal(initial.data.put.profile[0][2], medium)
  assert.equal(initial.data.put.soul, undefined)
  assert.ok(initial.data.put.status.some(row => row[0] === 'budget'))
  assert.ok(!initial.text.includes('仅按需召回正文'))
  const preview = await snapshotFor(backend, paths)
  assert.ok(preview.bytes > 8000 && preview.bytes <= 24000)

  await writeFile(paths.configFile, JSON.stringify({ maxContextBytes: 96000 }))
  assert.equal((await readSettings(paths)).maxContextBytes, 96000)
  const expanded = decode(await hookResult({ ...session, source: 'resume' }, paths))
  const expandedBytes = Buffer.byteLength(expanded.text)
  assert.ok(expandedBytes > 90000 && expandedBytes <= 96000, String(expandedBytes))
  assert.equal(expanded.data.put.soul[0][2], long)
  assert.equal(expanded.data.put.profile, undefined)
  assert.ok(expanded.data.put.status.some(row => row[0] === 'budget'))
  const expandedPreview = await snapshotFor(backend, paths)
  assert.ok(expandedPreview.bytes > 90000 && expandedPreview.bytes <= 96000)

  await writeFile(paths.configFile, JSON.stringify({ maxContextBytes: 8000 }))
  const limited = decode(await hookResult({ ...session, source: 'resume' }, paths))
  assert.ok(Buffer.byteLength(limited.text) <= 8000)
  assert.equal(limited.data.put.profile, undefined)
  assert.ok(limited.data.put.status.some(row => row[0] === 'budget'))
})

test('unchanged, update, delete and compaction preserve the snapshot frame chain', { timeout: 90000 }, async t => {
  const { paths, backend } = await fixture(t)
  const target = await add(backend, 'profile', '合成条目', '旧正文'.repeat(1500) + '旧正文终点')
  await add(backend, 'explicit', '保留条目', '当前保留正文')
  const session = { session_id: 'synthetic-chain', hook_event_name: 'SessionStart', source: 'startup' }
  const submit = { ...session, hook_event_name: 'UserPromptSubmit' }
  const full = decode(await hookResult(session, paths))
  const row = full.data.put.profile[0]
  assert.ok(Buffer.byteLength(full.text) > 8000)
  assert.deepEqual(await hookResult(submit, paths), {})

  const change = await backend.update({
    id: target.id, revision: Number(target.revision), body: '新正文'.repeat(1400) + '新正文终点',
  })
  assert.equal(change.ok, true, change.reason)
  const updated = decode(await hookResult(submit, paths))
  assert.equal(updated.kind, 'delta')
  assert.equal(updated.data.base, full.revision)
  assert.equal(updated.data.from, full.revision)
  assert.equal(updated.data.put.profile[0][0], row[0])
  assert.match(updated.data.put.profile[0][2], /新正文终点$/u)
  assert.ok(!updated.text.includes('旧正文终点'))
  assert.deepEqual(await hookResult(submit, paths), {})

  const deleted = await backend.deleteMemory({
    id: target.id, revision: Number(change.record.revision), plane: 'profile',
  })
  assert.equal(deleted.ok, true, deleted.reason)
  const removed = decode(await hookResult(submit, paths))
  assert.equal(removed.kind, 'delta')
  assert.equal(removed.data.base, full.revision)
  assert.equal(removed.data.from, updated.revision)
  assert.deepEqual(removed.data.drop.profile, [row[0]])
  assert.ok(!removed.text.includes('新正文终点'))
  assert.deepEqual(await hookResult(submit, paths), {})

  const rebuilt = decode(await hookResult({ ...session, source: 'compact' }, paths))
  assert.equal(rebuilt.kind, 'full')
  assert.equal(rebuilt.revision, removed.revision)
  assert.match(rebuilt.text, /当前保留正文/u)
  assert.ok(!rebuilt.text.includes('正文终点'))
  const directory = join(paths.cacheDir, 'hook-frames')
  const [checkpoint] = await readdir(directory)
  const persisted = await readFile(join(directory, checkpoint), 'utf8')
  assert.match(JSON.parse(persisted).fingerprint, /^[a-f0-9]{64}$/u)
  assert.ok(!persisted.includes('当前保留正文') && !persisted.includes('正文终点'))
  await writeFile(paths.configFile, JSON.stringify({ maxContextBytes: 4096, injectSnapshot: false }))
  assert.deepEqual(await hookResult(submit, paths), {})
  assert.deepEqual(await hookResult({ ...session, source: 'resume' }, paths), {})
})

test('resuming an emptied library replaces the old baseline, including legacy checkpoints', { timeout: 90000 }, async t => {
  const { paths, backend } = await fixture(t)
  const target = await add(backend, 'explicit', '删除后恢复', '合成待删除正文')
  const session = { session_id: 'synthetic-resume', hook_event_name: 'SessionStart', source: 'startup' }
  const legacy = { ...session, session_id: 'synthetic-legacy' }
  const initial = decode(await hookResult(session, paths))
  const originalLegacy = decode(await hookResult(legacy, paths))
  assert.match(initial.text, /合成待删除正文/u)
  const directory = join(paths.cacheDir, 'hook-frames')
  for (const entry of await readdir(directory)) {
    const file = join(directory, entry)
    const checkpoint = JSON.parse(await readFile(file, 'utf8'))
    if (entry === createHash('sha256').update(legacy.session_id).digest('hex') + '.json') {
      assert.equal(checkpoint.version, originalLegacy.revision)
      delete checkpoint.schema
      delete checkpoint.fingerprint
      await writeFile(file, JSON.stringify(checkpoint))
    }
  }
  const removed = await backend.deleteMemory({
    id: target.id, revision: Number(target.revision), plane: 'explicit',
  })
  assert.equal(removed.ok, true, removed.reason)
  for (const event of [session, legacy]) {
    const full = decode(await hookResult({ ...event, source: 'resume' }, paths))
    assert.equal(full.kind, 'full')
    assert.deepEqual(full.data.put, {})
    assert.ok(!full.text.includes('合成待删除正文'))
    assert.deepEqual(await hookResult({ ...event, hook_event_name: 'UserPromptSubmit' }, paths), {})
  }
  assert.deepEqual(await hookResult({ ...session, session_id: 'fresh-empty' }, paths), {})
})

test('failed reads replace the baseline until a full snapshot is available', { timeout: 90000 }, async t => {
  const { paths, backend } = await fixture(t)
  await add(backend, 'profile', '原本可读取', '合成恢复正文')
  await writeFile(paths.configFile, JSON.stringify({ maxContextBytes: 1024 }))
  const start = { session_id: 'synthetic-failure', hook_event_name: 'SessionStart', source: 'startup' }
  const submit = { ...start, hook_event_name: 'UserPromptSubmit' }
  assert.match(decode(await hookResult(start, paths)).text, /合成恢复正文/u)

  const marker = join(paths.bookRoot, 'abook.memory.layout.v1')
  const valid = await readFile(marker)
  await writeFile(marker, 'broken synthetic marker')
  const unavailable = decode(await hookResult(submit, paths))
  assert.equal(unavailable.kind, 'full')
  assert.ok(Buffer.byteLength(unavailable.text) <= 1024)
  assert.ok(unavailable.data.put.status.some(row => row[0] === 'unavailable'))
  assert.ok(!unavailable.text.includes('合成恢复正文'))
  assert.deepEqual(await hookResult(submit, paths), {})

  await writeFile(marker, valid)
  const recovered = decode(await hookResult(submit, paths))
  assert.equal(recovered.kind, 'full')
  assert.match(recovered.text, /合成恢复正文/u)
  assert.deepEqual(await hookResult(submit, paths), {})
})
