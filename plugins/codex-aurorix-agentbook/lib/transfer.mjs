import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { PLANES } from './abook.js'
import { backendFor } from './runtime.mjs'

const marker = 'abook.memory.layout.v1'
const manifestFile = 'aurorix-transfer.json'
const format = 'aurorix-agentbook-transfer-v1'
const idPattern = /^[A-Za-z0-9_-]{1,160}$/
const attachmentSuffixes = ['refs', 'ref', 'references', 'assets', 'files']

function requireMatch(condition, message) {
  if (!condition) throw new Error(message)
}

function portable(name) {
  return name && name !== '.' && name !== '..' && !/[\\/:<>|"*?\u0000-\u001f]|[ .]$/u.test(name) &&
    !/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(name)
}

async function hash(path) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  return digest.digest('hex')
}

async function directory(path) {
  requireMatch((await lstat(path)).isDirectory(), '导入导出只接受真实目录')
}

async function ordinaryLayout(root, { transfer = false } = {}) {
  await directory(root)
  const layout = join(root, marker)
  requireMatch((await lstat(layout)).isFile() && (await readFile(layout, 'utf8')).trimEnd() === marker, '六层库格式不兼容')
  await directory(join(root, 'planes'))
  const listed = []
  const records = new Map()
  async function add(pathParts) {
    const absolute = join(root, ...pathParts)
    const info = await lstat(absolute)
    requireMatch(info.isFile(), '传输只接受普通记录和附件文件')
    listed.push({ name: pathParts.join('/'), bytes: info.size, sha256: await hash(absolute) })
  }
  async function attachmentTree(parent) {
    const list = await readdir(join(root, ...parent), { withFileTypes: true })
    const seen = new Set()
    for (const entry of list) {
      const normalized = entry.name.normalize('NFC').toLowerCase()
      requireMatch(portable(entry.name) && !seen.has(normalized), '附件名无法跨平台或重复')
      seen.add(normalized)
      if (entry.isDirectory()) await attachmentTree([...parent, entry.name])
      else {
        requireMatch(entry.isFile(), '不导出附件链接或特殊文件')
        await add([...parent, entry.name])
      }
    }
  }
  for (const plane of PLANES) {
    const parent = ['planes', plane, 'records']
    await directory(join(root, 'planes', plane))
    await directory(join(root, ...parent))
    const entries = await readdir(join(root, ...parent), { withFileTypes: true })
    const stems = new Set()
    const folded = new Set()
    for (const entry of entries.filter(entry => entry.isFile())) {
      const match = /^(.+)\.(json|md)$/.exec(entry.name)
      const stem = match?.[1]
      requireMatch(match && portable(entry.name) && !folded.has(stem.normalize('NFC').toLowerCase()),
        '存在格式不兼容或跨平台重名的记忆记录')
      stems.add(stem)
      folded.add(stem.normalize('NFC').toLowerCase())
      if (match[2] === 'json') {
        const row = JSON.parse(await readFile(join(root, ...parent, entry.name), 'utf8'))
        requireMatch(idPattern.test(row.id) && row.id === stem && row.plane === plane &&
          ['active', 'deleted'].includes(row.status) && Number.isSafeInteger(Number(row.revision)) && Number(row.revision) > 0 &&
          typeof row.title === 'string' && typeof row.content === 'string' && !records.has(row.id), '记录 ID、修订或平面不匹配')
        records.set(row.id, row)
      }
      await add([...parent, entry.name])
    }
    for (const entry of entries.filter(entry => !entry.isFile())) {
      const matching = attachmentSuffixes.some(suffix => entry.name.endsWith('-' + suffix) && stems.has(entry.name.slice(0, -suffix.length - 1)))
      requireMatch(entry.isDirectory() && portable(entry.name) && matching, '记录目录存在未归属附件或链接')
      await attachmentTree([...parent, entry.name])
    }
  }
  if (transfer) {
    const rootEntries = (await readdir(root)).sort()
    requireMatch(rootEntries.join(',') === [manifestFile, marker, 'planes'].sort().join(','), '传输包包含额外数据')
    requireMatch((await readdir(join(root, 'planes'))).sort().join(',') === [...PLANES].sort().join(','), '传输包不是六层普通记忆')
    for (const plane of PLANES) {
      requireMatch((await readdir(join(root, 'planes', plane))).join(',') === 'records', '传输包中含额外平面数据')
    }
  }
  listed.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  return listed
}

async function stageLayout(source, stage, files) {
  for (const plane of PLANES) await mkdir(join(stage, 'planes', plane, 'records'), { recursive: true, mode: 0o700 })
  await writeFile(join(stage, marker), marker + '\n', { flag: 'wx', mode: 0o600 })
  for (const file of files) {
    const parts = file.name.split('/')
    const from = join(source, ...parts)
    const to = join(stage, ...parts)
    await mkdir(dirname(to), { recursive: true, mode: 0o700 })
    await copyFile(from, to)
  }
  const copied = await ordinaryLayout(stage)
  requireMatch(JSON.stringify(files) === JSON.stringify(copied), '读取时记录或附件发生变化，请关闭会话后重试')
}

async function checkBackend(paths, root) {
  const backend = backendFor({ ...paths, bookRoot: root })
  const checked = await backend.context()
  requireMatch(checked.ok, 'abook 未能核实六层库格式')
  const integrity = await backend.raw(['attach', 'check', '--dry-run', '--json'])
  requireMatch(integrity.ok && !integrity.json?.orphans && !integrity.json?.drifted, '附件清单核验失败')
  return checked.total
}

async function absent(path) {
  return !(await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error }))
}

export async function exportBook(paths, destination) {
  const target = resolve(destination)
  requireMatch(await absent(target), '导出目标已存在')
  const stage = await mkdtemp(join(dirname(target), '.aurorix-export-'))
  try {
    const records = await checkBackend(paths, paths.bookRoot)
    const files = await ordinaryLayout(paths.bookRoot)
    await stageLayout(paths.bookRoot, stage, files)
    await checkBackend(paths, stage)
    const finalSnapshot = await ordinaryLayout(paths.bookRoot)
    requireMatch(JSON.stringify(files) === JSON.stringify(finalSnapshot), '导出时记忆库发生变更')
    // Backend validation may create its own private empty metadata folder. The format
    // deliberately accepts ordinary records and attachments only.
    const vault = join(stage, 'vault')
    if (!(await absent(vault))) await rmdir(vault)
    await writeFile(join(stage, manifestFile), JSON.stringify({ format, files }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await ordinaryLayout(stage, { transfer: true })
    requireMatch(await absent(target), '导出目标已存在')
    await rename(stage, target)
    return { success: true, path: target, records, files: files.length }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export async function importBook(paths, source) {
  const original = resolve(source)
  const path = join(original, manifestFile)
  requireMatch((await lstat(path)).isFile(), '缺少普通记忆传输清单')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  requireMatch(manifest?.format === format && Array.isArray(manifest.files), '传输包版本无效')
  const files = await ordinaryLayout(original, { transfer: true })
  requireMatch(JSON.stringify(files) === JSON.stringify(manifest.files), '传输包文件或 SHA-256 与清单不符')
  const target = paths.bookRoot
  requireMatch(await absent(target), '导入目标已有记忆库，请选择新的专用数据目录')
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  const stage = await mkdtemp(join(dirname(target), '.aurorix-import-'))
  try {
    await stageLayout(original, stage, files)
    const records = await checkBackend(paths, stage)
    requireMatch(await absent(target), '导入目标已由另一个进程创建')
    await rename(stage, target)
    return { success: true, path: target, records, files: files.length }
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
