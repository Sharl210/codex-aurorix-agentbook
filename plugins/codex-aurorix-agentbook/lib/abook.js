// 记忆库后端：通过 abook 读取结构化结果；永久删除使用同一份库锁与记录身份。
// 不用 shell，不拼字符串；正文走 stdin，避免任何引号或换行被当成参数。
import { spawn } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { permanentDelete } from './permanent-delete.js'

const vaultVersionKey = randomBytes(32)
const vaultVersion = ({ ident, purpose, body }) => createHmac('sha256', vaultVersionKey)
  .update(JSON.stringify([ident, purpose, body])).digest('base64url')
const vaultOperations = new Map()
const messageOperations = new Map()
function serializeOperation(map, key, operation) {
  const next = (map.get(key) ?? Promise.resolve()).catch(() => {}).then(operation)
  map.set(key, next)
  return next.finally(() => { if (map.get(key) === next) map.delete(key) })
}
function serializeVault(root, operation) {
  return serializeOperation(vaultOperations, root, operation)
}
function serializeMessage(root, sourceKey, operation) {
  return serializeOperation(messageOperations, `${root}\0${sourceKey}`, operation)
}
import { existsSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { ensureBackend, ensureLibrary } from './backend.js'
import { join } from 'node:path'
import { messageSource, withMessageSource } from './message-memory.js'

const TIMEOUT_MS = 20_000
const MAX_OUTPUT = 8 * 1024 * 1024

/**
 * 测试与自定路径用的显式覆盖。生产路径不查 PATH、也不查系统里已有的 abook：
 * 二进制只归插件所有，避免用到另一份版本对不上的二进制——那样传参契约会错位。
 */
export function locate() {
  const explicit = process.env.ABOOK_BIN
  if (typeof explicit !== 'string' || explicit === '') return undefined
  try {
    return existsSync(explicit) ? explicit : undefined
  } catch {
    return undefined
  }
}

/**
 * 跑一条 abook 命令。`input` 写进 stdin（正文用）。
 * 返回 { ok, code, json, stdout, stderr }；ok 只表示退出码为 0。
 */
function run(bin, args, input, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve) => {
    let child
    try { child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] }) }
    catch (error) {
      resolve({ ok: false, code: 'spawn', stdout: '', stderr: String(error.message), json: undefined })
      return
    }
    const out = []
    const err = []
    let bytes = 0
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish({ ok: false, code: 'timeout', stdout: '', stderr: `abook ${Math.round(timeoutMs / 1000)} 秒没有返回`, json: undefined })
    }, timeoutMs)

    const collect = (target) => (chunk) => {
      if (settled) return
      bytes += chunk.length
      if (bytes > MAX_OUTPUT) {
        try { child.kill('SIGKILL') } catch {}
        finish({ ok: false, code: 'too-large', stdout: '', stderr: '输出超过 8 MB', json: undefined })
        return
      }
      target.push(chunk)
    }
    child.stdout.on('data', collect(out))
    child.stderr.on('data', collect(err))
    // 子进程提前退出时 stdin 可能报 EPIPE；以退出码和 stderr 为准。
    child.stdin.on('error', () => {})
    child.on('error', (error) => finish({ ok: false, code: 'spawn', stdout: '', stderr: String(error?.message ?? error), json: undefined }))
    child.on('close', (code) => {
      if (settled) return
      const stdout = Buffer.concat(out).toString('utf8')
      const stderr = Buffer.concat(err).toString('utf8')
      let json
      if (stdout.trim() !== '') {
        try { json = JSON.parse(stdout) } catch {}
      }
      finish({ ok: code === 0, code, stdout, stderr, json })
    })

    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

/** 六个平面的名字与顺序，和 abook 的口径一致。 */
export const PLANES = ['soul', 'rules', 'profile', 'explicit', 'long_term', 'episodic']

export const PLANE_LABELS = {
  soul: { zh: '自身原则', en: 'Soul' },
  rules: { zh: '硬规则', en: 'Rules' },
  profile: { zh: '用户画像', en: 'Profile' },
  explicit: { zh: '明确要点', en: 'Explicit' },
  long_term: { zh: '长期事实', en: 'Long term' },
  episodic: { zh: '事件记录', en: 'Episodic' },
}

/**
 * 保险箱系命令（`abook vault ...`）把结果包一层信封再返回：
 * `{ ok, exit, changed, output: [一行行 JSON 文本] }`。
 * 六平面命令（`abook memory ...`）直接给原始对象。这里只按形状判断，不按命令名猜。
 */
function unwrap(json) {
  if (json === null || typeof json !== 'object') return json
  if (!Array.isArray(json.output)) return json
  const text = json.output.join('\n').trim()
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** 失败原因：优先用 abook 自己的 error.message，其次 stderr 第一行，最后退码。 */
function reasonOf(r) {
  const j = r.json
  if (j !== null && typeof j === 'object' && j.error !== null && typeof j.error === 'object' && typeof j.error.message === 'string') {
    return j.error.message
  }
  const line = String(r.stderr ?? '').trim().split('\n')[0]
  return line === '' ? `退出码 ${r.code}` : line
}

const text = (value) => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value))

/** 检索词拆项：空格/逗号都算分隔，中文不加空格时保持整句。 */
function splitTerms(query) {
  return String(query ?? '')
    .split(/[\s,，、]+/)
    .map((x) => x.trim())
    .filter((x) => x !== '' && x.length <= 40)
}

// 中英文挨着输入时，abook 会把拼在一起的词当成连续字串。
// 只补汉字和拉丁字母之间的词边界；保留中文词和英文标识符内部的写法。
function spacedMixedQuery(query) {
  return query.replace(/[Ａ-Ｚａ-ｚ０-９]/g, (char) => char.normalize('NFKC'))
    .replace(/(\p{Script=Han})(?=\p{Script=Latin})|(\p{Script=Latin})(?=\p{Script=Han})/gu, '$1$2 ')
}

/** 词面里可能有正则元字符（如 `dsh-aurorix-agentbook`、`v1.6.0`），转义后再拼 OR。 */
function escapeRegex(word) {
  return String(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\|/g, '\\|')
}

export function createBackend(options = {}) {
  const explicit = typeof options === 'string' ? options : (options.configured ?? options.bin ?? '')
  const root = typeof options === 'object' && typeof options.root === 'string' && options.root !== ''
    ? options.root
    : join(homedir(), 'AgentsBook')
  const home = typeof options === 'object' ? options.home : undefined
  const version = typeof options === 'object' ? options.version : undefined

  // 首次调用时从包内解出对应平台的后端。
  let bin = explicit !== '' ? explicit : undefined
  let installing

  // 优先级：显式配置 > 测试环境指定的二进制 > 插件自己的离线后端。
  function ensureBin() {
    if (typeof bin === 'string' && bin !== '' && existsSync(bin)) return Promise.resolve(bin)
    if (installing !== undefined) return installing
    installing = (async () => {
      if (explicit !== '') return (bin = (await ensureBackend({ configured: explicit })).bin)
      const legacy = options.pinned === true ? undefined : locate()
      if (legacy !== undefined) return (bin = legacy)
      // 其余全部交给 ensureBackend：它只从包内取，不联网、不碰系统。
      const r = await ensureBackend({ configured: '', home, version })
      return (bin = r.bin)
    })().finally(() => { installing = undefined })
    return installing
  }

  // 每次调用都带上 --root：库根显式固定，不依赖引擎进程的 cwd 或环境变量。
  // 库骨架只检查一次：装了插件但本机没有库时，这里把它建出来。
  let libReady
  function ensureLib() {
    if (options.requireExistingLibrary === true) {
      const marker = join(root, 'abook.memory.layout.v1')
      return lstat(marker).then(metadata => {
        if (!metadata.isFile()) throw new Error()
      }).catch(() => {
        throw Object.assign(new Error('当前记忆库目录不可用。请检查磁盘或重新选择目录。'), { code: 'library_unavailable' })
      })
    }
    if (libReady === undefined) {
      if (options.pinned === true) {
        libReady = ensureBin().then(async binary => {
          const result = await run(binary, ['memory', 'init', '--json', '--root', root])
          if (!result.ok) throw new Error(reasonOf(result))
        }).catch(error => { libReady = undefined; throw error })
      } else {
        libReady = Promise.resolve(ensureLibrary(root))
      }
    }
    return libReady
  }

  async function call(args, input) {
    let b
    try {
      b = await ensureBin()
      await ensureLib()
    } catch (err) {
      // 后端装不上不该让整个插件崩：返回一条可读的失败，界面层照常显示提示。
      return { ok: false, code: err?.code ?? 'backend-unavailable', stdout: '', stderr: err?.message ?? String(err), json: undefined }
    }
    return run(b, root === '' ? args : [...args, '--root', root], input)
  }

  return {
    get bin() {
      return bin
    },
    get root() {
      return root
    },
    get home() {
      return typeof home === 'string' && home !== '' ? home : (process.env.DSH_HOME || join(homedir(), '.dsh'))
    },
    ensure: ensureBin,

    /** 各平面条数与总数；credentials=vault 表示凭据平面由独立保险箱承载。 */
    async context() {
      const r = await call(['memory', 'context', '--json'])
      if (!r.ok || r.json === undefined) return { ok: false, reason: reasonOf(r) }
      const planes = r.json.planes ?? {}
      return { ok: true, total: Number(r.json.total) || 0, planes, hasCredentialPlane: r.json.credentials === 'vault' }
    },

    /**
     * 检索：返回命中列表。查询回空是正常结果，不是失败。
     *
     * `memory search` 把多个词按 AND 算。原词零命中且中英文相连或用了全角字母数字时，
     * 按正常词边界再查一次，仍须匹配所有词，不把「真机装apk」放宽成只匹配「apk」。
     * 其余查询保留原有的 AND → OR 逻辑；loose 只标记实际加入 OR 结果的情况。
     */
    async search(query, limit = 8, plane = '') {
      const raw = String(query ?? '').trim()
      if (raw === '') return { ok: true, total: 0, items: [], loose: false }
      if (plane && !PLANES.includes(plane)) return { ok: false, reason: '请选择普通记忆分层' }
      const scope = plane ? ['--plane', plane] : []
      const searchAllTerms = (q) => call(['memory', 'search', `--query=${q}`, ...scope, '--limit', String(limit), '--json'])
      const strict = await searchAllTerms(raw)
      if (!strict.ok || strict.json === undefined) return { ok: false, reason: reasonOf(strict) }
      const strictItems = Array.isArray(strict.json.items) ? strict.json.items : []
      const strictTotal = Number(strict.json.total) || strictItems.length

      if (strictTotal === 0) {
        const spaced = spacedMixedQuery(raw)
        if (spaced !== raw) {
          const mixed = await searchAllTerms(spaced)
          if (!mixed.ok || mixed.json === undefined) return { ok: false, reason: reasonOf(mixed) }
          const items = Array.isArray(mixed.json.items) ? mixed.json.items : []
          const total = Number(mixed.json.total) || items.length
          if (total > 0) return { ok: true, total, items, loose: false }
        }
      }

      const terms = splitTerms(raw)
      // 单个词没有 AND/OR 之分；已经查得够多也没必要补。
      if (plane || terms.length < 2 || strictTotal >= limit) {
        return { ok: true, total: strictTotal, items: strictItems, loose: false }
      }

      const loose = await call(['search', '--regex', terms.map(escapeRegex).join('|'), '--limit', String(limit), '--json'])
      if (!loose.ok || loose.json === undefined) {
        // 兜底失败不影响主结果：AND 的命中照常返回，只标成没用上兜底。
        return { ok: true, total: strictTotal, items: strictItems, loose: false }
      }
      const looseItems = Array.isArray(loose.json.items) ? loose.json.items : []
      const looseTotal = Number(loose.json.total) || looseItems.length
      if (looseTotal <= strictTotal) {
        return { ok: true, total: strictTotal, items: strictItems, loose: false }
      }
      // 合并去重：AND 的命中排前面，OR 多出来的按后端顺序接在后面。
      const seen = new Set(strictItems.map((x) => String(x.id ?? '')))
      const merged = [...strictItems]
      for (const item of looseItems) {
        const id = String(item.id ?? '')
        if (seen.has(id)) continue
        seen.add(id)
        merged.push(item)
        if (merged.length >= limit) break
      }
      return { ok: true, total: looseTotal, items: merged, loose: true }
    },

    /** 取单条正文。 */
    async read(id) {
      const r = await call(['memory', 'read', `--id=${id}`, '--json'])
      if (!r.ok || r.json === undefined) return { ok: false, code: r.code === 3 ? 'not_found' : 'unsupported', reason: reasonOf(r) }
      return { ok: true, record: r.json }
    },

    /**
     * 通用执行：跑任意 abook 子命令，argv 直传、不经 shell。
     * 维护动作（doctor/repair/reconcile/export…）都走这里，插件不必逐个包。
     * 拒绝调用方自带 --root：库根由插件配置固定，不允许被单次调用改掉。
     */
    async raw(argv, options = {}) {
      if (!Array.isArray(argv) || argv.length === 0) return { ok: false, reason: 'argv 不能为空' }
      const args = argv.map((x) => String(x))
      if (args.some((arg) => arg === '--root' || arg === '-r' || arg.startsWith('--root=') || arg.startsWith('-r='))) {
        return { ok: false, reason: '不要自带 --root：库根由插件配置固定' }
      }
      let b
      try {
        b = await ensureBin()
        await ensureLib()
      } catch (err) {
        return { ok: false, reason: String(err?.message ?? err) }
      }
      const r = await run(b, root === '' ? args : [...args, '--root', root], options.stdin, options.timeoutMs ?? 60_000)
      return {
        ok: r.ok,
        code: r.code,
        stdout: r.stdout,
        stderr: r.stderr,
        ...(r.json === undefined ? {} : { json: r.json }),
      }
    },

    /** 不给 limit 就遍历到 total。单次 CLI 页最多 500，不能用请求量推断末页。 */
    async list(plane, options = {}) {
      if (!PLANES.includes(plane)) return { ok: false, reason: '分层无效' }
      const offset = Number(options.offset ?? 0)
      const limit = Number(options.limit == null || options.limit === 0 ? Number.MAX_SAFE_INTEGER : options.limit)
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
        return { ok: false, reason: '分页参数无效' }
      }
      const items = [], ids = new Set()
      let total, size = options.full ? 50 : 500
      const drift = () => ({ ok: false, code: 'conflict', reason: '列表在翻页中发生变化，请刷新' })
      do {
        const cursor = offset + items.length
        const take = Math.min(size, limit - items.length)
        const args = ['memory', 'list', '--plane', plane, '--limit', String(take), '--offset', String(cursor), '--json']
        if (options.full === true) args.push('--full')
        const r = await call(args)
        if (r.code === 'too-large' && take > 1) { size = Math.floor(take / 2); continue }
        if (!r.ok || r.json === undefined) return { ok: false, reason: reasonOf(r) }
        const page = r.json
        if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.total) || page.total < 0 || page.items.length > take) {
          return { ok: false, reason: '后端返回的列表格式错误' }
        }
        if (total !== undefined && total !== page.total) return drift()
        total = page.total
        if (Number(page.offset) !== Math.min(cursor, total) || page.items.length > Math.max(0, total - cursor)
          || (!page.items.length && cursor < total)) return drift()
        for (const item of page.items) {
          if (!item?.id || ids.has(item.id) || item.plane !== plane || item.status === 'deleted') return drift()
          ids.add(item.id)
          items.push(item)
        }
      } while (total === undefined || (items.length < limit && offset + items.length < total))
      return { ok: true, items, total, offset: Math.min(offset, total), limit: limit === Number.MAX_SAFE_INTEGER ? items.length : limit }
    },

    /** 写入一条。正文走 stdin，标题与 read_when 走参数。 */
    async write({ plane, title, body, readWhen }) {
      const args = ['memory', 'write', '--plane', plane, `--title=${title}`, '--body-file', '-', '--json']
      if (typeof readWhen === 'string' && readWhen.trim() !== '') args.push(`--read-when=${readWhen}`)
      const r = await call(args, body)
      if (!r.ok || r.json === undefined) return { ok: false, reason: reasonOf(r) }
      return { ok: true, record: r.json }
    },

    /** 改已有记录：标题、正文、读时机。带上读到的 revision，别人抢先改了就不会被静默覆盖。 */
    async update({ id, title, body, readWhen, revision }) {
      if (!/^[1-9]\d*$/.test(String(revision)) || !Number.isSafeInteger(Number(revision))) {
        return { ok: false, code: 'conflict', reason: '请重新打开这条记忆后再修改' }
      }
      const args = ['memory', 'update', `--id=${id}`, '--expect-revision', String(revision)]
      if (typeof title === 'string' && title !== '') args.push(`--title=${title}`)
      if (typeof body === 'string') args.push('--body-file', '-')
      if (typeof readWhen === 'string') {
        const before = await this.read(id)
        if (!before.ok) return before
        const current = before.record
        if (messageSource(current.read_when)) {
          readWhen = withMessageSource(current.read_when, messageSource(readWhen) ? readWhen.split('\n').slice(1).join('\n') : readWhen)
        }
        args.push(`--read-when=${readWhen}`)
      }
      args.push('--json')
      const r = await call(args, typeof body === 'string' ? body : undefined)
      if (!r.ok || r.json === undefined) {
        const reason = reasonOf(r)
        return { ok: false, reason, code: /revision 冲突/.test(reason) ? 'conflict' : r.code === 3 ? 'not_found' : 'unsupported' }
      }
      return { ok: true, record: r.json }
    },

    /** 按 UI 写入的来源标识找回这条消息对应的 explicit 记录。 */
    async messageMemories(sourceKey) {
      if (typeof sourceKey !== 'string' || !/^dshgo-message-v1-[a-f0-9]{32}$/.test(sourceKey)) return { ok: false, reason: '消息标识无效' }
      const r = await call(['memory', 'search', '--query', sourceKey, '--field', 'read-when', '--limit', '20', '--full', '--json'])
      if (!r.ok || r.json === undefined) return { ok: false, reason: reasonOf(r) }
      const items = r.json.items
      if (!Array.isArray(items) || Number(r.json.total) > items.length) return { ok: false, reason: '来源不唯一，请在记忆库核实' }
      return { ok: true, items: items.filter((record) => record?.read_when?.split('\n', 1)[0] === sourceKey && record.status !== 'deleted') }
    },

    async saveMessageMemory(sourceKey, draft) {
      return serializeMessage(root, sourceKey, async () => {
        const found = await this.messageMemories(sourceKey)
        if (!found.ok) return found
        if (found.items.length) return { ok: true, already: true }
        const content = await draft()
        if (!content.ok) return content
        return this.write({ plane: 'explicit', title: content.title, body: content.body, readWhen: sourceKey })
      })
    },

    async deleteMessageMemory(sourceKey) {
      if (typeof sourceKey !== 'string' || !/^dshgo-message-v1-[a-f0-9]{32}$/.test(sourceKey)) return { ok: false, code: 'not_found', reason: '消息标识无效' }
      return serializeMessage(root, sourceKey, async () => {
        const found = await this.messageMemories(sourceKey)
        if (!found.ok) return { ok: false, code: 'unsupported', reason: found.reason }
        if (found.items.length === 0) return { ok: false, code: 'not_found', reason: '这条消息没有已保存的记忆' }
        const [record] = found.items
        if (found.items.length !== 1 || record.plane !== 'explicit' || record.merged_from?.length || record.merged_into
            || record.relations?.some?.(rel => /merge/i.test(rel?.kind))) {
          return { ok: false, code: 'conflict', reason: '这条消息关联的记忆已迁移、合并或不唯一，请到记忆库核实后删除' }
        }
        const result = await this.deleteMemory({ id: record.id, plane: 'explicit', revision: Number(record.revision) })
        return result.ok ? { ok: true, deleted: 1 } : result
      })
    },

    /** 各入口共用同一条按修订号永久删除、回读的路径。 */
    async deleteMemory({ id, revision, plane, signal }) {
      return permanentDelete({ root, call, planes: PLANES }, { id, revision, plane, signal })
    },

    async remove(id, revision) {
      return this.deleteMemory({ id, revision })
    },

    async panelSearch(query, limit = 20, offset = 0) {
      const r = await call(['memory', 'panel-search', `--query=${query}`, '--per-page', String(limit), '--offset', String(offset), '--json'])
      if (!r.ok) return { ok: false, reason: reasonOf(r) }
      const data = r.json
      if (data?.format !== 'abook.memory.panel-search.v1' || !Array.isArray(data.items)) {
        return { ok: false, reason: '七平面搜索结果格式不正确' }
      }
      return {
        ok: true, total: data.total, limit: data.limit, offset: data.offset,
        vault_available: data.vault_available, vault_skipped: data.vault_skipped,
        items: data.items.map(({ kind, plane, id, title, preview }) => ({ kind, plane, id, title, preview })),
      }
    },

    async vaultSearch(query, limit = 20, offset = 0, { metadataOnly = false } = {}) {
      const argv = ['vault', 'search', '--stdin', '--per-page', String(limit), '--offset', String(offset), '--json']
      if (metadataOnly) argv.push('--metadata-only')
      const r = await call(argv, String(query ?? ''))
      if (!r.ok) return { ok: false, reason: '凭据专项搜索失败' }
      const data = r.json
      if (data?.format !== 'abook.vault.search.v1' || !Array.isArray(data.items)) {
        return { ok: false, reason: '凭据专项搜索结果格式不正确' }
      }
      return {
        ok: true, total: data.total, limit: data.limit, offset: data.offset, unreadable: data.unreadable,
        items: data.items.map(({ ident, purpose, bytes, verified, body }) => ({ ident, purpose, bytes, verified, ...(!metadataOnly ? { body } : {}) })),
      }
    },

    /** 保险箱清单：只列标识、用途、体积、时间和完整性状态。 */
    async vaultList() {
      const r = await call(['vault', 'ls', '--json'])
      if (!r.ok) return { ok: false, reason: reasonOf(r) }
      const list = unwrap(r.json)
      if (!Array.isArray(list)) return { ok: false, reason: '保险箱清单读不出来' }
      const items = list
        .map((x) => ({
          ident: text(x?.ident),
          purpose: text(x?.purpose),
          bytes: Number(x?.bytes) || 0,
          when: text(x?.when),
          verified: x?.verified === true,
        }))
        .filter((x) => x.ident !== '')
      return { ok: true, items }
    },

    async vaultGet(ident) {
      return serializeVault(root, async () => {
        const r = await call(['vault', 'get', ident, '--json'])
        if (!r.ok) return { ok: false, reason: reasonOf(r), code: r.code === 3 ? 'not_found' : undefined }
        const rec = unwrap(r.json)
        if (rec === null || typeof rec !== 'object') return { ok: false, reason: '这条凭据读不出来' }
        const record = { ident: text(rec.ident) || ident, purpose: text(rec.purpose), body: text(rec.body) }
        return { ok: true, record: { ...record, version: vaultVersion(record) } }
      })
    },

    /** 写入或替换一条凭据。锁与删除共享，防止同引擎操作互相穿越。 */
    async vaultPut({ ident, purpose, body, expectedVersion }) {
      // 底层 put 会 trim_end；等到回读才提示时原凭据已被错误值覆盖。
      if (typeof body !== 'string' || !body || /[\p{White_Space}\uFEFF]$/u.test(body) || !body.isWellFormed()
        || typeof purpose !== 'string' || /[\r\n\u2028\u2029]/u.test(purpose)) {
        return { ok: false, code: 'invalid', reason: '正文不能为空或以空白结尾，用途不能换行' }
      }
      return serializeVault(root, async () => {
        if (expectedVersion !== undefined) {
          const prior = await call(['vault', 'get', ident, '--json'])
          const conflict = { ok: false, code: 'conflict', reason: '同名凭据已存在或已更改，请重新打开' }
          if (expectedVersion === null) {
            if (prior.ok || prior.code !== 3) return conflict
          } else {
            if (!prior.ok) return { ok: false, code: prior.code === 3 ? 'not_found' : 'unsupported', reason: '无法读取当前凭据' }
            const current = unwrap(prior.json)
            if (typeof expectedVersion !== 'string' || !current || typeof current.body !== 'string') return conflict
            const actual = Buffer.from(vaultVersion({ ident, purpose: text(current.purpose), body: current.body }))
            const supplied = Buffer.from(expectedVersion)
            if (supplied.length !== actual.length || !timingSafeEqual(supplied, actual)) return conflict
          }
        }
        const r = await call(['vault', 'put', ident, `--purpose=${purpose}`, '--stdin', '--json'], body)
        if (!r.ok) return { ok: false, reason: '凭据写入未确认，请重新打开核对' }
        const after = await call(['vault', 'get', ident, '--json'])
        const saved = after.ok && unwrap(after.json)
        if (!saved || saved.body !== body || text(saved.purpose) !== purpose) return { ok: false, code: 'conflict', reason: '写入后复核不一致，请重新打开' }
        return { ok: true, detail: r.json, version: vaultVersion({ ident, purpose, body }) }
      })
    },

    /** 删除已读版本的凭据。只暴露稳定错误分类，不把加密库的细节透给 UI。 */
    async vaultDelete({ ident, expectedVersion }) {
      if (typeof expectedVersion !== 'string' || expectedVersion === '') {
        return { ok: false, code: 'conflict', reason: '请重新打开这条凭据后再删除' }
      }
      return serializeVault(root, async () => {
        const read = await call(['vault', 'get', ident, '--json'])
        if (!read.ok) return { ok: false, code: read.code === 3 ? 'not_found' : 'unsupported', reason: '无法读取当前凭据' }
        const current = unwrap(read.json)
        if (current === null || typeof current !== 'object') return { ok: false, code: 'not_found', reason: '凭据不存在' }
        const actual = vaultVersion({ ident: text(current.ident) || ident, purpose: text(current.purpose), body: text(current.body) })
        const supplied = Buffer.from(expectedVersion)
        const calculated = Buffer.from(actual)
        if (supplied.length !== calculated.length || !timingSafeEqual(supplied, calculated)) {
          return { ok: false, code: 'conflict', reason: '凭据已更改，请重新打开详情后再删除' }
        }
        const removed = await call(['vault', 'rm', ident, '--approve', '--json'])
        if (!removed.ok) {
          if (removed.code === 3) return { ok: false, code: 'not_found', reason: '凭据不存在' }
          return { ok: false, code: 'unsupported', reason: '凭据删除失败' }
        }
        return { ok: true, detail: removed.json }
      })
    },

    /**
     * 删除一条凭据（测试收尾用；面板不暴露删除，删除是维护动作，abook 也要求显式 --approve）。
     */
    async vaultRm(ident) {
      return serializeVault(root, async () => {
        const r = await call(['vault', 'rm', ident, '--approve', '--json'])
        if (!r.ok) return { ok: false, reason: reasonOf(r) }
        return { ok: true, detail: r.json }
      })
    },
  }
}
