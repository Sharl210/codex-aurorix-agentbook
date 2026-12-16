import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, createConnection } from 'node:net'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { activeRuntimePaths, backendFor, runtimePaths, snapshotFor, SNAPSHOT_PREAMBLE, SNAPSHOT_PREAMBLE_BYTES } from './runtime.mjs'
import { memoryFrame } from './memory-context.js'
import { getLibrarySettings, invalidateLibraryViews, listLibraryFolders, setLibraryRoot } from './library-settings.mjs'
import { getSnapshotBudget, setSnapshotBudget } from './lifecycle-install.mjs'
import { startWebPanel } from './web-server.mjs'

export const PANEL_PORT = 5210
const TOKEN = /^[a-f0-9]{64}$/
const NONCE = /^[a-f0-9]{16}$/
const statePath = paths => join(paths.dataDir, 'panel-control.json')
const socketPath = (paths, nonce) => process.platform === 'win32'
  ? `\\\\.\\pipe\\aurorix-agentbook-${nonce}`
  : join(paths.dataDir, `ui-${nonce}.sock`)
// Darwin leaves 103 bytes before the terminating NUL. Leave the same margin
// on other Unix hosts and keep the fallback in a private filesystem directory.
const unixPathLimit = 103
const shortSocketRoot = () => process.platform === 'android' ? join(homedir(), 'usr', 'tmp') : '/tmp'
const shortSocketName = 'panel.sock'

function promptError(message, code) {
  return Object.assign(new Error(message), { code })
}

async function readControl(paths) {
  const filename = statePath(paths)
  const stat = await lstat(filename)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error('面板控制文件无效')
  if (process.platform !== 'win32' && (stat.uid !== process.getuid() || stat.mode & 0o077)) {
    throw new Error('面板控制文件的权限应为 0600')
  }
  const state = JSON.parse(await readFile(filename, 'utf8'))
  if (!state || !TOKEN.test(state.token) || !NONCE.test(state.nonce) ||
      !Number.isSafeInteger(state.pid) || state.pid <= 0 ||
      (state.socketDir !== undefined && (process.platform === 'win32' ||
        typeof state.socketDir !== 'string' || dirname(state.socketDir) !== shortSocketRoot() ||
        resolve(state.socketDir) !== state.socketDir ||
        !/^aurx-[A-Za-z0-9]{6}$/.test(state.socketDir.slice(shortSocketRoot().length + 1))))) {
    throw new Error('面板控制文件格式无效')
  }
  return state
}

async function controlEndpoint(paths, state) {
  if (!state.socketDir) return socketPath(paths, state.nonce)
  const directory = await lstat(state.socketDir)
  if (!directory.isDirectory() || directory.uid !== process.getuid() || directory.mode & 0o077) {
    throw new Error('面板控制目录无效')
  }
  const endpoint = join(state.socketDir, shortSocketName)
  const socket = await lstat(endpoint)
  if (!socket.isSocket() || socket.uid !== process.getuid()) throw new Error('面板控制通道无效')
  return endpoint
}

function readOneLine(socket, timeout = 2000) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const fail = error => { socket.destroy(); reject(error) }
    socket.setEncoding('utf8')
    socket.setTimeout(timeout, () => fail(new Error('面板控制连接超时')))
    socket.once('error', reject)
    socket.once('end', () => reject(new Error('面板控制连接已结束')))
    socket.on('data', chunk => {
      buffer += chunk
      if (buffer.length > 4096) return fail(new Error('面板控制消息过长'))
      const end = buffer.indexOf('\n')
      if (end >= 0) {
        socket.removeAllListeners('data')
        resolve(buffer.slice(0, end))
      }
    })
  })
}

export async function panelControl(paths = runtimePaths(), command = 'status') {
  let state
  try {
    state = await readControl(paths)
  } catch (error) {
    if (error.code === 'ENOENT') throw promptError('面板未启动，请启动 Codex 应用或使用 agentbook run。', 'PANEL_OFFLINE')
    throw error
  }
  let socket
  try {
    socket = createConnection(await controlEndpoint(paths, state))
    const reply = readOneLine(socket)
    socket.once('connect', () => socket.write(JSON.stringify({ token: state.token, command }) + '\n'))
    const result = JSON.parse(await reply)
    if (!result.ok) throw new Error('面板控制请求未获批准')
    return result
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) {
      throw promptError('面板进程已退出，请重新启动 Codex 或 agentbook run。', 'PANEL_OFFLINE')
    }
    throw error
  } finally {
    socket?.destroy()
  }
}

export async function startApplicationPanel({ paths = runtimePaths(), port = PANEL_PORT } = {}) {
  await mkdir(paths.dataDir, { recursive: true, mode: 0o700 })
  const panel = await startWebPanel({
    backendForRequest: async selected => backendFor(await activeRuntimePaths(paths, selected)),
    transferPaths: selected => activeRuntimePaths(paths, selected),
    library: {
      read: () => getLibrarySettings(paths),
      invalidate: expected => invalidateLibraryViews(paths, expected),
      write: (path, version) => setLibraryRoot(paths, path, version, async bookRoot => {
        const initialized = await backendFor({ ...paths, bookRoot }, { fresh: true }).context()
        if (!initialized.ok) throw Object.assign(new Error(initialized.reason), { code: 'unwritable_path' })
      }),
      folders: path => listLibraryFolders(paths, path),
    },
    port,
    snapshotBudget: {
      read: () => getSnapshotBudget(paths),
      write: bytes => setSnapshotBudget(paths, bytes),
    },
    injectInfo: async ({ force, selected } = {}) => {
      const active = await activeRuntimePaths(paths, selected)
      const snapshot = await snapshotFor(backendFor(active), active, { force, reservedBytes: SNAPSHOT_PREAMBLE_BYTES, themeTimeoutMs: 3000 })
      const { enabled, error, projection, stats } = snapshot
      if (error || !enabled || !stats?.total) return { enabled, error, text: '', bytes: 0, omitted: 0 }
      const text = SNAPSHOT_PREAMBLE + memoryFrame([], projection)
      return { enabled, text, bytes: Buffer.byteLength(text), omitted: projection.omitted, stats }
    },
  })
  const token = randomBytes(32).toString('hex')
  const nonce = randomBytes(8).toString('hex')
  let socketName = socketPath(paths, nonce)
  let socketDir
  const filename = statePath(paths)
  const staging = `${filename}.${nonce}.tmp`
  const sockets = new Set()
  const control = createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    if (sockets.size > 16) return socket.destroy()
    void readOneLine(socket).then(line => {
      let request
      try { request = JSON.parse(line) } catch { return socket.destroy() }
      const supplied = request?.token
      if (typeof supplied !== 'string' || !TOKEN.test(supplied) ||
          !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) {
        return socket.destroy()
      }
      const status = { ok: true, pid: process.pid, origin: panel.origin }
      if (request.command === 'status') return socket.end(JSON.stringify(status) + '\n')
      if (request.command === 'open') {
        return socket.end(JSON.stringify({ ...status, url: panel.url }) + '\n')
      }
      socket.end('{"ok":false}\n')
    }).catch(() => socket.destroy())
  })
  let closing
  const close = () => closing ??= (async () => {
    // Keep the listener until ownership state is removed. A fresh process can
    // replace stale state safely after the old port has actually been released.
    const stopControl = new Promise(resolve => control.close(resolve))
    for (const socket of sockets) socket.destroy()
    try {
      const state = await readControl(paths)
      if (state.nonce === nonce) await rm(filename, { force: true })
    } catch {}
    await Promise.allSettled([stopControl, panel.close()])
    if (socketDir) await rmdir(socketDir).catch(() => {})
  })()

  try {
    if (process.platform !== 'win32' && Buffer.byteLength(socketName) > unixPathLimit) {
      socketDir = await mkdtemp(join(shortSocketRoot(), 'aurx-'))
      socketName = join(socketDir, shortSocketName)
    }
    await new Promise((resolve, reject) => {
      control.once('error', reject)
      control.listen(socketName, () => {
        control.removeListener('error', reject)
        control.on('error', error => console.error('[Aurorix] 本地控制通道：' + error.code))
        resolve()
      })
    })
    await writeFile(staging, JSON.stringify({ nonce, token, pid: process.pid, socketDir }), { mode: 0o600, flag: 'wx' })
    await rename(staging, filename)
    return { origin: panel.origin, url: panel.url, close }
  } catch (error) {
    await rm(staging, { force: true }).catch(() => {})
    await close()
    throw error
  }
}

// Each stdio session may serve the panel. An existing listener remains the
// sole owner, and a concurrent session can take over when that owner exits.
export async function ownPanelWhileConnected({ paths, port, signal, reportError }) {
  while (!signal.aborted) {
    let panel
    try {
      panel = await startApplicationPanel({ paths, port })
    } catch (error) {
      if (error.code !== 'EADDRINUSE') {
        if (!signal.aborted) reportError(error)
        return
      }
      await delay(500, undefined, { signal, ref: false }).catch(error => {
        if (error.name !== 'AbortError') throw error
      })
      continue
    }
    try {
      if (!signal.aborted) await once(signal, 'abort')
    } finally {
      await panel.close()
    }
    return
  }
}
