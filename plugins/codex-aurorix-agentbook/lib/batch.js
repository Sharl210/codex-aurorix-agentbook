// 仅处理普通记忆。删除与原生、Web 详情使用同一后端入口。
import { randomBytes } from 'node:crypto'
import { PLANES } from './abook.js'
import { displayReadWhen, messageSource, withMessageSource } from './message-memory.js'

const ACTIONS = ['read', 'update', 'move', 'delete']
const PROJECTIONS = ['ids', 'summary', 'content']
const MAX_PAGE = 20
const MAX_IDS = 500
const TTL = 10 * 60_000
const MAX_PLANS = 16
const plansByBackend = new WeakMap()

const patchSchema = {
  type: 'object', additionalProperties: false,
  properties: { title: { type: 'string' }, content: { type: 'string' }, read_when: { type: 'string' } },
}
export const BATCH_DESCRIPTION =
  '按 ids、plane 或 changes 处理普通记忆，不含保险箱。read 直接读；无关字段见 ignored_fields，无需重试。' +
  '写入只在 apply:true 时发生；给出目标就直接执行，不必先预演。不传 apply 的预演只是建议，用来先看清本页 ID 和修订号，不是执行条件。' +
  '逐条验版本，非事务，不自动重试。delete 永久删除记录及库内附件，不生成备份，不可恢复；旧版软删条目只能查阅。'
export const BATCH_PARAMETERS = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: { type: 'string', enum: [...ACTIONS] },
    ids: { type: 'array', items: { type: 'string' }, maxItems: MAX_IDS, description: '按 ID 选时填完整 ID，不能重复。' },
    plane: { type: 'string', enum: [...PLANES], description: '单层筛选；与 ID 同给时严格核对归属。' },
    limit: { type: 'integer', minimum: 1, maximum: MAX_PAGE, description: '每次只处理一页，默认 8。' },
    offset: { type: 'integer', minimum: 0, description: '从 0 起；续页取上次结果的 next_offset，应用后以应用结果为准，可能仍是 0。' },
    projection: { type: 'string', enum: [...PROJECTIONS], description: 'read：仅身份、摘要（默认）、正文。truncated 标明截短字段，全文按 ID 单读。' },
    status: { type: 'string', enum: ['active', 'deleted'], description: 'read：按层默认 active，按 ID 默认不限。' },
    set: { ...patchSchema, description: 'update：统一替换指定字段，正文为完整新值；与 changes 二选一。' },
    changes: {
      type: 'array', maxItems: MAX_IDS, description: '仅逐条更新时给 id、set 和可选的已读 revision。',
      items: { type: 'object', additionalProperties: false, required: ['id', 'set'], properties: {
        id: { type: 'string' }, revision: { type: 'integer', minimum: 1 }, set: patchSchema,
      } },
    },
    to_plane: { type: 'string', enum: [...PLANES], description: 'move 的目标层。' },
    apply: { type: 'boolean', description: '仅 true 写入；省略或 false 只预演，不写库。' },
    plan: { type: 'string', description: '可选，不是执行条件：预演返回的本页一次性令牌。只带 plan、不带目标时按那页执行；与 ids、changes、plane、set 或 to_plane 同给时以显式目标为准，plan 只记进 ignored_fields；无效也不阻塞直接执行。' },
  },
}

function check(condition, message) {
  if (!condition) throw new Error(message)
}
// 宿主只过滤 schema 未声明的字段，不知道同一工具中不同动作的参数子集。
// 在动作分派后、校验和访问后端前投影。只报告字段名，不回传被丢弃的正文。
function normalize(args, action) {
  const ignored = new Set()
  function pick(value, keys, path = '') {
    check(value && typeof value === 'object' && !Array.isArray(value), `${path || '批量参数'} 必须是对象`)
    const entries = []
    for (const [key, item] of Object.entries(value)) {
      if (keys.includes(key)) entries.push([key, item])
      else ignored.add(path + key.replace(/[\p{Cc}\p{Cf}]/gu, '�').slice(0, 64))
    }
    return Object.fromEntries(entries)
  }
  function omit(input, key, prefix = '') {
    if (Object.hasOwn(input, key)) { delete input[key]; ignored.add(prefix + key) }
  }
  function patch(value, prefix) {
    const data = pick(value, ['title', 'content', 'read_when'], prefix)
    // 标题和正文不支持清空。自动补齐的三个空字符串也不能意外清掉读时机。
    const padded = data.title === '' || data.content === ''
    for (const key of ['title', 'content']) if (data[key] === '') omit(data, key, prefix)
    if (padded && data.read_when === '') omit(data, 'read_when', prefix)
    return data
  }
  const select = ['action', 'ids', 'plane', 'limit', 'offset']
  const editing = action === 'update'
  const keys = action === 'read' ? [...select, 'status', 'projection']
    : [...select, 'apply', ...(args.apply === true ? ['plan'] : []),
      ...(editing ? ['set', 'changes'] : action === 'move' ? ['to_plane'] : [])]
  const input = pick(args, keys)
  const emptyList = a => Array.isArray(a) && !a.length
  if (action === 'read' && input.plane && (emptyList(input.ids) || input.ids?.length === 1 && input.ids[0] === '')) omit(input, 'ids')
  if (input.ids?.length && input.plane === '') omit(input, 'plane')
  if (action === 'read') {
    for (const key of ['status', 'projection']) if (input[key] === '') omit(input, key)
  }
  if (editing) {
    if (emptyList(input.changes) && input.set) omit(input, 'changes')
    if (input.set != null) input.set = patch(input.set, 'set.')
    if (Array.isArray(input.changes) && input.changes.length) {
      if (emptyList(input.ids)) omit(input, 'ids')
      if (!input.set || !Object.keys(input.set).length) omit(input, 'set')
      input.changes = input.changes.map(entry => {
        const change = pick(entry, ['id', 'revision', 'set'], 'changes[].')
        change.set = patch(change.set, 'changes[].set.')
        return change
      })
    }
  }
  return { input, ignored: [...ignored] }
}
function validId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id) && !/^\d+$/.test(id)
}
function validatePatch(patch) {
  check(patch && Object.keys(patch).length, 'set 需要有效的 title、content 或 read_when')
  for (const [key, text] of Object.entries(patch)) {
    check(typeof text === 'string' && text.isWellFormed() && !text.includes('\0'), `${key} 必须是有效文本`)
    if (key !== 'read_when') check(text.trim(), `${key} 不能为空`)
    if (key === 'title') check(!/[\r\n]/.test(text), '标题不能换行')
    if (key === 'read_when') check(!messageSource(text), '不能改写消息来源标识')
    if (key !== 'content') check(Buffer.byteLength(text) <= 16_384, `${key} 过长`)
  }
}

// 令牌只引用预演那一页的数据，不决定动作，也不是写入条件。
export function batchAction(args) {
  const action = args && Object.getOwnPropertyDescriptor(args, 'action')?.value
  check(ACTIONS.includes(action), 'action 必须是 read、update、move 或 delete')
  return action
}

function validate(args, action) {
  check(!Object.hasOwn(args, 'apply') || typeof args.apply === 'boolean', 'apply 必须是布尔值')
  if (args.apply) check(action !== 'read', 'read 不需要 apply，直接读取即可')
  const { ids, plane, changes, set, to_plane, projection = 'summary', limit = 8, offset = 0 } = args
  check(Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_PAGE, `limit 应为 1–${MAX_PAGE}`)
  check(Number.isSafeInteger(offset) && offset >= 0, 'offset 应为非负整数')
  check(plane === undefined || PLANES.includes(plane), 'plane 只能是六个普通平面之一')
  // 只带 plan 的应用没有本次目标：要改的字段已经在预演那一页里。
  // set / to_plane 本身就是 update、move 的目标，不能当无关字段放过去。
  const barePlan = args.apply === true && typeof args.plan === 'string' && args.plan !== ''
    && ids === undefined && changes === undefined && plane === undefined
    && (set === undefined || Object.keys(set ?? {}).length === 0)
    && (to_plane === undefined || to_plane === '')
  if (barePlan) {
    return { action, ids, changes, plane, status: 'active', limit, offset, set, projection, to_plane: undefined }
  }
  const untyped = (set !== undefined && Object.keys(set ?? {}).length > 0) || (to_plane !== undefined && to_plane !== '')
  check(ids !== undefined || changes !== undefined || plane !== undefined, untyped
    ? 'set 和 to_plane 要配合 ids、changes 或 plane 指明处理对象，不会只按 plan 执行'
    : args.apply === true
      ? '没有可用的 plan，也没有 ids、changes 或 plane：请给出要处理的目标，或带预演返回的 plan'
      : '请明确指定 ids、changes 或 plane，不能默认操作全库')
  check(PROJECTIONS.includes(projection), 'projection 应为 ids、summary 或 content')
  check(args.status === undefined || ['active', 'deleted'].includes(args.status), 'status 应为 active 或 deleted')
  if (action === 'move') check(PLANES.includes(to_plane) && to_plane !== plane, 'to_plane 必须是不同的普通平面')
  if (action === 'update') {
    check(Buffer.byteLength(JSON.stringify(args)) <= 512 * 1024, '更新参数超过 512 KiB，请分段预演')
    if (changes === undefined) validatePatch(set)
    else check(set === undefined && ids === undefined, 'changes 不能与 set 或 ids 并用')
  }
  const selected = changes === undefined ? ids : changes
  if (selected !== undefined) {
    check(Array.isArray(selected) && selected.length > 0 && selected.length <= MAX_IDS, `请选择 1–${MAX_IDS} 个 ID`)
    const seen = new Set()
    for (const entry of selected) {
      if (changes !== undefined) {
        validatePatch(entry.set)
        check(entry.revision === undefined || (Number.isSafeInteger(entry.revision) && entry.revision > 0), 'revision 应为正整数')
      }
      const id = changes === undefined ? entry : entry.id
      check(validId(id) && !seen.has(id), '请传不重复的完整 ID，不接受路径、纯数字或空值')
      seen.add(id)
    }
  }
  const status = action === 'read' ? args.status ?? (selected ? undefined : 'active') : 'active'
  return { action, ids, changes, plane, status, limit, offset, set, projection, to_plane }
}

// 按 JSON 转义后的字节数截，保留完整 Unicode 字符，避免单条长文吃光整批输出。
function limitText(value, bytes) {
  let text = ''
  for (const char of value) {
    bytes -= Buffer.byteLength(JSON.stringify(char)) - 2
    if (bytes < 0) break
    text += char
  }
  return text
}
function putText(item, key, value, bytes) {
  check(typeof value === 'string', `记录缺少 ${key} 文本`)
  item[key] = limitText(value, bytes)
  if (value !== item[key]) (item.truncated ??= []).push(key)
}

async function memory(backend, argv, stdin) {
  const r = await backend.raw(['memory', ...argv, '--json'], { stdin })
  if (!r.ok || !r.json || r.json.error) {
    const reason = r.json?.error?.message || r.reason || r.stderr || `后端未返回有效 JSON（${r.code}）`
    throw new Error(limitText(String(reason), 300))
  }
  return r.json
}

function identity(record, id, plane, status) {
  check(validId(id) && record?.id === id, '后端返回的记录 ID 不匹配，请用当前完整 ID')
  check(PLANES.includes(record.plane) && (!plane || record.plane === plane), '记录不在指定普通平面')
  check(['active', 'deleted'].includes(record.status) && (!status || record.status === status), '记录状态不符合请求')
  // list 和 delete 给字符串，read/update 给数字。只接受规范正整数。
  check(['string', 'number'].includes(typeof record.revision), '记录 revision 无效')
  const revision = Number(record.revision)
  check(Number.isSafeInteger(revision) && revision > 0 && String(revision) === String(record.revision), '记录 revision 无效')
  return { id, plane: record.plane, status: record.status, revision }
}

async function list(backend, plane, status, limit, offset, full) {
  const page = await memory(backend, ['list', `--plane=${plane}`, `--status=${status}`, `--limit=${limit}`, `--offset=${offset}`, ...(full ? ['--full'] : [])])
  const { total, items } = page
  check(Number.isSafeInteger(total) && total >= 0 && page.offset === Math.min(offset, total) && page.limit === limit &&
    Array.isArray(items) && items.length === Math.min(limit, total - page.offset), '后端分页不完整，请重新预演')
  return page
}

// 旧 CLI 按物理目录列，原层和墓碑都可能存软删记录；新 CLI 按逻辑平面列，
// 会与墓碑页重叠。先合并摘要，按完整 ID 去重后再分页，不能按当前页长度猜版本。
async function deletedPage(backend, { plane, offset, limit, projection }) {
  const revisions = new Map()
  const items = []
  for (const directory of [plane, 'tombstones']) {
    for (let start = 0, count; ; ) {
      const page = await list(backend, directory, 'deleted', 200, start, false)
      count ??= page.total
      check(count === page.total, '回收站有变化，请重新预演')
      for (const record of page.items) {
        if (directory === 'tombstones' && record.plane !== plane) continue
        const { id, revision } = identity(record, record.id, plane, 'deleted')
        if (revisions.has(id)) {
          check(directory === 'tombstones' && revisions.get(id) === revision, '回收站 ID 重复或修订冲突，请重新核对')
          continue
        }
        if (revisions.size >= offset && items.length < limit) {
          items.push({ id, record: projection === 'content' ? undefined : record })
        }
        revisions.set(id, revision)
      }
      start += page.items.length
      if (start >= count) break
    }
  }
  return { items, offset: Math.min(offset, revisions.size), total: revisions.size }
}

async function selectPage(backend, request) {
  const { action, plane, ids, changes, status, offset, limit, projection } = request
  if (ids || changes) {
    const selected = ids ?? changes
    const items = selected.slice(offset, offset + limit).map(entry => changes ? entry : { id: entry })
    return { items, total: selected.length, offset: Math.min(offset, selected.length) }
  }
  if (status === 'deleted') return deletedPage(backend, request)
  const full = projection === 'content' || action === 'update' || action === 'move'
  const page = await list(backend, plane, status, limit, offset, full)
  const items = page.items.map(record => ({ id: record.id, record }))
  check(items.every(item => validId(item.id)) && new Set(items.map(item => item.id)).size === items.length, '后端返回无效或重复 ID')
  return { items, offset: page.offset, total: page.total }
}

function project(record, item, projection, size) {
  if (projection === 'ids') return item
  putText(item, 'title', record.title, 192)
  if (projection === 'content') {
    putText(item, 'read_when', displayReadWhen(record.read_when ?? ''), 192)
    putText(item, 'content', record.content, Math.floor(12_000 / size))
  } else {
    putText(item, 'preview', record.preview ?? record.content ?? '', 300)
  }
  return item
}

function prepare(record, item, request, entry) {
  check(item.revision < Number.MAX_SAFE_INTEGER, '记录修订号超出安全范围')
  check(entry.revision === undefined || item.revision === entry.revision, '预演前 revision 已冲突，请重读')
  const next = { ...item, revision: item.revision + 1 }
  const patch = {}
  switch (request.action) {
    case 'move':
      check(record.source !== 'legacy_migration', '旧迁移记录不能直接跨层移动')
      check(record.plane !== request.to_plane, '已在目标平面')
      next.plane = request.to_plane
      break
    case 'delete': return { before: item, patch }
    case 'update':
      for (const [key, text] of Object.entries(entry.set ?? request.set)) {
        const value = key === 'read_when' ? withMessageSource(record.read_when, text) : text
        if (record.source === 'legacy_migration' && key === 'read_when') check(!/[\r\n]/.test(value), '旧迁移记录的读时机不能换行')
        if (record[key] !== value) patch[key] = value
      }
      break
  }
  return { before: item, next, patch }
}

function previewRow(job, title, action) {
  const item = { ...job.before, result: 'planned' }
  putText(item, 'title', title, 192)
  if (action === 'move') item.to_plane = job.next.plane
  if (action === 'update') {
    item.fields = Object.keys(job.patch)
    if (!item.fields.length) item.result = 'unchanged'
    if (job.patch.title !== undefined) putText(item, 'new_title', job.patch.title, 192)
    if (job.patch.content !== undefined) item.content_bytes = Buffer.byteLength(job.patch.content)
  }
  return item
}

function rememberPlan(backend, sessionId, data) {
  let plans = plansByBackend.get(backend)
  if (!plans) plansByBackend.set(backend, plans = new Map())
  if (plans.size >= MAX_PLANS) {
    const oldest = plans.keys().next().value
    clearTimeout(plans.get(oldest).timer)
    plans.delete(oldest)
  }
  const plan = randomBytes(16).toString('base64url')
  const expires = Date.now() + TTL
  const timer = setTimeout(() => plans.delete(plan), TTL).unref()
  plans.set(plan, { ...data, root: backend.root, sessionId, expires, timer })
  return { plan, expires_at: new Date(expires).toISOString() }
}

// 只做数据关联：后端、动作、会话、有效期对上才返回，否则当作没有这一步预演。
function getPlan(backend, sessionId, action, token) {
  const plans = plansByBackend.get(backend)
  const plan = plans?.get(token)
  if (!plan || plan.action !== action || plan.root !== backend.root || plan.sessionId !== sessionId || Date.now() >= plan.expires) return
  return plan
}

function failure(id, error, result = 'failed') {
  return { id, result, reason: limitText(String(error?.message ?? error), 300) }
}

async function commit(backend, action, { before, next, patch }, signal) {
  const { id, revision } = before
  if (action === 'delete') {
    try {
      const r = await backend.deleteMemory({ id, plane: before.plane, revision, signal })
      if (!r.ok) {
        const result = r.code === 'conflict' ? 'conflict' : ['not_found', 'unsupported'].includes(r.code) ? 'failed' : 'unknown'
        return { ...failure(id, r.reason ?? '无法核实永久删除结果', result), expected_revision: revision }
      }
      check(r.permanent && r.id === id && r.plane === before.plane, '永久删除回执不一致')
      return { id, plane: r.plane, result: 'applied', expected_revision: revision, permanent: true, attachments: r.attachments }
    } catch (error) {
      return { ...failure(id, error, 'unknown'), expected_revision: revision }
    }
  }
  const argv = [action === 'move' ? 'move-plane' : action, `--id=${id}`, `--expect-revision=${revision}`]
  if (action === 'move') argv.push(`--to-plane=${next.plane}`)
  // 用 --key=value 让以短横线开头的文字也只能是值。正文永远走 stdin。
  if (patch.title !== undefined) argv.push(`--title=${patch.title}`)
  if (patch.read_when !== undefined) argv.push(`--read-when=${patch.read_when}`)
  if (patch.content !== undefined) argv.push('--stdin')
  try {
    const written = await memory(backend, argv, patch.content)
    const ack = identity(written, id, next.plane, next.status)
    check(ack.revision === next.revision, '写入回执修订号不符')
    const record = await memory(backend, ['read', `--id=${id}`])
    const actual = identity(record, id, next.plane, next.status)
    check(actual.revision === next.revision && Object.entries(patch).every(([key, value]) => record[key] === value), '写入后回读不一致')
    return { ...actual, result: 'applied', expected_revision: revision, ...(action === 'move' ? { from_plane: before.plane } : {}) }
  } catch (error) {
    const result = /revision 冲突/.test(error.message) ? 'conflict' : 'unknown'
    return { ...failure(id, error, result), expected_revision: revision }
  }
}

async function applyPage(backend, { action, rows, offset, total, byPlane }, signal) {
  const items = []
  let uncertain = false
  for (const row of rows) {
    const job = row.job
    // 选页时就已经失败的行原样报告，不因为别的行执行而改写。
    if (!job) items.push(row.item)
    else if (uncertain || signal?.aborted) items.push({ id: job.before.id, result: 'not_attempted' })
    else if (action === 'update' && !Object.keys(job.patch).length) items.push({ ...job.before, result: 'unchanged' })
    else {
      const item = await commit(backend, action, job, signal)
      uncertain = item.result === 'unknown'
      items.push(item)
    }
  }
  const changed = items.filter(item => item.result === 'applied').length
  const failed = items.filter(item => !['applied', 'unchanged'].includes(item.result)).length
  // 记录离开来源集合时，下一页从原位置开始，否则会跳过一整页。
  const end = offset + items.length
  const next_offset = end >= total || (byPlane && failed) ? null : end - (byPlane && action !== 'update' ? changed : 0)
  const result = { ok: !failed, action, apply: true, changed, failed, offset, total, next_offset, items }
  if (failed) result.hint = '未自动回滚。先按 ID 核对冲突、未知或未尝试项，再重新选择并执行。'
  return result
}

// 取一页记录并逐条核对修订号。读直接投影；写只在内存里生成 job，不落盘。
async function buildPage(backend, request) {
  const page = await selectPage(backend, request)
  const rows = []
  for (const entry of page.items) {
    try {
      const record = entry.record ?? await memory(backend, ['read', `--id=${entry.id}`])
      const item = identity(record, entry.id, request.plane, request.status)
      if (request.action === 'read') rows.push({ item: project(record, item, request.projection, page.items.length) })
      else {
        const job = prepare(record, item, request, entry)
        rows.push({ item: previewRow(job, record.title, request.action), job })
      }
    } catch (error) {
      rows.push({ item: failure(entry.id, error) })
    }
  }
  const end = page.offset + rows.length
  return {
    action: request.action, rows, offset: page.offset, total: page.total,
    next_offset: end < page.total ? end : null, byPlane: !request.ids && !request.changes,
  }
}

// 工具宿主会给别的动作补空值，空数组、空字符串都当作没有指定目标。
// set 和 to_plane 也是目标：update 靠 set 改字段，move 靠 to_plane 定目的地。
function hasTarget(request) {
  return request.ids?.length > 0 || request.changes?.length > 0
    || (typeof request.plane === 'string' && request.plane !== '')
    || Object.keys(request.set ?? {}).length > 0
    || (typeof request.to_plane === 'string' && request.to_plane !== '')
}

/**
 * 直接执行：不传或传 false 的 apply 只读预演，apply:true 即按本次目标写入。
 * sessionId 只用于把可选 plan 对回同一后端同一会话的数据，不是权限也不是执行条件。
 */
export async function runBatch(backend, args, sessionId, { signal } = {}) {
  const action = batchAction(args)
  const { input, ignored } = normalize(structuredClone(args), action)
  check(batchAction(input) === action, '批量动作不一致')
  const request = validate(input, action)
  const reply = result => ignored.length ? { ...result, ignored_fields: ignored } : result
  if (action === 'read') {
    const page = await buildPage(backend, request)
    const failed = page.rows.filter(row => row.item.result === 'failed').length
    return reply({ ok: !failed, action, apply: false, changed: 0, failed, offset: page.offset, total: page.total, next_offset: page.next_offset, items: page.rows.map(row => row.item) })
  }
  if (input.plan) {
    const saved = getPlan(backend, sessionId, action, input.plan)
    if (saved && !hasTarget(request)) {
      // 对上原页就直接用它；从查找到消费之间没有 await，失败或结果未知也不重放。
      plansByBackend.get(backend).delete(input.plan)
      clearTimeout(saved.timer)
      for (const key of Object.keys(input)) if (!['action', 'apply', 'plan'].includes(key)) ignored.push(key)
      return reply(await applyPage(backend, saved, signal))
    }
    // 显式目标优先：plan 与目标同给时按目标执行，plan 只记进 ignored_fields，不能悄悄换掉目标。
    if (hasTarget(request)) {
      ignored.push('plan')
    } else {
      // 没给目标、plan 又对不上：过期、已用过或不属于本后端本动作本会话。
      check(false, input.apply
        ? 'plan 已过期、已用过或与当前动作、后端、会话不符；请直接给出 ids、changes 或 plane'
        : 'plan 不适用于本次预演，请给出 ids、changes 或 plane')
    }
  }
  const page = await buildPage(backend, request)
  if (input.apply) return reply(await applyPage(backend, page, signal))
  const failed = page.rows.filter(row => row.item.result === 'failed').length
  const items = page.rows.map(row => row.item)
  const result = { ok: !failed, action, apply: false, changed: 0, failed, offset: page.offset, total: page.total, next_offset: page.next_offset, items }
  if (failed) result.hint = '预演有失败项，已逐条列在本页；核对后可直接执行其余目标。'
  else if (items.some(item => item.result === 'planned')) {
    if (action === 'delete') result.hint = '仅预演，尚未删除。确认目标后直接传相同目标加 apply:true 执行，或带回本 plan；记录和库内附件将永久删除，不生成备份，不可恢复。'
    Object.assign(result, rememberPlan(backend, sessionId, { action, offset: page.offset, total: page.total, byPlane: page.byPlane, rows: page.rows }))
  }
  return reply(result)
}
