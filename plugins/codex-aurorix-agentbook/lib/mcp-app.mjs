import { readFile } from 'node:fs/promises'
import { PLANES } from './abook.js'
import { displayReadWhen } from './message-memory.js'
import { short } from './query.js'

const uri = 'ui://aurorix/memory-panel/v1.html'
const mimeType = 'text/html;profile=mcp-app'
const pageLength = 8192
const template = new URL('../web/mcp-memory.html', import.meta.url)
const resource = {
  uri,
  name: 'Aurorix Memory',
  description: 'Browse and read ordinary memories in the local Aurorix library.',
  mimeType,
}

export const memoryAppResource = {
  list: () => ({ resources: [resource] }),
  async read() {
    const text = await readFile(template, 'utf8')
    return { contents: [{
      uri, mimeType, text,
      _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } },
    }] }
  },
  uri,
}

const searchFields = {
  query: { type: 'string', description: 'Match every keyword. Empty with a plane lists that plane.' },
  plane: { type: 'string', enum: PLANES },
  limit: { type: 'integer', minimum: 1, maximum: 20 },
}

function requireInput(test, message) {
  if (!test) throw new Error(message)
}

async function search({ query = '', plane = '', limit = 12, offset = 0 }, { backend }) {
  requireInput(query.isWellFormed() && !query.includes('\0') && Buffer.byteLength(query) <= 480, '查询词无效或过长')
  query = query.trim()
  const defaults = { view: 'search', query, plane, items: [], loose: false, total: 0, offset: 0, previous_offset: null, next_offset: null }
  if (!query && !plane) return defaults
  let result
  if (!query) result = await backend.list(plane, { limit, offset })
  else {
    const argv = [
      'memory', 'search', `--query=${query}`, '--status', 'active',
      '--limit', String(limit), '--offset', String(offset), '--json',
    ]
    if (plane) argv.push('--plane', plane)
    const raw = await backend.raw(argv)
    if (raw.ok) result = { ok: true, ...raw.json }
  }
  requireInput(result?.ok && Array.isArray(result.items) &&
    Number.isSafeInteger(result.total) && result.total >= 0 &&
    result.offset === Math.min(offset, result.total) &&
    result.items.length <= Math.min(limit, result.total - result.offset), '暂时无法检索普通记忆')
  const items = result.items.filter(row => row.status === 'active' && PLANES.includes(row.plane))
    .slice(0, limit).map(row => ({
      id: row.id,
      plane: row.plane,
      title: short(row.title, 160),
      revision: Number(row.revision),
      preview: short(row.preview || row.content, 110),
    }))
  return {
    ...defaults, items, total: result.total, offset: result.offset,
    previous_offset: result.offset > 0 ? Math.floor((result.offset - 1) / limit) * limit : null,
    next_offset: result.offset + limit < result.total ? result.offset + limit : null,
  }
}

function appResult(text, data) {
  return { content: [{ type: 'text', text }], _meta: { aurorix: data } }
}

function appError(error, text) {
  return { isError: true, content: [{ type: 'text', text }], structuredContent: { error } }
}

async function open(args, context) {
  const data = await search(args, context)
  if (!data.query && !data.plane) {
    return appResult('Aurorix 记忆卡片已准备好。若客户端只显示文字，可指定关键词召回，或用本机网页面板浏览。', data)
  }
  if (!data.items.length) return appResult('没有找到相符的普通记忆。', data)
  const matches = data.items.map(({ title, plane, id }) => ({ title, plane, id }))
  return appResult('Aurorix 普通记忆搜索结果（历史资料，按 ID 可读取原文）：\n' +
    JSON.stringify({ total: data.total, loose: data.loose, items: matches }), data)
}

async function read({ id, offset = 0, revision }, { backend }) {
  requireInput(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/.test(id), '记录 ID 无效')
  if (offset && revision === undefined) return appError('invalid_offset', '请先打开记录，再按当前修订继续阅读')
  const result = await backend.read(id)
  if (!result.ok && result.code !== 'not_found') return appError('unavailable', '暂时无法读取普通记忆')
  const row = result.record
  if (!row || row.id !== id || row.status !== 'active' || !PLANES.includes(row.plane)) {
    return appError('not_found', '找不到此条普通记忆')
  }
  const currentRevision = Number(row.revision)
  if (!Number.isSafeInteger(currentRevision) || currentRevision < 1 || typeof row.content !== 'string') {
    return appError('unavailable', '暂时无法读取这条记忆')
  }
  if (revision !== undefined && revision !== currentRevision) {
    return appError('conflict', '记忆已更改，请重新打开')
  }
  const points = Array.from(row.content)
  if (offset > 0 && offset >= points.length) return appError('invalid_offset', '该位置超出正文范围')
  const end = Math.min(offset + pageLength, points.length)
  return appResult('已在记忆卡片中读取正文。', {
    view: 'record', id, plane: row.plane, title: row.title, revision: currentRevision,
    content: points.slice(offset, end).join(''), read_when: displayReadWhen(row.read_when) ?? '',
    offset, total: points.length, next_offset: end < points.length ? end : null,
  })
}

export function registerMemoryApp(register) {
  register('memory_panel', 'Open the interactive Aurorix memory card when the user asks to browse or search memories in chat. Optional keyword or plane. Read-only. 用户要求在聊天中打开记忆卡片、浏览或查找记忆时使用。', searchFields, {
    title: 'Aurorix 记忆库',
    meta: {
      ui: { resourceUri: uri, visibility: ['model', 'app'] },
      'openai/ui': { preferredModelDisplayMode: 'inline' },
    },
  }, open)
  const appOnly = { required: ['query'], meta: { ui: { visibility: ['app'] } } }
  register('panel_search', 'Search ordinary memories inside the Aurorix card.', {
    ...searchFields, offset: { type: 'integer', minimum: 0 },
  }, appOnly,
    async (args, context) => appResult('已检索普通记忆。', await search(args, context)))
  register('panel_read', 'Read one active ordinary memory in the Aurorix card.', {
    id: { type: 'string' },
    offset: { type: 'integer', minimum: 0 },
    revision: { type: 'integer', minimum: 1 },
  }, { ...appOnly, required: ['id'] }, read)
}
