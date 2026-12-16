import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { panelControl, startApplicationPanel } from '../plugins/codex-aurorix-agentbook/lib/lifecycle.mjs'
import { restoreLegacyAndroidHost } from '../plugins/codex-aurorix-agentbook/lib/lifecycle-install.mjs'
import { runMcp } from '../plugins/codex-aurorix-agentbook/lib/mcp.mjs'
import { runtimePaths } from '../plugins/codex-aurorix-agentbook/lib/runtime.mjs'

test('panel admits one owner, serves the root URL and releases the port on shutdown', async t => {
  const data = await mkdtemp(join(tmpdir(), 'aurx-'))
  t.after(() => rm(data, { recursive: true, force: true }))
  const paths = runtimePaths({ AURORIX_DATA_DIR: data })
  const panel = await startApplicationPanel({ paths, port: 0 })
  t.after(() => panel.close())
  assert.equal(new URL(panel.origin).hostname, '127.0.0.1')

  const port = Number(new URL(panel.origin).port)
  await assert.rejects(startApplicationPanel({ paths, port }), { code: 'EADDRINUSE' })
  const status = await panelControl(paths)
  assert.equal(status.origin, panel.origin)
  assert.equal(status.pid, process.pid)

  const first = await panelControl(paths, 'open')
  const second = await panelControl(paths, 'open')
  assert.equal(first.url, panel.origin)
  assert.equal(first.url, second.url)
  assert.equal((await fetch(first.url)).status, 200)

  await panel.close()
  await assert.rejects(panelControl(paths), { code: 'PANEL_OFFLINE' })
  const socket = createServer()
  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.listen(port, '127.0.0.1', resolve)
  })
  await new Promise(resolve => socket.close(resolve))
})

test('legacy Android host recovery verifies paths and hashes and restores original bytes exactly', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aurx-host-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const paths = runtimePaths({ AURORIX_DATA_DIR: join(root, 'data') })
  const hostDir = join(home, 'runtime', 'host')
  const file = join(hostDir, 'codex-serve.cjs')
  const backup = join(paths.dataDir, 'android-host-original.cjs')
  const original = Buffer.from('// original\r\n\uFEFF')
  const patched = Buffer.from('// prior Aurorix host customization\n')
  const hash = bytes => createHash('sha256').update(bytes).digest('hex')
  const info = { file, backup, mode: 0o600, originalHash: hash(original), patchedHash: hash(patched) }
  const knownOriginalHashes = new Set([info.originalHash])
  const restore = changed => restoreLegacyAndroidHost(paths, changed, { home, knownOriginalHashes })
  await Promise.all([mkdir(hostDir, { recursive: true }), mkdir(paths.dataDir)])
  await writeFile(file, Buffer.from('// unrelated host edit'))
  await writeFile(backup, original)
  await assert.rejects(restore(info), /与旧安装记录不符/)
  await writeFile(file, patched)
  await assert.rejects(restore({ ...info, file: backup }), /路径与当前安装不匹配/)
  await assert.rejects(restoreLegacyAndroidHost(paths, info, { home }), /安装记录无效/)
  await writeFile(backup, patched)
  await assert.rejects(restore(info), /备份校验失败/)
  assert.deepEqual(await readFile(file), patched)
  await writeFile(backup, original)
  assert.equal(await restore(info), true)
  assert.deepEqual(await readFile(file), original)
  assert.equal(await restore(info), false)
})

test('panel control works when the UTF-8 data directory exceeds the Unix socket limit', {
  skip: process.platform === 'win32',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aurx-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const data = join(root, '长目录'.repeat(15))
  const paths = runtimePaths({ AURORIX_DATA_DIR: data })
  const panel = await startApplicationPanel({ paths, port: 0 })
  t.after(() => panel.close())
  const { socketDir } = JSON.parse(await readFile(join(data, 'panel-control.json'), 'utf8'))
  assert.equal(typeof socketDir, 'string')
  assert.equal((await lstat(socketDir)).mode & 0o777, 0o700)
  assert.ok((await lstat(join(socketDir, 'panel.sock'))).isSocket())
  assert.equal((await panelControl(paths)).origin, panel.origin)
  assert.equal((await panelControl(paths, 'open')).url, panel.origin)
  await panel.close()
  await assert.rejects(lstat(socketDir), { code: 'ENOENT' })
  await assert.rejects(panelControl(paths), { code: 'PANEL_OFFLINE' })
})

async function waitForPanel(paths) {
  const deadline = Date.now() + 5_000
  for (;;) {
    try { return await panelControl(paths, 'open') } catch (error) {
      if (error.code !== 'PANEL_OFFLINE' || Date.now() > deadline) throw error
      await delay(50)
    }
  }
}

test('connected MCP owns the panel and a second session can take over when it closes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aurx-stdio-'))
  const sessions = []
  t.after(async () => {
    for (const session of sessions) session.input.end()
    await Promise.allSettled(sessions.map(session => session.closed))
    await rm(root, { recursive: true, force: true })
  })
  const startSession = (name, panelPort) => {
    const paths = runtimePaths({ AURORIX_DATA_DIR: join(root, name) })
    const input = new PassThrough()
    const closed = runMcp({ input, output: new PassThrough(), paths, panelPort })
    sessions.push({ input, closed })
    input.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' },
    }) + '\n')
    return { input, closed, paths }
  }

  const first = startSession('first', 0)
  const { url } = await waitForPanel(first.paths)
  assert.equal((await fetch(url)).status, 200)
  const second = startSession('second', Number(new URL(url).port))
  await assert.rejects(panelControl(second.paths), { code: 'PANEL_OFFLINE' })

  first.input.end()
  await first.closed
  await assert.rejects(panelControl(first.paths), { code: 'PANEL_OFFLINE' })
  assert.equal((await waitForPanel(second.paths)).url, url)
  second.input.end()
  await second.closed
  await assert.rejects(panelControl(second.paths), { code: 'PANEL_OFFLINE' })
  await assert.rejects(fetch(url))
})
