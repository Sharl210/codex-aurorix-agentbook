import assert from 'node:assert/strict'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { panelControl, startApplicationPanel } from '../plugins/codex-aurorix-agentbook/lib/lifecycle.mjs'
import { patchAndroidHost } from '../plugins/codex-aurorix-agentbook/lib/lifecycle-install.mjs'
import { runtimePaths } from '../plugins/codex-aurorix-agentbook/lib/runtime.mjs'

test('panel admits one owner, issues private browser entry and releases the port on shutdown', async t => {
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
  assert.equal(new URL(first.url).pathname, '/aurorix/')
  assert.match(new URL(first.url).hash, /^#open=[a-f0-9]{64}$/)
  assert.notEqual(first.url, second.url)
  assert.equal((await fetch(panel.origin + '/aurorix/')).status, 200)

  await panel.close()
  await assert.rejects(panelControl(paths), { code: 'PANEL_OFFLINE' })
  const socket = createServer()
  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.listen(port, '127.0.0.1', resolve)
  })
  await new Promise(resolve => socket.close(resolve))
})

test('Android patch refuses a host with an unverified checksum', () => {
  assert.throws(() => patchAndroidHost('let shuttingDown = false;', 'file:///unknown'), /尚未验证/)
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
  assert.match((await panelControl(paths, 'open')).url, /\/aurorix\/#open=[a-f0-9]{64}$/)
  await panel.close()
  await assert.rejects(lstat(socketDir), { code: 'ENOENT' })
  await assert.rejects(panelControl(paths), { code: 'PANEL_OFFLINE' })
})
