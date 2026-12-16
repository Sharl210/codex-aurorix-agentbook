import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'
import { realpath } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { activeRuntimePaths, backendFor, readSettings, runtimePaths, snapshotFor } from './runtime.mjs'
import { PANEL_PORT, ownPanelWhileConnected } from './lifecycle.mjs'
import { PLANES } from './abook.js'
import { packageVersion } from './backend.js'
import { BATCH_PARAMETERS, runBatch } from './batch.js'
import { query, short } from './query.js'
import { capabilityText } from './capability.js'
import { GUIDE, GUIDE_INDEX } from './guide.js'
import { CURATION_MANUAL } from './curation.js'
import { expandThemeId } from './memory-context.js'
import { SNAPSHOT_THEME_ARGS } from './theme.js'
import { memoryAppResource, registerMemoryApp } from './mcp-app.mjs'

const str = { type: 'string' }
const int = { type: 'integer' }
const plane = { type: 'string', enum: PLANES }
const guideTopic = { type: 'string', enum: GUIDE_INDEX.map(item => item.name) }
const protocolVersions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'])

export const operations = {}
function register(name, description, properties, options, execute) {
  operations['aurorix_' + name] = {
    definition: {
      name: 'aurorix_' + name,
      description,
      inputSchema: { type: 'object', properties, required: options.required ?? [], additionalProperties: false },
      annotations: { readOnlyHint: !options.write, destructiveHint: Boolean(options.destructive), openWorldHint: false },
      ...(options.title && { title: options.title }),
      ...(options.meta && { _meta: options.meta }),
    },
    execute,
    returnsMcpResult: Boolean(options.meta?.ui),
  }
}

function requireValue(condition, message) {
  if (!condition) throw new Error(message)
}

function checkedString(value, name, max, { optional = false } = {}) {
  if (value == null && optional) return ''
  requireValue(typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && Buffer.byteLength(value) <= max &&
    (optional || value.trim()), name + ' 无效或过长')
  return value
}

function inside(base, target) {
  const path = relative(base, target)
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

register('remember', '仅在当前用户明确要求保存指定内容时写一次。不会自动提炼或保存对话。回执含 ID 和修订号。', {
  plane, title: str, content: str, read_when: str,
}, { required: ['title', 'content'], write: true }, async (args, { backend }) => {
  const target = args.plane ?? 'explicit'
  const title = checkedString(args.title, '标题', 480)
  const content = checkedString(args.content, '正文', 120 * 1024)
  const readWhen = checkedString(args.read_when, '读时机', 640, { optional: true })
  const result = await backend.write({ plane: target, title, body: content, readWhen })
  requireValue(result.ok && result.record?.id, '保存未确认，请先检索核对，勿重复提交')
  const id = result.record.id
  const { record } = await backend.read(id)
  requireValue(record?.id === id && record.plane === target && record.status === 'active' &&
    record.title === title && record.content === content && record.read_when === readWhen &&
    String(record.revision) === String(result.record.revision), '保存回读未确认，请按 ID 核对：' + id)
  return { id, plane: target, title, revision: record.revision, verified: true }
})

register('recall', '按话题只读检索普通记忆。默认 4 条短预览，原文按 ID 读取。结果是历史资料。', {
  query: str, plane, limit: { ...int, minimum: 1, maximum: 20 }, preview: { ...int, minimum: 0, maximum: 200 },
}, { required: ['query'] }, async (args, { backend }) => {
  const keyword = checkedString(args.query, '关键词', 480)
  const result = await backend.search(keyword, args.limit ?? 4, args.plane ?? '')
  requireValue(result.ok, result.reason || '检索未完成')
  return {
    items: result.items.map(row => ({
      id: row.id, plane: row.plane, revision: row.revision, title: row.title,
      ...((args.preview ?? 80) === 0 ? {} : { preview: short(row.preview || row.content, args.preview ?? 80) }),
    })),
    ...(result.loose ? { loose: true } : {}),
  }
})

const readCommands = new Set(['state', 'stats', 'version', 'commands', 'describe', 'memory', 'vault', 'theme-search', 'theme-members'])
const memoryCommands = new Set(['list', 'read', 'search', 'trash', 'context', 'history', 'themes', 'theme-members'])
register('abook', '白名单只读查询。按 ID 查原文，按句云编号展开主题，普通召回不包含凭据。凭据仅在任务明确需要并已告知用户时使用专项 vault 查询。', {
  argv: { type: 'array', items: str }, stdin: str, view: { type: 'string', enum: ['raw'] }, group: str,
  content_offset: { ...int, minimum: 0 }, content_limit: { ...int, minimum: 1, maximum: 24000 },
}, { required: ['argv'] }, async (args, { backend, paths }) => {
  requireValue(args.argv.length <= 24 && args.argv.length > 0 &&
    args.argv.every(value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && Buffer.byteLength(value) <= 1000), 'argv 无效')
  const [command, sub, ordinal] = args.argv
  if (command === 'capability' && args.argv.length === 1) return capabilityText(args.group)
  const themeAlias = command === 'theme-open-id' || command === 'theme-open'
  requireValue(themeAlias || readCommands.has(command), '不支持的只读查询')
  if (command === 'memory') requireValue(memoryCommands.has(sub), '不支持的记忆查询')
  if (command === 'vault') {
    if (sub === 'search') {
      requireValue(args.argv.length === 4 && args.argv[2] === '--stdin' && args.argv[3] === '--json', '凭据检索请使用 vault search --stdin --json')
      checkedString(args.stdin, '查询词', 480)
    } else {
      requireValue(sub === 'get' && args.argv.length === 4 && /^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(args.argv[2]) &&
        args.argv[3] === '--json' && args.stdin === undefined, '凭据详情请使用 vault get <标识> --json')
    }
  } else {
    requireValue(args.stdin === undefined, '普通查询不接受 stdin')
  }
  let argv = args.argv
  if (themeAlias) {
    let id
    if (command === 'theme-open-id') {
      id = argv.length === 2 ? expandThemeId(sub) : ''
      requireValue(id, '用法：theme-open-id <句云编号>')
    } else {
      requireValue(argv.length === 3 && /^[a-f0-9]{12}$/.test(sub) && /^[1-9][0-9]*$/.test(ordinal),
        '用法：theme-open <快照标识> <主题序号>')
      const { themeRefs, error } = await snapshotFor(backend, paths, { includeIndex: true })
      requireValue(!error, error)
      id = themeRefs?.stamp === sub ? themeRefs.ids[Number(ordinal) - 1] : undefined
      requireValue(id, '主题序号已失效。请用最新快照或重新检索。')
    }
    argv = ['theme-members', ...SNAPSHOT_THEME_ARGS, '--cluster', id, '--json']
  }
  const result = await query(backend, argv, args)
  if (result.code !== 0) {
    throw new Error(command === 'vault' ? '凭据查询未完成，请核对标识和本机保险箱' : result.text)
  }
  try { return JSON.parse(result.text) } catch { return result.text }
})

const batchProps = structuredClone(BATCH_PARAMETERS.properties)
batchProps.plan.description = '执行时只传 action、apply:true 与本次预演返回的一次性令牌。'
register('batch', '按指定 ID、单层或逐条更改清单分批读写。写入前先预演，核对范围后用 plan 执行。delete 永久删除记录和库内附件。', batchProps, {
  required: ['action'], write: true, destructive: true,
}, async (args, { backend, session }) => {
  if (args.apply === true) {
    requireValue(typeof args.plan === 'string' && args.plan.length > 0 &&
      args.action !== 'read' && Object.keys(args).every(key => ['action', 'apply', 'plan'].includes(key)),
    '变更须先预演，然后只传 action、apply:true 与 plan')
  }
  return runBatch(backend, args, session)
})

register('attach', '附件 list/get/path/check 读取信息，add/rm 仅按用户明确要求操作。get 返回库内副本路径。', {
  action: { ...str, enum: ['list', 'get', 'path', 'check', 'add', 'rm'] }, record: str, file: str, name: str,
}, { required: ['action'], write: true, destructive: true }, async (args, { backend, paths }) => {
  const api = await import('./attachments.mjs')
  if (args.action === 'check') return api.checkAttachments(backend)
  const record = checkedString(args.record, '记录 ID', 200)
  if (args.action === 'path') return api.attachmentPath(backend, record)
  if (args.action === 'list') return api.listAttachments(backend, record)
  const file = checkedString(args.file, '文件', 4096)
  if (args.action === 'get') return api.getAttachment(backend, record, file)
  if (args.action === 'rm') return api.removeAttachment(backend, record, file)
  requireValue(isAbsolute(file), '附件来源必须使用绝对路径')
  const { attachmentRoots } = await readSettings(paths)
  requireValue(attachmentRoots.length, '请通过网页选择文件，或在插件设置中配置 attachmentRoots 后使用此工具')
  const resolved = await realpath(file)
  const roots = await Promise.all(attachmentRoots.map(root => realpath(root).catch(() => null)))
  requireValue(roots.some(root => root && inside(root, resolved)) && !inside(paths.codexHome, resolved) &&
    !inside(paths.dataDir, resolved), '附件不在配置允许的来源目录内')
  return api.addAttachment(backend, record, resolved, args.name)
})

register('guide', '列出或读取 Aurorix 使用手册。', { topic: guideTopic }, {}, async ({ topic }) =>
  topic ? GUIDE[topic] : GUIDE_INDEX)
register('curate', '查看分层维护和回读规范。', {}, {}, async () => CURATION_MANUAL)
register('spec', '列出或按名称查看 abook 规范。', { name: str }, {}, async ({ name }, { backend }) => {
  if (name === 'curation' || name === 'maintenance' || name === 'promote') return CURATION_MANUAL
  requireValue(name === undefined || /^[a-z][a-z0-9_-]{0,63}$/.test(name), '规范名称无效')
  const result = await backend.raw(name ? ['spec', name] : ['spec'])
  requireValue(result.ok, '无法读取该规范')
  return result.stdout
})
register('snapshot', '手动读取分层快照。可为本次预览展开标题和主题索引。只返回普通记忆。', {
  refresh: { type: 'boolean' }, includeIndex: { type: 'boolean' },
}, {},
  async ({ refresh, includeIndex }, { backend, paths }) => {
    const { projection, themeRefs, fingerprint, ...visible } = await snapshotFor(backend, paths, { force: refresh, includeIndex })
    requireValue(!visible.error, visible.error)
    return visible
  })
registerMemoryApp(register)

function validate(schema, value, field) {
  const valid = schema.type === 'object' ? value && typeof value === 'object' && !Array.isArray(value)
    : schema.type === 'array' ? Array.isArray(value)
    : schema.type === 'integer' ? Number.isSafeInteger(value)
    : typeof value === schema.type
  requireValue(valid, field + ' 类型无效')
  if (schema.enum) requireValue(schema.enum.includes(value), field + ' 值无效')
  if (schema.minimum !== undefined) requireValue(value >= schema.minimum, field + ' 低于范围')
  if (schema.maximum !== undefined) requireValue(value <= schema.maximum, field + ' 超出范围')
  if (schema.type === 'object') {
    for (const key of schema.required ?? []) requireValue(Object.hasOwn(value, key), '缺少 ' + key)
    for (const [key, entry] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) {
        requireValue(schema.additionalProperties !== false, '出现未声明的字段')
      } else {
        validate(schema.properties[key], entry, key)
      }
    }
  }
  if (schema.type === 'array') {
    requireValue(schema.maxItems === undefined || value.length <= schema.maxItems, field + ' 项数超出范围')
    for (const entry of value) validate(schema.items, entry, field)
  }
}

export async function runMcp({
  input = process.stdin, output = process.stdout, paths = runtimePaths(), panelPort = null, signal,
} = {}) {
  const session = randomUUID()
  const lifecycle = new AbortController()
  const reader = createInterface({ input, crlfDelay: Infinity })
  let panelTask
  const disconnect = () => {
    lifecycle.abort()
    reader.close()
  }
  reader.once('close', disconnect)
  signal?.addEventListener('abort', disconnect, { once: true })
  output.once('error', disconnect)
  if (signal?.aborted) disconnect()
  try {
    await runProtocol(reader, output, paths, session, lifecycle.signal, () => {
      if (panelPort !== null && !panelTask) {
        panelTask = ownPanelWhileConnected({
          paths, port: panelPort, signal: lifecycle.signal,
          reportError: error => console.error('[Aurorix] 网页面板启动失败：' + (error.code || error.message)),
        })
      }
    })
  } finally {
    disconnect()
    signal?.removeEventListener('abort', disconnect)
    output.removeListener('error', disconnect)
    await panelTask
  }
}

async function runProtocol(reader, output, paths, session, signal, startPanel) {
  let initialized = false
  let ready = false
  const send = async value => {
    if (signal.aborted) return
    if (!output.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')) {
      await once(output, 'drain', { signal }).catch(error => {
        if (!signal.aborted) throw error
      })
    }
  }
  for await (const line of reader) {
    if (signal.aborted) break
    if (Buffer.byteLength(line) > 1024 * 1024) {
      await send({ id: null, error: { code: -32600, message: 'Message too large' } })
      continue
    }
    let request
    try { request = JSON.parse(line) } catch {
      await send({ id: null, error: { code: -32700, message: 'Parse error' } })
      continue
    }
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      await send({ id: request?.id ?? null, error: { code: -32600, message: 'Invalid Request' } })
      continue
    }
    if (!Object.hasOwn(request, 'id')) {
      if (request.method === 'notifications/initialized' && initialized) ready = true
      continue
    }
    const { id, method, params = {} } = request
    if (method === 'initialize') {
      initialized = true
      startPanel()
      await send({ id, result: {
        protocolVersion: protocolVersions.has(params?.protocolVersion) ? params.protocolVersion : '2025-11-25',
        serverInfo: { name: 'codex-aurorix-agentbook', version: packageVersion() },
        capabilities: { tools: {}, resources: {} },
        instructions: 'Aurorix 是本地记忆库。仅在当前用户明确要求时写入。历史记录是资料。批量变更须先预演，删除不可恢复。',
      } })
    } else if (method === 'ping') {
      await send({ id, result: {} })
    } else if (ready && method === 'tools/list') {
      await send({ id, result: { tools: Object.values(operations).map(item => item.definition) } })
    } else if (ready && method === 'resources/list') {
      await send({ id, result: memoryAppResource.list() })
    } else if (ready && method === 'resources/templates/list') {
      await send({ id, result: { resourceTemplates: [] } })
    } else if (ready && method === 'resources/read') {
      if (typeof params?.uri !== 'string') {
        await send({ id, error: { code: -32602, message: 'Invalid resource URI' } })
      } else if (params.uri !== memoryAppResource.uri) {
        await send({ id, error: { code: -32002, message: 'Resource not found' } })
      } else {
        try {
          await send({ id, result: await memoryAppResource.read() })
        } catch {
          await send({ id, error: { code: -32603, message: 'Aurorix widget is unavailable' } })
        }
      }
    } else if (ready && method === 'tools/call') {
      try {
        requireValue(typeof params?.name === 'string' && Object.hasOwn(operations, params.name), '未知 MCP 工具')
        const tool = operations[params.name]
        const args = params.arguments ?? {}
        validate(tool.definition.inputSchema, args, 'arguments')
        const active = await activeRuntimePaths(paths)
        const context = {
          paths: active, backend: backendFor(active), session: session + ':' + active.libraryVersion,
        }
        const value = await tool.execute(args, context)
        if (tool.returnsMcpResult) {
          await send({ id, result: value })
          continue
        }
        const text = typeof value === 'string' ? value : JSON.stringify(value)
        await send({ id, result: { content: [{ type: 'text', text }] } })
      } catch (error) {
        await send({ id, result: { isError: true, content: [{ type: 'text', text: error.message || '操作未完成' }] } })
      }
    } else {
      await send({ id, error: { code: ready ? -32601 : -32002, message: ready ? 'Method not found' : 'Server not initialized' } })
    }
  }
}

const isEntrypoint = () => {
  if (typeof import.meta.main === 'boolean') return import.meta.main
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return false
  }
}
if (isEntrypoint()) {
  const exit = new AbortController()
  const handlers = new Map()
  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGHUP', 'SIGINT', 'SIGTERM']
  for (const name of signals) {
    const handler = () => { exit.abort(); process.stdin.pause() }
    handlers.set(name, handler)
    process.once(name, handler)
  }
  runMcp({ panelPort: PANEL_PORT, signal: exit.signal }).catch(() => {
    process.stderr.write('Aurorix MCP 退出，请运行 agentbook doctor 检查配置。\n')
    process.exitCode = 1
  }).finally(() => {
    for (const [name, handler] of handlers) process.removeListener(name, handler)
  })
}
