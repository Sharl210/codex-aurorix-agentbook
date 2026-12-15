import { createHash, randomBytes } from 'node:crypto'
import { spawnSync, spawn } from 'node:child_process'
import { access, cp, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, normalize } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { backendFor, checkSnapshotBudget, readSettings, runtimePaths, snapshotBudget } from './runtime.mjs'

const project = 'codex-aurorix-agentbook'
const marketplace = 'aurorix-local'
const pluginId = project + '@' + marketplace
const server = 'aurorix'
const installFile = 'installation.json'
const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const sha256 = data => createHash('sha256').update(data).digest('hex')
const marker = '/* codex-aurorix-agentbook Android lifecycle */'
const hostHashes = new Set([
  '06d9c92fc32f7636b2c2222f03ce9c67ec603b1e045e5b8e2973d5a532a1fa87',
])
const composerBootHash = '69154119a6b327a69ec5f72486192056ca0251544b60d733c5cf57aa5798c0a7'
const composerSourceHash = 'a5632c30aec9bd5d41e36185c77744589df9c5cf2edc0c2702b943956c5671c7'

const pluginDir = dir => join(dir, 'plugins', project)
const defaultTools = () => process.platform === 'android' ? {
  node: join(homedir(), 'runtime/bin/node'),
  codex: join(homedir(), 'runtime/bin/codex'),
} : { node: process.execPath, codex: process.platform === 'win32' ? 'codex.exe' : 'codex' }

export function cliTools(env = process.env) {
  const defaults = defaultTools()
  return { node: defaults.node, codex: env.AURORIX_CODEX_BIN || defaults.codex }
}

function invokeCodex(paths, args, { optional = false } = {}) {
  const { codex } = cliTools()
  const result = spawnSync(codex, args, {
    encoding: 'utf8',
    timeout: 45000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, CODEX_HOME: paths.codexHome },
    windowsHide: true,
  })
  if (result.status !== 0 && !optional) {
    throw new Error(`Codex ${args.slice(0, 3).join(' ')} 失败：${result.error?.message || result.stderr.trim() || result.status}`)
  }
  return result
}

async function jsonFile(filename) {
  try { return JSON.parse(await readFile(filename, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function atomicWrite(file, data, mode) {
  const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp'
  try {
    await writeFile(temp, data, { flag: 'wx', mode })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

function jsonText(data) {
  return JSON.stringify(data, null, 2) + '\n'
}

async function prepare(paths) {
  await Promise.all([
    mkdir(paths.dataDir, { recursive: true, mode: 0o700 }),
    mkdir(paths.codexHome, { recursive: true, mode: 0o700 }),
  ])
}

function writeMarketplace() {
  return {
    name: marketplace,
    interface: { displayName: 'Aurorix' },
    plugins: [{
      name: project,
      source: { source: 'local', path: './plugins/' + project },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    }],
  }
}

function singleReplace(source, anchor, replacement) {
  const first = source.indexOf(anchor)
  if (first === -1 || first !== source.lastIndexOf(anchor)) {
    throw new Error('Android 宿主接入点与已验版本不一致')
  }
  return source.replace(anchor, () => replacement)
}

export function patchAndroidHost(source, moduleUrl) {
  if (!hostHashes.has(sha256(source))) {
    throw new Error('此 Android 宿主版本尚未验证，请保留原宿主并使用 agentbook run')
  }
  let patched = source
  patched = singleReplace(patched, 'let shuttingDown = false;', marker + `
let aurorixPanel;
function startAurorixPanel() {
  aurorixPanel = import(${JSON.stringify(moduleUrl)})
    .then(module => module.startAndroidHostPanel())
    .catch(error => {
      const reason = error.code === "EADDRINUSE" ? "5210 已占用" : error.code || "启动失败";
      console.warn("[Aurorix] " + reason);
    });
}
let shuttingDown = false;`)
  patched = singleReplace(patched, '    server.close(() => process.exit(0));', `    Promise.allSettled([
      new Promise(resolve => server.close(resolve)),
      Promise.resolve(aurorixPanel).then(panel => panel?.close()),
    ]).then(() => process.exit(0));`)
  patched = singleReplace(patched, '  bootExtensionHost();\n});', '  bootExtensionHost();\n  startAurorixPanel();\n});')
  const composerFile = fileURLToPath(new URL('android-composer.js', moduleUrl))
  patched = singleReplace(patched, 'const NORM_EXT_DIR = path.resolve(EXTENSION_DIR);', `
const aurorixComposerFile = ${JSON.stringify(composerFile)};
const aurorixComposerAssets = (() => {
  let boot;
  // The first readable candidate is the one served by the original CE host.
  for (const base of [WEB_DIR, path.resolve(EXTENSION_DIR, "..", "..", "web")]) {
    const file = path.join(base, "__ce_android_boot.js");
    try {
      if (fs.statSync(file).isFile()) {
        boot = fs.readFileSync(file);
        break;
      }
    } catch {}
  }
  if (!boot || crypto.createHash("sha256").update(boot).digest("hex") !== ${JSON.stringify(composerBootHash)}) {
    return null;
  }
  try {
    if (!fs.statSync(aurorixComposerFile).isFile()) return null;
    const composer = fs.readFileSync(aurorixComposerFile);
    if (crypto.createHash("sha256").update(composer).digest("hex") !== ${JSON.stringify(composerSourceHash)}) return null;
    return { boot, composer };
  } catch {
    return null;
  }
})();
const NORM_EXT_DIR = path.resolve(EXTENSION_DIR);`)
  patched = singleReplace(patched, '  return html;\n}', '  if (!isSubPanelView && aurorixComposerAssets) {\n' +
    '    html = html.replace("</head>", \'<script src="/__ce_aurorix_composer.js" defer></script></head>\');\n' +
    '  }\n  return html;\n}')
  const accountInfoAnchor = '    if (pathname === "/api/info" && req.method === "GET") {'
  patched = singleReplace(patched, accountInfoAnchor, `    if (aurorixComposerAssets && req.method === "GET" &&
        (pathname === "/__ce_aurorix_composer.js" || pathname === "/__ce_android_boot.js")) {
      const asset = pathname === "/__ce_aurorix_composer.js" ? aurorixComposerAssets.composer : aurorixComposerAssets.boot;
      res.writeHead(200, {
        "Content-Type": "text/javascript; charset=utf-8",
        "Content-Length": asset.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      return res.end(asset);
    }
    if (aurorixComposerAssets && pathname === "/api/aurorix/open" && req.method === "POST") {
      if (req.headers.origin !== "http://" + req.headers.host ||
          (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")) {
        return sendJson(res, 403, { ok: false });
      }
      const panel = await aurorixPanel;
      if (!panel || shuttingDown) return sendJson(res, 503, { ok: false });
      return sendJson(res, 200, { ok: true, url: panel.issueOpenUrl() });
    }
${accountInfoAnchor}`)
  return patched
}

async function hostPlan(paths) {
  const file = join(homedir(), 'runtime', 'host', 'codex-serve.cjs')
  const address = pathToFileURL(join(pluginDir(join(paths.dataDir, 'program')), 'lib/lifecycle.mjs')).href
  const current = await readFile(file, 'utf8')
  const backup = join(paths.dataDir, 'android-host-original.cjs')
  const previous = await jsonFile(join(paths.dataDir, installFile))
  const patchedAlready = current.includes(marker)
  const saved = previous?.androidHost
  let original = current
  if (patchedAlready) {
    if (!saved || saved.file !== file || saved.backup !== backup ||
        sha256(current) !== saved.patchedHash) {
      throw new Error('Android 宿主存在未经此安装器记录的改动')
    }
    original = await readFile(backup, 'utf8')
    if (sha256(original) !== saved.originalHash) throw new Error('Android 宿主原件校验失败')
  }
  const patched = patchAndroidHost(original, address)
  const mode = (await stat(file)).mode & 0o777
  if (!patchedAlready) await atomicWrite(backup, original, 0o600)
  if (current !== patched) await atomicWrite(file, patched, mode)
  return {
    info: { file, backup, mode, originalHash: sha256(original), patchedHash: sha256(patched) },
    undo: async () => {
      if (current === patched) return
      if (sha256(await readFile(file)) !== sha256(patched)) throw new Error('Android 宿主已被改动')
      await atomicWrite(file, current, mode)
    },
  }
}

async function restoreHost(info) {
  if (!info) return
  const current = await readFile(info.file)
  const checksum = sha256(current)
  if (checksum === info.originalHash || !current.includes(marker)) return
  if (checksum !== info.patchedHash) throw new Error('Android 宿主已被改动，请先核对宿主文件以完成卸载')
  const original = await readFile(info.backup)
  if (sha256(original) !== info.originalHash) throw new Error('Android 宿主原件校验失败')
  await atomicWrite(info.file, original, info.mode)
  return async () => {
    if (sha256(await readFile(info.file)) !== info.originalHash) throw new Error('Android 宿主已被改动')
    await atomicWrite(info.file, current, info.mode)
  }
}

async function stageProgram(paths, target) {
  const src = await realpath(packageRoot)
  const dest = pluginDir(target)
  const root = join(paths.dataDir, 'program')
  // A cached install is allowed as source for reinstall but same-version
  // replacement still reads from an independent path before any rename.
  await mkdir(join(target, '.agents/plugins'), { recursive: true, mode: 0o700 })
  await mkdir(dest, { recursive: true, mode: 0o700 })
  for (const name of ['package.json', 'LICENSE', 'icon.svg', 'lib', 'hooks', 'skills', 'locale', 'vendor', 'scripts', 'web']) {
    const source = join(src, name)
    try { await access(source) } catch (error) { if (error.code === 'ENOENT' && name === 'skills') continue; throw error }
    await cp(source, join(dest, name), { recursive: true, dereference: false })
  }
  // Codex 0.173 reads MCP from portable manifests but skips their hooks.
  // Publish both capabilities through its compatible local installation format.
  const node = cliTools().node
  const portable = await jsonFile(join(src, 'plugin.json'))
  const manifest = portable ?? await jsonFile(join(src, '.codex-plugin/plugin.json'))
  await mkdir(join(dest, '.codex-plugin'), { mode: 0o700 })
  await atomicWrite(join(dest, '.codex-plugin/plugin.json'), jsonText({
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    license: manifest.license,
    keywords: manifest.keywords,
    interface: portable ? portable.extensions['com.openai'].interface : manifest.interface,
    mcpServers: './.mcp.json',
    hooks: './hooks/hooks.json',
  }), 0o600)

  const installedMain = file => join(pluginDir(root), 'lib', file)
  // In the legacy manifest commands are executable paths and arguments are
  // argv entries for the stable MCP entry point.
  const pathEnv = { CODEX_HOME: paths.codexHome }
  if (process.env.AURORIX_DATA_DIR) pathEnv.AURORIX_DATA_DIR = paths.dataDir
  await atomicWrite(join(dest, '.mcp.json'), jsonText({
    mcpServers: {
      [server]: { command: node, args: [installedMain('mcp.mjs')], env: pathEnv },
    },
  }), 0o600)

  const hooksFile = join(dest, 'hooks', 'hooks.json')
  const hooks = await jsonFile(hooksFile)
  // Execute the hook from the cache covered by Codex's bundle trust digest.
  const unixQuote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'"
  const windowsQuote = value => "'" + value.replaceAll("'", "''") + "'"
  for (const groups of Object.values(hooks.hooks)) {
    for (const group of groups) for (const hook of group.hooks) {
      if (process.platform === 'win32') {
        const assignments = Object.entries(pathEnv).map(([key, value]) => '$env:' + key + ' = ' + windowsQuote(value))
        const invoke = '& ' + windowsQuote(node) + " (Join-Path $env:PLUGIN_ROOT 'lib/hook.mjs')"
        const script = [...assignments, invoke, 'exit $LASTEXITCODE'].join('\n')
        hook.commandWindows = 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64')
      } else {
        const assignments = Object.entries(pathEnv).map(([key, value]) => key + '=' + unixQuote(value))
        hook.command = [...assignments, unixQuote(node), '"${PLUGIN_ROOT:?}/lib/hook.mjs"'].join(' ')
      }
    }
  }
  await atomicWrite(hooksFile, jsonText(hooks), 0o600)
  await writeFile(join(target, '.agents/plugins/marketplace.json'), jsonText(writeMarketplace()), { mode: 0o600 })
}

async function probePlugin(paths, deadline = 10000) {
  const { codex } = cliTools()
  const child = spawn(codex, ['app-server', '--listen', 'stdio://'], {
    env: { ...process.env, CODEX_HOME: paths.codexHome },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  })
  return new Promise(resolve => {
    let buffer = ''
    let decided = false
    let foundTools = false
    let foundHooks = false
    const finish = result => {
      if (decided) return
      decided = true
      clearTimeout(timer)
      child.stdin.destroy()
      child.kill()
      resolve(result)
    }
    const send = item => child.stdin.write(JSON.stringify(item) + '\n')
    const timer = setTimeout(() => finish(false), deadline)
    child.on('error', () => finish(false))
    child.stdin.on('error', () => finish(false))
    child.once('exit', () => finish(false))
    child.once('spawn', () => send({ id: 0, method: 'initialize', params: {
      clientInfo: { name: 'aurorix_install_check', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    } }))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      buffer += chunk
      if (buffer.length > 2 * 1024 * 1024) return finish(false)
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        let reply
        try { reply = JSON.parse(line) } catch { continue }
        if (reply.id === 0 && reply.result) {
          send({ method: 'initialized' })
          send({ id: 1, method: 'mcpServerStatus/list', params: { serverName: server, detail: 'toolsAndAuthOnly' } })
          send({ id: 2, method: 'hooks/list', params: { cwds: [process.cwd()] } })
        }
        if (reply.id === 1) {
          foundTools = (reply.result?.data ?? []).some(entry =>
            Object.hasOwn(entry.tools ?? {}, 'aurorix_remember'))
          if (!foundTools) return finish(false)
        }
        if (reply.id === 2) {
          const events = new Set((reply.result?.data ?? []).flatMap(entry => entry.hooks ?? [])
            .filter(hook => hook.key?.startsWith(pluginId + ':'))
            .map(hook => hook.eventName))
          foundHooks = events.has('sessionStart') && events.has('userPromptSubmit')
          if (!foundHooks) return finish(false)
        }
        if (foundTools && foundHooks) return finish(true)
      }
    })
  })
}

function configureFallback(paths, root) {
  if (fallbackRegistration(paths)) throw new Error('Codex 已存在名为 aurorix 的 MCP，请先核对配置')
  const args = ['mcp', 'add', '--env', 'CODEX_HOME=' + paths.codexHome]
  if (process.env.AURORIX_DATA_DIR) args.push('--env', 'AURORIX_DATA_DIR=' + paths.dataDir)
  args.push(server, '--', cliTools().node, join(pluginDir(root), 'lib/mcp.mjs'))
  invokeCodex(paths, args)
}

function fallbackRegistration(paths) {
  const entries = JSON.parse(invokeCodex(paths, ['mcp', 'list', '--json']).stdout)
  return entries.find(item => item.name === server)
}

function marketplaceRegistration(paths) {
  const result = JSON.parse(invokeCodex(paths, ['plugin', 'marketplace', 'list', '--json']).stdout)
  return result.marketplaces.find(item => item.name === marketplace)
}

function pluginRegistration(paths) {
  const result = JSON.parse(invokeCodex(paths, ['plugin', 'list', '--marketplace', marketplace, '--json']).stdout)
  return result.installed.find(item => item.pluginId === pluginId)
}

async function removeRegistration(paths, registration) {
  if (registration === 'plugin') {
    const entry = marketplaceRegistration(paths)
    if (!entry) return
    const root = join(paths.dataDir, 'program')
    const installed = await realpath(root)
    if (await realpath(entry.root) !== installed) {
      throw new Error('同名 marketplace 已由另一安装管理，请先核对 Codex 配置')
    }
    if (pluginRegistration(paths)) invokeCodex(paths, ['plugin', 'remove', pluginId])
    invokeCodex(paths, ['plugin', 'marketplace', 'remove', marketplace])
  } else if (registration === 'fallback') {
    const entry = fallbackRegistration(paths)
    if (!entry) return
    const script = join(pluginDir(join(paths.dataDir, 'program')), 'lib/mcp.mjs')
    if (entry.transport?.args?.length !== 1 || normalize(entry.transport.args[0]) !== normalize(script)) {
      throw new Error('aurorix MCP 配置已被替换，请先核对 Codex 配置')
    }
    invokeCodex(paths, ['mcp', 'remove', server])
  }
}

async function configure(paths, root, fallback) {
  if (fallback) {
    console.error('[Aurorix] MCP 模式只提供对话工具，自动快照不可用。')
    configureFallback(paths, root)
    return 'fallback'
  }
  const existing = marketplaceRegistration(paths)
  if (existing) throw new Error('Codex 已注册同名 marketplace，请先核对配置')
  let added = false
  try {
    invokeCodex(paths, ['plugin', 'marketplace', 'add', root, '--json'])
    added = true
    invokeCodex(paths, ['plugin', 'add', pluginId, '--json'])
    if (!await probePlugin(paths)) throw new Error('Codex 未能加载 Aurorix 工具或两个快照钩子')
    return 'plugin'
  } catch (error) {
    if (added) await removeRegistration(paths, 'plugin')
    throw new Error('Aurorix 插件安装未通过检查：' + error.message.slice(0, 500), { cause: error })
  }
}

async function exists(path) {
  try { await access(path); return true } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function locked(paths, operation) {
  await prepare(paths)
  const lock = join(paths.dataDir, 'install.lock')
  try { await mkdir(lock, { mode: 0o700 }) } catch (error) {
    if (error.code === 'EEXIST') throw new Error('安装目录已锁定，另一个安装可能正在运行')
    throw error
  }
  try { return await operation() } finally { await rm(lock, { recursive: true }) }
}

export async function install(paths = runtimePaths(), { fallback = false, noHostPatch = false } = {}) {
  return locked(paths, async () => {
    const root = join(paths.dataDir, 'program')
    const previousDir = join(paths.dataDir, 'program.previous')
    const next = join(paths.dataDir, 'program.next-' + randomBytes(6).toString('hex'))
    const retired = join(paths.dataDir, 'program.retired-' + randomBytes(6).toString('hex'))
    const file = join(paths.dataDir, installFile)
    const previous = await jsonFile(file)
    const haveRoot = await exists(root)
    if (haveRoot !== Boolean(previous)) throw new Error('安装目录和安装记录不匹配，请先核对')
    if (!previous && fallbackRegistration(paths)) {
      throw new Error('Codex 已有名为 aurorix 的 MCP，请先检查现有配置')
    }
    let registration, androidHost, undoHost, changed
    try {
      await stageProgram(paths, next)
      await backendFor(paths).ensure()
      if (previous) {
        await removeRegistration(paths, previous.registration)
        await rename(root, retired)
      }
      await rename(next, root)
      changed = true
      registration = await configure(paths, root, fallback)
      if (process.platform === 'android' && !noHostPatch &&
          !process.env.AURORIX_DATA_DIR && paths.codexHome === runtimePaths().codexHome) {
        const integration = await hostPlan(paths)
        androidHost = integration.info
        undoHost = integration.undo
      } else if (previous?.androidHost) {
        undoHost = await restoreHost(previous.androidHost)
      }
      const state = { registration, ...(androidHost ? { androidHost } : {}) }
      await atomicWrite(file, jsonText(state), 0o600)
      if (previous) {
        // The new installation is committed. Keep retired if replacing a
        // previous backup fails rather than losing the last working copy.
        try {
          await rm(previousDir, { recursive: true, force: true })
          await rename(retired, previousDir)
        } catch (error) {
          console.error('[Aurorix] 前一版本保留在 ' + retired + '：' + error.message)
        }
      }
      return { ok: true, ...state, dataDir: paths.dataDir, program: root, restart: Boolean(androidHost) }
    } catch (error) {
      if (registration) await removeRegistration(paths, registration)
      const hostUndoError = undoHost ? await undoHost().then(() => null, error => error) : null
      if (changed) await rm(root, { recursive: true, force: true })
      if (await exists(retired)) {
        await rename(retired, root)
        if (previous) await configure(paths, root, previous.registration === 'fallback')
      }
      if (hostUndoError) throw new AggregateError([error, hostUndoError], '安装失败且 Android 宿主无法自动还原')
      throw error
    } finally {
      await rm(next, { recursive: true, force: true })
    }
  })
}

export async function uninstall(paths = runtimePaths()) {
  return locked(paths, async () => {
    const file = join(paths.dataDir, installFile)
    const state = await jsonFile(file)
    if (!state) return { ok: true, installed: false, bookRoot: paths.bookRoot }
    await restoreHost(state.androidHost)
    await removeRegistration(paths, state.registration)
    await rm(join(paths.dataDir, 'program'), { recursive: true, force: true })
    await rm(join(paths.dataDir, 'program.previous'), { recursive: true, force: true })
    await rm(file)
    return { ok: true, bookRoot: paths.bookRoot, restart: Boolean(state.androidHost) }
  })
}

export async function rollback(paths = runtimePaths()) {
  return locked(paths, async () => {
    const root = join(paths.dataDir, 'program')
    const previous = join(paths.dataDir, 'program.previous')
    const temp = join(paths.dataDir, 'program.rollback-' + randomBytes(6).toString('hex'))
    const file = join(paths.dataDir, installFile)
    const state = await jsonFile(file)
    if (!state || !await exists(previous)) throw new Error('没有可回滚的前一版本')
    await removeRegistration(paths, state.registration)
    await rename(root, temp)
    let switched = false
    let registration
    try {
      await rename(previous, root)
      switched = true
      registration = await configure(paths, root, state.registration === 'fallback')
      await atomicWrite(file, jsonText({ ...state, registration }), 0o600)
    } catch (error) {
      if (registration) await removeRegistration(paths, registration)
      if (switched) await rename(root, previous)
      await rename(temp, root)
      await configure(paths, root, state.registration === 'fallback')
      throw error
    }
    await rename(temp, previous).catch(error => {
      console.error('[Aurorix] 被替换的版本保留在 ' + temp + '：' + error.message)
    })
    return { ok: true, registration, bookRoot: paths.bookRoot, restart: Boolean(state.androidHost) }
  })
}

async function setSnapshotFlag(paths, key, enabled) {
  return locked(paths, async () => {
    const settings = await jsonFile(paths.configFile) ?? {}
    if (typeof settings !== 'object' || Array.isArray(settings)) throw new Error('设置文件无效')
    settings[key] = enabled
    await atomicWrite(paths.configFile, jsonText(settings), 0o600)
    return { [key]: enabled }
  })
}

export function setSnapshot(paths, enabled) {
  return setSnapshotFlag(paths, 'injectSnapshot', enabled)
}

export function setSnapshotIndex(paths, enabled) {
  return setSnapshotFlag(paths, 'includeIndex', enabled)
}

export async function getSnapshotBudget(paths) {
  const settings = await readSettings(paths)
  return snapshotBudget(settings.customSnapshotBudget ? settings.maxContextBytes : null)
}

export async function setSnapshotBudget(paths, maxContextBytes) {
  if (maxContextBytes !== null) checkSnapshotBudget(maxContextBytes)
  return locked(paths, async () => {
    const settings = await jsonFile(paths.configFile) ?? {}
    if (typeof settings !== 'object' || Array.isArray(settings)) throw new Error('设置文件无效')
    if (maxContextBytes === null) delete settings.maxContextBytes
    else settings.maxContextBytes = maxContextBytes
    await atomicWrite(paths.configFile, jsonText(settings), 0o600)
    return snapshotBudget(maxContextBytes)
  })
}

export async function inspectInstall(paths = runtimePaths(), { checkBackend = false } = {}) {
  const installed = await jsonFile(join(paths.dataDir, installFile))
  const codex = invokeCodex(paths, ['--version'], { optional: true })
  const settings = await readSettings(paths)
  const result = {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    codex: codex.status === 0 ? codex.stdout.trim() : null,
    registration: installed?.registration ?? null,
    snapshotEnabled: settings.injectSnapshot,
    snapshotIndex: settings.includeIndex,
    maxContextBytes: settings.maxContextBytes,
    bookRoot: paths.bookRoot,
  }
  if (installed?.androidHost) {
    const info = installed.androidHost
    result.androidHost = sha256(await readFile(info.file)) === info.patchedHash ? 'configured' : 'changed'
  }
  if (checkBackend) {
    const response = await backendFor(paths).raw(['version'])
    result.backend = response.ok ? response.stdout.trim() : response.reason || '后端不可用'
  }
  return result
}
