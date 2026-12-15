// Model-facing query adapter. Only the backend and panel can issue arbitrary
// argv. New CLI commands and flags do not silently become model write paths.
const single = new Set(['state', 'stats', 'doctor', 'reconcile', 'commands', 'version', 'paths', 'describe', 'theme-members', 'theme-search', 'themes'])
const memory = new Set(['list', 'read', 'search', 'panel-search', 'trash', 'context', 'paths', 'history', 'themes', 'theme-members', 'grep'])
const flags = new Set(['json', 'full', 'metadata-only', 'stdin', 'regex', 'help', 'all', 'exact', 'case-sensitive'])
const options = new Set(['plane', 'id', 'query', 'field', 'status', 'limit', 'offset', 'per-page', 'page', 'algorithm', 'input', 'rank', 'neighbors', 'similarity', 'cluster', 'kind', 'tag', 'entity', 'sort', 'since', 'until'])
const fail = text => ({ code: 2, text })
const denied = '仅支持只读查询。保存用 aurorix_remember；维护用 aurorix_batch；其他操作请使用面板。'

function allowed(argv) {
  const [cmd, sub] = argv
  const n = cmd === 'memory' ? (memory.has(sub) ? 2 : 0)
    : cmd === 'vault' ? (['ls', 'get', 'search'].includes(sub) ? 2 : 0)
      : single.has(cmd) ? 1 : 0
  if (!n) return false
  let i = n
  if (cmd === 'describe' || (cmd === 'vault' && sub === 'get')) {
    if (!argv[i] || argv[i].startsWith('-')) return false
    i++
  }
  for (; i < argv.length; i++) {
    const match = /^--([a-z-]+)(=.*)?$/s.exec(argv[i])
    if (!match) return false
    if (flags.has(match[1]) && !match[2]) continue
    if (!options.has(match[1])) return false
    if (!match[2] && (argv[++i] === undefined || argv[i].startsWith('-'))) return false
  }
  return true
}

export function short(value, n) {
  if (n === 0) return ''
  const points = Array.from(String(value ?? '').replace(/\s+/g, ' ').trim())
  return points.length > n ? points.slice(0, n).join('') + '…' : points.join('')
}

function project(row, full, args) {
  const { id, plane, revision, status, title, read_when, content } = row
  const item = { id, plane, revision, title }
  if (status && status !== 'active') item.status = status
  if (full) {
    if (read_when) item.read_when = read_when
    if (typeof content !== 'string') throw new Error('后端没有返回正文')
    const start = args.content_offset ?? 0, limit = args.content_limit ?? 8192
    const points = Array.from(content)
    // 偏移越过正文末尾时返回空段和总数，让调用方能自己判断"已经读完了"，
    // 而不是把它当成参数错误反复重试。
    const from = Math.min(start, points.length)
    item.content = points.slice(from, from + limit).join('')
    if (from || points.length > limit) {
      item.content_offset = start
      item.content_total = points.length
      item.next_content_offset = from + limit < points.length ? from + limit : null
    }
  } else if (row.preview || content) item.preview = short(row.preview ?? content, 80)
  return item
}

export async function query(backend, argv, args) {
  if (!argv.length) return fail('argv 不能为空')
  if (argv.some(a => /^(?:--root|-r)(?:=|$)/.test(a))) return fail('不要自带 --root：库根由插件固定')
  if (!allowed(argv)) return fail(denied)
  const [cmd, sub] = argv
  const one = cmd === 'memory' && sub === 'read' && !argv.some(a => /^--field(?:=|$)/.test(a))
  const page = cmd === 'memory' && ['search', 'list', 'trash'].includes(sub)
  const compact = args.view !== 'raw' && (one || page)
  // 分段参数只对单条精简视图有含义。别的命令带着它（包括照 schema 默认值
  // 填的 0 和 8192）一律忽略，不能因此让整次调用失败——模型会照着默认值发，
  // 失败一次就换个写法重试，最后陷进失败循环。
  const slice = one && compact
  if (slice) {
    const start = args.content_offset, limit = args.content_limit
    if (start != null && (!Number.isSafeInteger(start) || start < 0)) {
      return fail(`content_offset 需为不小于 0 的整数，收到 ${JSON.stringify(start)}；省略即从 0 起。`)
    }
    if (limit != null && (!Number.isSafeInteger(limit) || limit < 1 || limit > 24000)) {
      return fail(`content_limit 需为 1–24000 的整数，收到 ${JSON.stringify(limit)}；省略即 8192。`)
    }
  }
  args = slice ? args : { ...args, content_offset: undefined, content_limit: undefined }
  argv = [...argv]
  if (compact && !argv.includes('--json')) argv.push('--json')
  if (compact && page && !argv.some(a => /^--(?:limit|per-page)(=|$)/.test(a))) argv.push('--limit', '8')
  const result = await backend.raw(argv, { stdin: args.stdin })
  const code = Number.isInteger(result.code) ? result.code : result.ok ? 0 : 2
  let text = String(result.stdout || result.stderr || result.reason || '(无输出)')
  if (result.ok && compact) {
    try {
      const data = result.json
      if (one) {
        // 分段参数只喂给单条详情：分页分支固定用整段预览长度，不接调用方的值。
        text = JSON.stringify(project(data, true, slice ? args : {}))
      }
      else {
        const { total, offset } = data
        if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(offset) || offset < 0 || offset > total ||
          !Array.isArray(data.items) || (!data.items.length && offset < total) || offset + data.items.length > total) {
          return fail('后端分页信息不完整，请核对插件内置后端。')
        }
        const items = data.items.map(row => project(row, argv.includes('--full'), { content_limit: 8192 }))
        text = JSON.stringify({ total, offset, items, ...(offset + items.length < total ? { next_offset: offset + items.length } : {}) })
      }
    } catch (error) { return fail(`无法生成精简结果：${error.message}。可用 view:raw。`) }
  }
  if (Buffer.byteLength(text) > 200 * 1024) {
    const advice = one ? '去掉 view:raw，用 content_offset、content_limit 分段读取正文。' : '减少 --limit 或收窄查询。'
    return { code: code || 4, text: `命令退出码 ${code}；输出超过 200KB，未交付。${advice}` }
  }
  return { code, text }
}
