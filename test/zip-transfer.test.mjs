import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { addAttachment, getAttachment, listAttachments } from '../plugins/codex-aurorix-agentbook/lib/attachments.mjs'
import { startApplicationPanel } from '../plugins/codex-aurorix-agentbook/lib/lifecycle.mjs'
import { backendFor, runtimePaths } from '../plugins/codex-aurorix-agentbook/lib/runtime.mjs'

const run = promisify(execFile)
const agentbook = fileURLToPath(new URL('../plugins/codex-aurorix-agentbook/scripts/agentbook.mjs', import.meta.url))
const privateTmp = process.platform === 'android' ? homedir() : tmpdir()
const node = process.env.AURORIX_TEST_NODE ??
  (process.platform === 'android' ? join(homedir(), 'runtime/bin/node') : process.execPath)
const receiptPattern = /^[0-9a-f]{64}$/
const fixtureBody = 'Archive transfer fixture\n合成内容 🌿\n'
const fixtureSecret = 'synthetic-test-vault-only'
const fixtureAttachment = Buffer.from('附件 fixture\x00🌿\n')

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(privateTmp, '.aurorix-zip-')))
  const panels = []
  t.after(async () => {
    try { await Promise.all(panels.map(panel => panel.close())) }
    finally { await rm(directory, { recursive: true, force: true, maxRetries: 3 }) }
  })
  return {
    directory,
    paths: name => runtimePaths({ CODEX_HOME: join(directory, name) }),
    async panel(paths) {
      const panel = await startApplicationPanel({ paths, port: 0 })
      panels.push(panel)
      return panel
    },
  }
}

function cli(paths, ...args) {
  return run(node, [agentbook, ...args], {
    env: { ...process.env, CODEX_HOME: paths.codexHome, AURORIX_DATA_DIR: paths.dataDir },
    windowsHide: true,
    timeout: 30_000,
  })
}

async function output(paths, ...args) {
  const result = await cli(paths, ...args)
  return JSON.parse(result.stdout)
}

async function put(backend, title, body = fixtureBody, plane = 'explicit') {
  const saved = await backend.write({ plane, title, body })
  assert.equal(saved.ok, true, saved.reason)
  return saved.record
}

async function read(backend, id) {
  const result = await backend.read(id)
  assert.equal(result.ok, true, result.reason)
  return result.record
}

async function archiveSource(paths, directory) {
  const book = backendFor(paths)
  const record = await put(book, '合成整库传输')
  const attachment = join(directory, '合成附件.txt')
  await writeFile(attachment, fixtureAttachment)
  await addAttachment(book, record.id, attachment)
  const vault = await book.vaultPut({ ident: 'transfer-fixture', purpose: 'Synthetic test', body: fixtureSecret })
  assert.equal(vault.ok, true, vault.reason)
  return { book, record }
}

function isZip(bytes) {
  assert.deepEqual(bytes.subarray(0, 4), Buffer.from([0x50, 0x4b, 0x03, 0x04]))
  assert.equal(bytes.includes(Buffer.from(fixtureSecret)), false, 'synthetic vault value must not appear in clear text')
}

async function assertImported(book, id) {
  assert.equal((await read(book, id)).content, fixtureBody)
  const attachments = await listAttachments(book, id)
  assert.equal(attachments.count, 1)
  const copy = await getAttachment(book, id, attachments.items[0].name)
  assert.deepEqual(await readFile(copy.path), fixtureAttachment)
  const vault = await book.vaultGet('transfer-fixture')
  assert.equal(vault.ok, true, vault.reason)
  assert.equal(vault.record.body, fixtureSecret)
}

test('CLI ZIP preview, merge, conflict, stale receipt, repeat and replacement use the native backend', { timeout: 90_000 }, async t => {
  const { directory, paths, panel } = await fixture(t)
  const sourcePaths = paths('source')
  const targetPaths = paths('target')
  const { book: source, record } = await archiveSource(sourcePaths, directory)
  const target = backendFor(targetPaths)
  const existing = await put(target, 'Target-only fixture', 'Keep this when merging.', 'rules')
  const archive = join(directory, '整库迁移.zip')
  const web = await panel(targetPaths)
  const webHeaders = { connection: 'close', 'x-aurorix-request': '1' }
  async function librarySettings() {
    const response = await fetch(web.origin + '/api/library-settings', { headers: webHeaders })
    assert.equal(response.status, 200)
    return response.json()
  }
  const initialSettings = await librarySettings()

  const exported = await output(sourcePaths, 'export', '--zip', archive)
  assert.equal(exported.zip, archive)
  assert.ok(exported.files >= 3)
  assert.ok(exported.bytes > fixtureAttachment.length)
  const bytes = await readFile(archive)
  isZip(bytes)
  await assert.rejects(cli(sourcePaths, 'export', '--zip', archive))
  assert.deepEqual(await readFile(archive), bytes)
  await assert.rejects(cli(targetPaths, 'import', '--zip', archive))
  await assert.rejects(cli(targetPaths, 'import', '--zip', archive, '--mode', 'unknown'))
  await assert.rejects(cli(targetPaths, 'import', '--zip', archive, '--mode', 'replace', '--apply', '0'.repeat(64)))

  async function previewZip(mode) {
    const preview = await output(targetPaths, 'import', '--zip', archive, '--mode', mode)
    assert.equal(await realpath(preview.root), await realpath(targetPaths.bookRoot))
    assert.equal(preview.mode, mode)
    assert.match(preview.receipt, receiptPattern)
    return preview
  }
  function applyZip(mode, receipt) {
    return output(targetPaths, 'import', '--zip', archive, '--mode', mode, '--apply', receipt)
  }

  const stale = await previewZip('merge')
  assert.equal(stale.changed, true)
  assert.equal(stale.addedRecords, 1)
  assert.equal((await target.read(record.id)).ok, false, 'preview must not import into the destination')
  const later = await put(target, 'New since preview', 'This must be part of the next preview.')
  await assert.rejects(applyZip('merge', stale.receipt))
  assert.equal((await target.read(record.id)).ok, false)
  assert.equal((await read(target, later.id)).title, later.title)

  const plan = await previewZip('merge')
  assert.notEqual(plan.receipt, stale.receipt)
  await assert.rejects(applyZip('replace', plan.receipt))
  assert.deepEqual(await librarySettings(), initialSettings)
  const merged = await applyZip('merge', plan.receipt)
  assert.equal(merged.changed, true)
  assert.equal(merged.addedRecords, plan.addedRecords)
  assert.equal(merged.deduplicatedRecords, plan.deduplicatedRecords)
  assert.equal(typeof merged.backup, 'string')
  assert.equal((await stat(merged.backup)).isDirectory(), true)
  const currentSettings = await librarySettings()
  assert.equal(currentSettings.path, initialSettings.path)
  assert.notEqual(currentSettings.libraryVersion, initialSettings.libraryVersion)
  const staleWrite = await fetch(web.origin + '/api/write', {
    method: 'POST',
    headers: {
      ...webHeaders, origin: web.origin, 'content-type': 'application/json',
      'x-aurorix-library': initialSettings.libraryVersion,
    },
    body: JSON.stringify({ title: 'Old tab after CLI merge', body: 'Reject this write.' }),
  })
  assert.equal(staleWrite.status, 409)
  assert.equal((await staleWrite.json()).code, 'library_changed')
  const beforeMerge = backendFor({ ...targetPaths, bookRoot: merged.backup, requireExistingLibrary: true })
  assert.equal((await read(beforeMerge, existing.id)).content, existing.content)
  assert.equal((await beforeMerge.read(record.id)).ok, false)
  await assertImported(target, record.id)
  assert.equal((await read(target, existing.id)).content, existing.content)

  const repeat = await previewZip('merge')
  assert.equal(repeat.changed, false)
  assert.equal(repeat.addedRecords, 0)
  assert.equal(repeat.deduplicatedRecords, 1)
  const noop = await applyZip('merge', repeat.receipt)
  assert.equal(noop.changed, false)
  assert.equal(noop.backup, null)

  const changedSource = await read(source, record.id)
  const modified = await source.update({ id: record.id, revision: changedSource.revision, title: 'Conflict fixture' })
  assert.equal(modified.ok, true, modified.reason)
  const conflict = join(directory, 'conflict.zip')
  await output(sourcePaths, 'export', '--zip', conflict)
  await assert.rejects(cli(targetPaths, 'import', '--zip', conflict, '--mode', 'merge'))
  assert.equal((await read(target, record.id)).title, record.title)

  const replacing = await previewZip('replace')
  assert.equal(replacing.changed, true)
  const replaced = await applyZip('replace', replacing.receipt)
  assert.equal(replaced.changed, true)
  assert.equal((await target.read(existing.id)).ok, false)
  assert.equal((await target.read(later.id)).ok, false)
  await assertImported(target, record.id)
  const beforeReplace = backendFor({ ...targetPaths, bookRoot: replaced.backup, requireExistingLibrary: true })
  assert.equal((await read(beforeReplace, existing.id)).content, existing.content)
  assert.equal((await read(beforeReplace, later.id)).content, later.content)
})

test('web ZIP routes protect the active selection and apply only a reviewed upload once', { timeout: 90_000 }, async t => {
  const { directory, paths: pathsFor, panel } = await fixture(t)
  const paths = pathsFor('panel')
  const { record } = await archiveSource(paths, directory)
  const web = await panel(paths)
  const base = web.origin + '/api/'
  const headers = { connection: 'close', 'x-aurorix-request': '1' }
  let version = (await (await fetch(base + 'library-settings', { headers })).json()).libraryVersion
  assert.equal(typeof version, 'string')
  const post = (action, { body, type, extra } = {}) => fetch(base + action, {
    method: 'POST',
    headers: {
      ...headers,
      origin: web.origin,
      'x-aurorix-library': version,
      ...(type && { 'content-type': type }),
      ...extra,
    },
    body,
  })
  const jsonPost = (action, data, extra) => post(action, {
    body: JSON.stringify(data), type: 'application/json', extra,
  })
  async function json(response, status) {
    const data = await response.json()
    assert.equal(response.status, status, JSON.stringify(data))
    return data
  }
  const response = await post('transfer-export')
  if (response.status !== 200) assert.fail(await response.text())
  assert.match(response.headers.get('content-type'), /^application\/zip\b/)
  assert.match(response.headers.get('content-disposition'), /attachment.*\.zip/i)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const bytes = Buffer.from(await response.arrayBuffer())
  isZip(bytes)
  assert.equal((await post('transfer-export', { extra: { origin: 'https://example.invalid' } })).status, 403)
  const missing = await fetch(base + 'transfer-export', { method: 'POST', headers: { ...headers, origin: web.origin } })
  assert.equal(missing.status, 428)
  const prepared = await json(await jsonPost('transfer-export?prepare=1', {}), 200)
  assert.equal(prepared.ok, true)
  assert.match(prepared.download, /^\/api\/transfer-download\?ticket=[a-f0-9]{64}$/)
  assert.match(prepared.name, /^Aurorix-.+\.zip$/)
  const link = new URL(prepared.download, web.origin)
  const refusedTicket = await fetch(link, { headers: { 'sec-fetch-site': 'cross-site', connection: 'close' } })
  assert.equal(refusedTicket.status, 403)
  const download = await fetch(link, { headers: { 'sec-fetch-site': 'same-origin', connection: 'close' } })
  assert.equal(download.status, 200)
  assert.match(download.headers.get('content-type'), /^application\/zip\b/)
  isZip(Buffer.from(await download.arrayBuffer()))
  assert.equal((await fetch(link, { headers: { connection: 'close' } })).status, 410)

  const apply = (mode, receipt, extra) => jsonPost('transfer-apply', { mode, receipt }, extra)
  const upload = (mode, data = bytes, type = 'application/zip') => post('transfer-preview?mode=' + mode, { body: data, type })
  const first = await json(await upload('merge'), 200)
  assert.equal(first.result.changed, false)
  assert.equal(first.result.addedRecords, 0)
  assert.equal(first.result.deduplicatedRecords, 1)
  const approvedBeforeSwitch = (await json(await upload('replace'), 200)).result
  assert.equal(approvedBeforeSwitch.changed, true)

  const selectedPath = join(directory, '自定义记忆库')
  await mkdir(selectedPath)
  const change = await json(await jsonPost('library-settings', { path: selectedPath }), 200)
  const oldVersion = version
  version = change.libraryVersion
  assert.notEqual(version, oldVersion)
  const wrongVersion = await json(await apply('replace', approvedBeforeSwitch.receipt, { 'x-aurorix-library': oldVersion }), 409)
  assert.equal(wrongVersion.code, 'library_changed')
  const wrongSelection = await apply('replace', approvedBeforeSwitch.receipt)
  assert.ok([409, 410].includes(wrongSelection.status), await wrongSelection.text())
  const target = backendFor({ ...paths, bookRoot: selectedPath, requireExistingLibrary: true })
  const existing = await put(target, 'Web target-only record', 'Leave in selected library.', 'rules')

  assert.equal((await upload('unknown')).status, 400)
  assert.equal((await upload('merge', bytes, 'text/plain')).status, 415)
  const invalidArchive = await upload('merge', Buffer.from('not a ZIP'))
  assert.equal(invalidArchive.status, 400, await invalidArchive.text())
  assert.equal((await target.read(record.id)).ok, false)
  const stale = (await json(await upload('merge'), 200)).result
  assert.equal(await realpath(stale.root), await realpath(selectedPath))
  assert.equal(stale.addedRecords, 1)
  assert.match(stale.receipt, receiptPattern)
  assert.equal((await target.read(record.id)).ok, false)
  const modified = await target.update({ id: existing.id, revision: existing.revision, title: 'Changed after web preview' })
  assert.equal(modified.ok, true, modified.reason)
  const staleReply = await json(await apply('merge', stale.receipt), 409)
  assert.equal(staleReply.code, 'preview_stale')
  assert.equal((await target.read(record.id)).ok, false)

  const plan = (await json(await upload('merge'), 200)).result
  assert.equal((await apply('replace', plan.receipt)).status, 400)
  const previousVersion = version
  const { result: merged, library } = await json(await apply('merge', plan.receipt), 200)
  assert.equal(merged.changed, true)
  assert.equal(merged.addedRecords, plan.addedRecords)
  assert.equal(typeof merged.backup, 'string')
  assert.equal(library.path, change.path)
  assert.equal(library.defaultPath, change.defaultPath)
  assert.equal(library.platform, change.platform)
  assert.equal(typeof library.libraryVersion, 'string')
  assert.notEqual(library.libraryVersion, previousVersion)
  version = library.libraryVersion
  const settingsAfterApply = await json(await fetch(base + 'library-settings', { headers }), 200)
  assert.deepEqual(settingsAfterApply, { ok: true, ...library })
  const oldTabWrite = await json(await jsonPost('write', {
    title: 'Old tab after web merge', body: 'Reject this write.',
  }, { 'x-aurorix-library': previousVersion }), 409)
  assert.equal(oldTabWrite.code, 'library_changed')
  assert.equal((await read(target, existing.id)).title, 'Changed after web preview')
  await assertImported(target, record.id)
  assert.equal((await apply('merge', plan.receipt)).status, 410)
  assert.equal((await backendFor(paths).read(existing.id)).ok, false)
})
