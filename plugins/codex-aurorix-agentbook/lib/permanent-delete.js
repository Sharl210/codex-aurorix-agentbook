// abook 1.9.7 的六平面没有永久删除命令。与它共用 LibLock、记录解析和
// 附件清单；不给调用者路径参数，也不调用会生成墓碑的 memory delete。
import { createHash, randomUUID } from 'node:crypto'
import { access, constants, lstat, open, readFile, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep, toNamespacedPath } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'

const digest = value => createHash('sha256').update(value).digest('hex')
const fail = (code, reason) => ({ ok: false, code, reason })
const conflict = () => fail('conflict', '记忆或附件已变更，请重新核对。')
const missing = r => r.code === 3 && r.json?.error?.tag === 'NOT_FOUND'
function requireMatch(condition) {
  if (!condition) throw new Error('record mismatch')
}

async function identity(path, directory = false) {
  const s = await lstat(path, { bigint: true })
  requireMatch((directory ? s.isDirectory() : s.isFile()) && await realpath(path) === path)
  return `${s.dev}:${s.ino}:${s.ctimeNs}:${s.size}`
}

// 使用与 util.rs 中 LibLock::acquire 相同的摘要及持有者格式。锁在库外，
// 不覆盖其他进程的锁，释放时再次确认身份。
async function withLock(root, signal, run) {
  const parent = dirname(root)
  requireMatch(root !== parent && await realpath(parent) === parent)
  const lock = join(parent, `.abook-${digest(process.platform === 'win32' ? toNamespacedPath(root) : root).slice(0, 16)}.lock`)
  let handle
  const until = Date.now() + 20_000
  while (!handle) {
    signal?.throwIfAborted()
    try { handle = await open(lock, 'wx', 0o600) }
    catch (e) {
      if (e.code !== 'EEXIST' || Date.now() >= until) throw e
      await delay(80, undefined, { signal })
    }
  }
  const owned = await handle.stat({ bigint: true })
  async function verify() {
    const current = await lstat(lock, { bigint: true })
    requireMatch(current.isFile() && current.dev === owned.dev && current.ino === owned.ino && await realpath(lock) === lock)
  }
  try {
    await handle.writeFile(`${process.pid} ${Math.floor(Date.now() / 1000)}\n`)
    return await run(verify)
  } finally {
    await handle.close()
    await verify()
    await unlink(lock)
  }
}

// 只处理本条记录清单中已登记的库内副本，不递归删除任意目录。
async function ownedAttachments(dir, file, record, listing) {
  const stem = basename(file, extname(file))
  const docs = (record.attachment_manifest ?? record.legacy_attach ?? '').trimEnd()
  const rows = docs ? docs.split(/\r?\n/).map(line => {
    const fields = line.split('\t')
    if (fields.length > 3 && /^[a-f0-9]{16}$/i.test(fields.at(-1))) fields.pop()
    requireMatch(fields.length >= 3 && /^\d+$/u.test(fields.at(-1)))
    return [fields.slice(1, -1).join('\t'), Number(fields.at(-1))]
  }) : []
  requireMatch(rows.length === listing.count && listing.items.length === rows.length)
  const expected = new Map(rows)
  requireMatch(expected.size === rows.length && listing.items.every(i => expected.get(i.name) === i.bytes))
  const files = [], dirs = []
  async function walk(path) {
    await identity(path, true)
    await access(path, constants.W_OK | constants.X_OK)
    for (const item of await readdir(path, { withFileTypes: true })) {
      const child = join(path, item.name)
      if (item.isDirectory()) await walk(child)
      else {
        const name = relative(dir, child).split(sep).join('/')
        requireMatch(item.isFile() && expected.get(name) === (await lstat(child)).size)
        files.push({ path: child, key: await identity(child) })
        expected.delete(name)
      }
    }
    dirs.push(path)
  }
  const siblings = new Set(await readdir(dir))
  for (const suffix of ['refs', 'ref', 'references', 'assets', 'files']) {
    const name = `${stem}-${suffix}`
    if (!siblings.has(name)) continue
    requireMatch(!siblings.has(stem + (file.endsWith('.md') ? '.json' : '.md')))
    await walk(join(dir, name))
  }
  requireMatch(!expected.size)
  return { files, dirs }
}

async function aliasChange(root, target, id) {
  const path = join(root, 'legacy_aliases.jsonl')
  const stat = await lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e })
  if (!stat) return
  const key = await identity(path)
  const original = await readFile(path, 'utf8')
  const rel = relative(root, target).split(sep).join('/')
  const lines = original.split('\n')
  const next = lines.filter((line, index) => {
    if (!line && index === lines.length - 1) return true
    const row = JSON.parse(line)
    requireMatch(typeof row?.target_rel === 'string' && typeof row.alias === 'string')
    if (row.target_rel.split(sep).join('/') === rel) return false
    // 删除同名的真记录后，不能把另一个条目暴露为该 ID 的读取结果。
    requireMatch(row.alias !== id)
    return true
  }).join('\n')
  if (next === original) return
  return async () => {
    const tmp = join(root, `.aliases-${randomUUID()}.tmp`)
    const f = await open(tmp, 'wx', 0o600)
    try {
      try { await f.writeFile(next); await f.sync() } finally { await f.close() }
      requireMatch(await identity(path) === key && await realpath(tmp) === tmp)
      await rename(tmp, path)
    } catch (e) {
      if (await realpath(tmp) === tmp) await unlink(tmp)
      throw e
    }
  }
}

// 迁移记录的 ID 可以以短横线开头。attach 把这种 ID 当开关，只能传
// 从库内原文比对出的相对路径。调用者不能指定路径，也不拼接 ID 找文件。
async function attachmentSelector(base, dir, record) {
  if (!record.id.startsWith('-')) return record.id
  const matches = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^.+\.(json|md)$/u.test(entry.name)) continue
    const path = join(dir, entry.name)
    await identity(path)
    if (sameRecord(path, await readFile(path), record)) matches.push(relative(base, path))
  }
  requireMatch(matches.length === 1)
  return matches[0]
}

function sameRecord(path, raw, record) {
  return path.endsWith('.md') ? record.source === 'legacy_migration' && digest(raw) === record.legacy_raw_sha256
    : isDeepStrictEqual(JSON.parse(raw), record)
}

export async function permanentDelete({ root, call, planes }, { id, revision, plane, signal }) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(id) || !Number.isSafeInteger(revision) || revision < 1) return conflict()
  const read = () => call(['memory', 'read', `--id=${id}`, '--json'])
  let started = false
  try {
    const base = await realpath(root)
    requireMatch((await lstat(resolve(root))).isDirectory())
    return await withLock(base, signal, async verify => {
      const before = await read()
      if (missing(before)) return fail('not_found', '记录已不存在。')
      const record = before.json
      requireMatch(before.ok && record?.id === id && planes.includes(record.plane))
      if (record.status !== 'active' || Number(record.revision) !== revision || (plane && plane !== record.plane)) return conflict()
      const dir = join(base, 'planes', record.plane, 'records')
      await identity(dir, true)
      // attach list 不加 --dry-run 会再次申请同一把库锁。空清单的退出码为 3。
      const selector = await attachmentSelector(base, dir, record)
      const result = await call(['attach', 'list', selector, '--dry-run', '--json'])
      const list = result.json
      requireMatch(result.ok || result.code === 3 && list?.count === 0)
      const file = list.record
      requireMatch(typeof file === 'string' && !/[/\\\0]/.test(file) && /^.+\.(json|md)$/u.test(file))
      // 没有 ID 头的旧记录由 memory read 用文件名作 ID；attach list 则返回空串。
      requireMatch(list.id === id || (list.id === '' && file === `${id}.md`))
      const path = join(dir, file)
      requireMatch(dirname(path) === dir)
      const key = await identity(path)
      const raw = await readFile(path)
      // 旧 Markdown 文件名可能不是 ID，以后端解析的原文散列确认身份。
      requireMatch(sameRecord(path, raw, record))
      const { files, dirs } = await ownedAttachments(dir, file, record, list)
      if (files.length) {
        // 1.9.7 的 JSON 清单只有长度；普通 list 还会核对已登记的内容指纹。
        const check = await call(['attach', 'list', selector, '--dry-run'])
        requireMatch(check.ok && check.stdout)
        if (check.stdout.includes('（附件有改动未同步：')) return conflict()
      }
      const updateAliases = await aliasChange(base, path, id)
      await verify()
      requireMatch(await realpath(root) === base)
      for (const item of files) if (await identity(item.path) !== item.key) return conflict()
      if (await identity(path) !== key || !raw.equals(await readFile(path))) return conflict()
      signal?.throwIfAborted()
      started = true
      await unlink(path)
      for (const item of files) {
        requireMatch(await identity(item.path) === item.key)
        await unlink(item.path)
      }
      for (const path of dirs) { await identity(path, true); await rmdir(path) }
      await updateAliases?.()
      requireMatch(missing(await read()))
      return { ok: true, id, plane: record.plane, permanent: true, attachments: files.length }
    })
  } catch {
    return started ? fail('unknown', '删除结果未完整核实，请先核对记录和附件，不要重试。')
      : fail('unsupported', '无法核实库锁、记录或附件，未删除。')
  }
}
