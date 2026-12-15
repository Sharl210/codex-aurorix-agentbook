import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const marketplace = resolve(process.argv[2] ?? root)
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
const privateTmp = process.platform === 'android' ? homedir() : tmpdir()
const temporaryDir = await mkdtemp(join(privateTmp, 'agentbook-codex-smoke-'))
const env = {
  ...process.env,
  CODEX_HOME: join(temporaryDir, 'codex-home'),
  AURORIX_DATA_DIR: join(temporaryDir, 'plugin-data'),
}
const config = ['--disable', 'remote_plugin', '--disable', 'recommended_plugins', '--disable', 'memories']

function command(args) {
  const result = spawnSync(codex, [...config, ...args], {
    env,
    cwd: temporaryDir,
    encoding: 'utf8',
    timeout: 40_000,
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `Codex CLI failed (${args.join(' ')}): ${result.stderr}`)
  return result.stdout
}

async function inventory() {
  const child = spawn(codex, [...config, 'app-server', '--stdio'], {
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
        send('mcpServerStatus/list', 2, { limit: 50, detail: 'toolsAndAuthOnly' })
      }
      if (message.id === 2) {
        assert.ok(message.result?.data, JSON.stringify(message.error))
        return message.result.data
      }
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
  console.log(command(['--version']).trim())
  command(['plugin', 'marketplace', 'add', marketplace])
  command(['plugin', 'add', 'codex-aurorix-agentbook@aurorix-local'])
  const servers = await inventory()
  const found = servers.filter(server =>
    Object.values(server.tools ?? {}).some(tool => tool.name === 'aurorix_recall') ||
    Object.hasOwn(server.tools ?? {}, 'aurorix_recall'))
  assert.equal(found.length, 1, JSON.stringify(servers.map(({ name, toolsError, tools }) =>
    ({ name, toolsError, toolNames: Object.keys(tools ?? {}) }))))
  for (const tool of ['aurorix_recall', 'aurorix_remember', 'aurorix_batch', 'aurorix_snapshot']) {
    assert.ok(Object.hasOwn(found[0].tools, tool) ||
      Object.values(found[0].tools).some(definition => definition.name === tool), tool)
  }
  console.log(`Codex installed the marketplace plugin and discovered ${Object.keys(found[0].tools).length} tools`)
} finally {
  await rm(temporaryDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
