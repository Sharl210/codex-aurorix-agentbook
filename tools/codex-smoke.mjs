import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const bundle = resolve(process.argv[2] ?? root)
const pluginRoot = join(bundle, 'plugins/codex-aurorix-agentbook')
const agentbook = join(pluginRoot, 'scripts/agentbook.mjs')
const manifest = JSON.parse(await readFile(join(pluginRoot, 'plugin.json'), 'utf8'))
const platformTarget = {
  linux: { x64: 'x86_64-unknown-linux-musl', arm64: 'aarch64-unknown-linux-musl' },
  win32: { x64: 'x86_64-pc-windows-msvc', arm64: 'aarch64-pc-windows-msvc' },
  darwin: { x64: 'x86_64-apple-darwin', arm64: 'aarch64-apple-darwin' },
}[process.platform]?.[process.arch]
const packagedCodex = join(root, '.cache/codex-cli/node_modules/@openai',
  `codex-${process.platform}-${process.arch}`, 'vendor', platformTarget ?? 'unsupported',
  'bin', process.platform === 'win32' ? 'codex.exe' : 'codex')
const codex = process.env.AURORIX_TEST_CODEX ?? (process.platform === 'android'
  ? join(homedir(), 'runtime/bin/codex')
  : packagedCodex)
const node = process.platform === 'android' ? join(homedir(), 'runtime/bin/node') : process.execPath
const privateTmp = process.platform === 'android' ? homedir() : tmpdir()
const temporaryDir = await mkdtemp(join(privateTmp, 'agentbook-codex-smoke-'))
const env = {
  ...process.env,
  CODEX_HOME: join(temporaryDir, 'codex-home'),
  AURORIX_DATA_DIR: join(temporaryDir, 'plugin-data'),
  AURORIX_CODEX_BIN: codex,
}
delete env.ABOOK_BIN
delete env.ABOOK_ROOT

const toolNames = [
  'aurorix_abook',
  'aurorix_attach',
  'aurorix_batch',
  'aurorix_curate',
  'aurorix_guide',
  'aurorix_memory_panel',
  'aurorix_panel_read',
  'aurorix_panel_search',
  'aurorix_recall',
  'aurorix_remember',
  'aurorix_snapshot',
  'aurorix_spec',
]
const pluginId = 'codex-aurorix-agentbook@aurorix-local'

function command(executable, args) {
  const result = spawnSync(executable, args, {
    env,
    cwd: temporaryDir,
    encoding: 'utf8',
    timeout: 60_000,
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `Command failed (${args.join(' ')}): ${result.stderr}`)
  return result.stdout
}

async function inventory() {
  const child = spawn(codex, ['app-server', '--stdio'], {
    env, cwd: temporaryDir, stdio: ['pipe', 'pipe', 'inherit'],
  })
  const completed = new Promise(resolveExit => {
    child.on('error', () => resolveExit())
    child.once('close', resolveExit)
  })
  child.stdin.on('error', () => {})
  const reader = createInterface({ input: child.stdout })
  const deadline = setTimeout(() => child.kill(), 40_000)
  const send = (method, id, params) => child.stdin.write(
    JSON.stringify({ jsonrpc: '2.0', method, ...(id === undefined ? {} : { id }), params }) + '\n',
  )
  let tools
  let hooks
  let detail
  try {
    send('initialize', 1, {
      clientInfo: { name: 'aurorix-ci', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    })
    for await (const line of reader) {
      const message = JSON.parse(line)
      if (message.id === 1) {
        assert.ok(message.result, JSON.stringify(message.error))
        send('initialized', undefined, {})
        send('mcpServerStatus/list', 2, { limit: 50, detail: 'full' })
        send('hooks/list', 3, { cwds: [temporaryDir] })
        send('plugin/read', 4, { pluginName: manifest.name, marketplacePath: join(env.AURORIX_DATA_DIR, 'program/.agents/plugins/marketplace.json') })
      }
      if (message.id === 2) {
        assert.ok(message.result?.data, JSON.stringify(message.error))
        tools = message.result.data
      }
      if (message.id === 3) {
        assert.ok(message.result?.data, JSON.stringify(message.error))
        hooks = message.result.data.flatMap(entry => entry.hooks)
      }
      if (message.id === 4) {
        assert.ok(message.result?.plugin, JSON.stringify(message.error))
        detail = message.result.plugin
      }
      if (tools && hooks && detail) return { tools, hooks, detail }
    }
    throw new Error('Codex app-server closed before it returned inventory')
  } finally {
    clearTimeout(deadline)
    reader.close()
    child.stdin.end()
    const terminate = setTimeout(() => child.kill(), 3_000)
    await completed
    clearTimeout(terminate)
  }
}

try {
  await mkdir(env.CODEX_HOME)
  await writeFile(join(env.CODEX_HOME, 'config.toml'), [
    '[features]',
    'remote_plugin = false',
    'recommended_plugins = false',
    'memories = false',
    '',
  ].join('\n'))

  console.log(command(codex, ['--version']).trim())
  const installed = JSON.parse(command(node, [agentbook, 'install', '--no-host-patch']))
  assert.equal(installed.registration, 'plugin', 'Installer must register the Codex plugin')
  const catalog = JSON.parse(command(codex, ['plugin', 'list', '--marketplace', 'aurorix-local', '--json']))
  const plugin = catalog.installed.find(entry => entry.pluginId === pluginId)
  assert.equal(plugin?.version, manifest.version, 'Installed plugin version must match the bundle')
  assert.equal(plugin?.enabled, true, 'Installed plugin must be enabled')

  const { tools, hooks, detail } = await inventory()
  assert.equal(detail.description, 'http://127.0.0.1:5210')
  assert.equal(detail.summary.interface?.websiteUrl, 'http://127.0.0.1:5210')
  assert.equal(detail.summary.interface?.shortDescription, 'http://127.0.0.1:5210')
  const found = tools.filter(server => Object.values(server.tools ?? {}).some(tool => tool.name?.startsWith('aurorix_')))
  assert.equal(found.length, 1, 'Codex must discover exactly one Aurorix MCP server')
  const definitions = Object.fromEntries(Object.values(found[0].tools).map(tool => [tool.name, tool]))
  assert.deepEqual(Object.keys(definitions).sort(), toolNames)
  const uri = 'ui://aurorix/memory-panel/v1.html'
  assert.ok(found[0].resources.some(resource => resource.uri === uri && resource.mimeType === 'text/html;profile=mcp-app'))
  assert.equal(definitions.aurorix_memory_panel._meta?.ui?.resourceUri, uri)
  assert.equal(definitions.aurorix_memory_panel._meta?.['openai/ui']?.preferredModelDisplayMode, 'inline')
  for (const name of ['aurorix_panel_read', 'aurorix_panel_search']) {
    assert.deepEqual(definitions[name]._meta?.ui?.visibility, ['app'])
  }

  const aurorixHooks = hooks.filter(hook => hook.key.startsWith(pluginId + ':'))
  assert.deepEqual(aurorixHooks.map(hook => hook.eventName).sort(), ['sessionStart', 'userPromptSubmit'])

  const doctor = JSON.parse(command(node, [agentbook, 'doctor', '--check-backend']))
  assert.equal(doctor.snapshotEnabled, true, 'A new install must enable snapshots by default')
  assert.match(doctor.backend, /^abook 1\.10\.0\b/, 'Packaged abook must run in a clean profile')
  console.log(`Codex installed Aurorix ${plugin.version} and discovered twelve tools, the panel resource and two hooks. The bundled abook runs.`)
} finally {
  await rm(temporaryDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
