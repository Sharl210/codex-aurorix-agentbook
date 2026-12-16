#!/usr/bin/env node
import { once } from 'node:events'
import { spawn, execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { activeRuntimePaths, backendFor, runtimePaths } from '../lib/runtime.mjs'
import { panelControl, startApplicationPanel } from '../lib/lifecycle.mjs'
import { cliTools, inspectInstall, install, restoreHostInstallation, rollback, setSnapshot, setSnapshotIndex, uninstall } from '../lib/lifecycle-install.mjs'
import { exportBook, importBook } from '../lib/transfer.mjs'
import { applyZip, exportZip, previewZip } from '../lib/zip-transfer.mjs'
import { invalidateLibraryViews } from '../lib/library-settings.mjs'
import { operations } from '../lib/mcp.mjs'

const usage = `Aurorix 记忆库
  install [--mcp-fallback] | update [--mcp-fallback]
  restore-host | rollback | uninstall | doctor [--check-backend]
  run [-- <Codex 参数>] | attach <本地 Codex 客户端 PID> | open
  status | snapshot on|off | snapshot index on|off
  remember <正文> | recall <关键词>
  export --zip <文件.zip>
  import --zip <文件.zip> --mode merge|replace [--apply <预演回执>]
  export <目标目录> | import <导出目录>`

const show = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n')

async function startPanel(paths, allowConflict) {
  try {
    return await startApplicationPanel({ paths })
  } catch (error) {
    if (!allowConflict || error.code !== 'EADDRINUSE') throw error
    console.error('Aurorix 网页面板无法启动，5210 已被占用。Codex 和记忆工具仍可使用。')
  }
}

function closingOnSignals(close) {
  const handlers = new Map()
  for (const signal of process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const listener = () => { void close(signal) }
    handlers.set(signal, listener)
    process.on(signal, listener)
  }
  return () => {
    for (const [signal, listener] of handlers) process.off(signal, listener)
  }
}

async function runCodex(paths, args) {
  const panel = await startPanel(paths, true)
  const child = spawn(cliTools().codex, args, {
    stdio: 'inherit',
    env: { ...process.env, CODEX_HOME: paths.codexHome },
    windowsHide: false,
  })
  const removeHandlers = closingOnSignals(async signal => {
    // An interactive Ctrl+C also reaches Codex, which may use it to
    // interrupt a running turn without ending the application.
    if (signal === 'SIGINT' && process.stdin.isTTY) return
    child.kill(process.platform === 'win32' ? 'SIGTERM' : signal)
    await panel?.close()
  })
  try {
    const [code, signal] = await once(child, 'exit')
    process.exitCode = code ?? (signal === 'SIGTERM' ? 143 : signal === 'SIGINT' ? 130 : 1)
  } finally {
    removeHandlers()
    await panel?.close()
  }
}

async function localProcessId(pid) {
  if (process.platform === 'linux' || process.platform === 'android') {
    try {
      const proc = await readFile('/proc/' + pid + '/stat', 'utf8')
      const fields = proc.slice(proc.lastIndexOf(')') + 2).trim().split(/\s+/)
      return fields[0] === 'Z' || !fields[19] ? null : fields[19]
    } catch (error) {
      if (['ENOENT', 'ESRCH'].includes(error.code)) return null
      throw error
    }
  }
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 2000, encoding: 'utf8' }).trim() || null
  } catch (error) {
    if (error.status === 1) return null
    throw error
  }
}

async function watchLocalProcess(pid, done) {
  const start = await localProcessId(pid)
  if (start === null) throw new Error('所选进程已经退出')
  const controller = new AbortController()
  const watch = (async () => {
    try {
      for (;;) {
        await delay(300, undefined, { signal: controller.signal })
        if (await localProcessId(pid) !== start) return done()
      }
    } catch (error) {
      if (error.name !== 'AbortError') {
        console.error('无法继续监视 Codex 进程：' + error.message)
        return done()
      }
    }
  })()
  return { cancel: () => controller.abort(), watch }
}

async function watchWindowsProcess(pid, done) {
  // Hold a .NET Process handle to the selected instance. PID reuse does not
  // extend the life of the panel.
  const script = `$ErrorActionPreference = 'Stop'
$p = [System.Diagnostics.Process]::GetProcessById(${pid})
$null = $p.Handle
if ($p.HasExited) { exit 3 }
[Console]::WriteLine('ready')
$p.WaitForExit()
`
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  let ready = false
  const watch = new Promise(resolve => {
    child.on('error', () => resolve())
    child.once('exit', () => resolve())
  })
  try {
    ready = await Promise.race([
      once(child.stdout, 'data').then(([value]) => value.toString().trim() === 'ready'),
      watch.then(() => false),
      delay(5000, false, { ref: false }),
    ])
  } finally {
    if (!ready) child.kill()
  }
  if (!ready) throw new Error('无法绑定到所选 Windows 进程')
  return { cancel: () => child.kill(), watch: watch.then(done) }
}

async function attach(paths, rawPid) {
  const pid = Number(rawPid)
  if (!/^[1-9][0-9]*$/.test(rawPid || '') || !Number.isSafeInteger(pid) || pid === process.pid || pid > 2_147_483_647) {
    throw new Error('请指定当前平台 Codex 客户端的进程 PID')
  }
  let resolveDone
  const finished = new Promise(resolve => { resolveDone = resolve })
  const watcher = await (process.platform === 'win32' ? watchWindowsProcess : watchLocalProcess)(pid, resolveDone)
  let panel
  const removeHandlers = closingOnSignals(resolveDone)
  try {
    panel = await startPanel(paths, false)
    console.log('Aurorix 面板已绑定到指定进程。另开终端运行 agentbook open。')
    await finished
  } finally {
    watcher.cancel()
    removeHandlers()
    await panel?.close()
    await watcher.watch
  }
}

async function browserArgs(url) {
  if (url !== 'http://127.0.0.1:5210') {
    throw new Error('本地面板入口无效')
  }
  if (process.platform === 'win32') {
    const script = "Start-Process '" + url + "'"
    return ['powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]]
  }
  if (process.platform === 'android') return [join(homedir(), 'runtime/bin/xdg-open'), [url]]
  if (process.platform === 'darwin') return ['open', [url]]
  // WSL prefers the Windows browser at the same loopback address. wslview
  // provides a system browser bridge without changing bind addresses.
  try {
    if (/microsoft/i.test(await readFile('/proc/sys/kernel/osrelease', 'utf8'))) {
      return ['wslview', [url]]
    }
  } catch {}
  return ['xdg-open', [url]]
}

async function openPanel(paths) {
  const { url } = await panelControl(paths, 'open')
  const [program, args] = await browserArgs(url)
  let child = spawn(program, args, { stdio: 'ignore', windowsHide: true })
  let code
  try { [code] = await once(child, 'exit') } catch (error) {
    if (program !== 'wslview' || error.code !== 'ENOENT') throw new Error('系统浏览器未能打开')
    const script = "Start-Process '" + url + "'"
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { stdio: 'ignore' })
    try { [code] = await once(child, 'exit') } catch { throw new Error('请启用 WSL 的 Windows 浏览器转发，或安装 wslview') }
  }
  if (code !== 0) throw new Error('系统浏览器未能打开')
}

async function main(argv) {
  const [command = 'help', ...args] = argv
  const paths = runtimePaths()
  if (command === 'help' || command === '--help') return console.log(usage)
  if (command === 'install' || command === 'update') {
    if (args.some(arg => !['--mcp-fallback', '--no-host-patch'].includes(arg))) throw new Error('未知安装参数')
    return show(await install(paths, { fallback: args.includes('--mcp-fallback') }))
  }
  if (command === 'run') return runCodex(paths, args[0] === '--' ? args.slice(1) : args)
  if (command === 'attach') return attach(paths, args[0])
  if (command === 'open') return openPanel(paths)
  if (command === 'doctor') {
    const result = await inspectInstall(paths, { checkBackend: args.includes('--check-backend') })
    try { result.panel = (await panelControl(paths)).origin } catch (error) { result.panel = error.code || error.message }
    return show(result)
  }
  if (command === 'restore-host' && args.length === 0) return show(await restoreHostInstallation(paths))
  if (command === 'uninstall') return show(await uninstall(paths))
  if (command === 'rollback') return show(await rollback(paths))
  if (command === 'snapshot') {
    if (args.length === 1 && ['on', 'off'].includes(args[0])) return show(await setSnapshot(paths, args[0] === 'on'))
    if (args.length === 2 && args[0] === 'index' && ['on', 'off'].includes(args[1])) {
      return show(await setSnapshotIndex(paths, args[1] === 'on'))
    }
  }
  if (command === 'status') return show(await panelControl(paths))
  if (command === 'remember' || command === 'recall') {
    const text = args.join(' ')
    const title = Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 24).join('')
    const input = command === 'remember' ? { title, content: text } : { query: text }
    const active = await activeRuntimePaths(paths)
    return show(await operations['aurorix_' + command].execute(input, { backend: backendFor(active), paths: active }))
  }
  if (command === 'export' || command === 'import') {
    if (args[0] === '--zip') {
      if (typeof args[1] !== 'string' || !args[1] || args[1].startsWith('--')) {
        throw new Error('请在 --zip 后指定 ZIP 文件路径。')
      }
      const zip = resolve(args[1])
      const active = await activeRuntimePaths(paths)
      if (command === 'export') {
        if (args.length !== 2) throw new Error('用法：export --zip <文件.zip>')
        return show(await exportZip(active, zip))
      }
      const [, , modeFlag, mode, applyFlag, receipt] = args
      if (modeFlag !== '--mode' || !['merge', 'replace'].includes(mode) ||
          !(args.length === 4 || (args.length === 6 && applyFlag === '--apply'))) {
        throw new Error('用法：import --zip <文件.zip> --mode merge|replace [--apply <预演回执>]')
      }
      if (!applyFlag) return show(await previewZip(active, zip, mode))
      let started
      let result
      try {
        result = await applyZip(active, zip, mode, receipt, {
          async checkCurrent() {
            started = await invalidateLibraryViews(paths, { path: active.bookRoot, libraryVersion: active.libraryVersion })
          },
        })
      } finally {
        if (started) {
          try { await invalidateLibraryViews(paths, started) }
          catch (error) {
            if (error.code !== 'library_changed') {
              throw new Error('导入后未能刷新库版本，请核对当前库和原库备份。', { cause: error })
            }
          }
        }
      }
      return show(result)
    }
    if (args.length !== 1) throw new Error('请指定一个目录')
    return show(await (command === 'export' ? exportBook : importBook)(await activeRuntimePaths(paths), resolve(args[0])))
  }
  throw new Error('未知命令。\n' + usage)
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.code === 'EADDRINUSE' ? '5210 已被占用' : error.message)
  process.exitCode = 1
})
