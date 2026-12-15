import { constants } from 'node:fs'
import { lstat, open, readFile, readdir, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PLANES } from './abook.js'

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024

function fail(code, message) {
  throw Object.assign(new Error(message), { code })
}

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id) && !/^\d+$/.test(id)
const attachmentSuffixes = ['refs', 'ref', 'references', 'assets', 'files']
const noControl = value => !/[\x00-\x1f\x7f]/u.test(value)
const validRelative = name => typeof name === 'string' && name.length > 0 && name.length <= 512
  && name.isWellFormed() && noControl(name) && !name.startsWith('-') && !name.includes('\\') && !name.includes(':')
  && name.split('/').every(piece => piece !== '' && piece !== '.' && piece !== '..')
export const validAttachmentName = name => validRelative(name) && !name.includes('/')
  && Buffer.byteLength(name) <= 240 && !/[<>|"*?]/u.test(name) && !/[ .]$/u.test(name)
  && !/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(name)

function inside(base, target) {
  const rel = relative(base, target)
  return Boolean(rel) && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

function privatePath(path) {
  return path.split(/[\\/]/u).some(part => ['vault', 'credentials'].includes(part.toLowerCase()))
}

async function attachmentRecord(backend, id) {
  if (!validId(id)) fail('invalid', 'Invalid memory record ID.')
  const revisioned = await backend.read(id)
  const record = revisioned.record
  if (!revisioned.ok || record?.id !== id || record?.status !== 'active' || !PLANES.includes(record.plane))
    fail('not_found', 'Active memory record not found.')
  const root = await realpath(backend.root)
  const dir = join(root, 'planes', record.plane, 'records')
  if (await realpath(dir) !== dir) fail('unsupported', 'Cannot verify the record directory.')
  const matches = []
  const direct = join(dir, id + '.json')
  if (!id.startsWith('-')) {
    const candidate = await lstat(direct).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (candidate?.isFile() && await realpath(direct) === direct && JSON.parse(await readFile(direct, 'utf8')).id === id)
      matches.push(direct)
  }
  if (matches.length === 0) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      if (!item.isFile() || !/\.(md|json)$/u.test(item.name)) continue
      const path = join(dir, item.name)
      if (await realpath(path) !== path) continue
      const bytes = await readFile(path)
      if (item.name.endsWith('.md')) {
        if (createHash('sha256').update(bytes).digest('hex') === record.legacy_raw_sha256) matches.push(path)
      } else if (JSON.parse(bytes.toString('utf8')).id === id) matches.push(path)
    }
  }
  if (matches.length !== 1) fail('unsupported', 'Cannot verify the attachment record.')
  return { selector: relative(root, matches[0]), root, dir, filename: basename(matches[0]), id }
}

function allowedPath(rec, path) {
  const guess = resolve(path)
  const rel = relative(rec.dir, guess)
  const folder = rel.split(sep, 1)[0]
  const stem = rec.filename.replace(/\.(md|json)$/u, '')
  return inside(rec.dir, guess) && attachmentSuffixes.some(s => folder === stem + '-' + s)
}

async function inventory(backend, rec) {
  const result = await backend.raw(['attach', 'list', rec.selector, '--dry-run', '--json'])
  const row = result.json
  if ((!result.ok && (result.code !== 3 || row?.count !== 0)) || !Array.isArray(row?.items)
      || row.record !== rec.filename || (row.id !== rec.id && row.id !== ''))
    fail('unsupported', 'Cannot read the attachment list.')
  return row.items.filter(item => validRelative(item.name) && Number.isSafeInteger(item.bytes) && item.bytes >= 0
      && allowedPath(rec, join(rec.dir, ...item.name.split('/'))))
    .map(item => ({ name: item.name, bytes: item.bytes }))
}

export async function listAttachments(backend, record) {
  const rec = await attachmentRecord(backend, record)
  const rows = await inventory(backend, rec)
  return { record, items: rows, count: rows.length }
}

function uniqueFile(rows, requested) {
  if (!validRelative(requested)) fail('invalid', 'Invalid attachment name.')
  const exact = rows.find(item => item.name === requested)
  if (exact) return exact
  const matching = rows.filter(item => item.name.endsWith('/' + requested))
  if (matching.length > 1) fail('conflict', 'Select the full name of one attachment.')
  if (matching.length === 0) fail('not_found', 'Attachment not found.')
  return matching[0]
}

export async function getAttachment(backend, record, file) {
  const rec = await attachmentRecord(backend, record)
  const item = uniqueFile(await inventory(backend, rec), file)
  const path = join(rec.dir, ...item.name.split('/'))
  const meta = await lstat(path).catch(() => null)
  if (!meta?.isFile() || meta.size !== item.bytes || await realpath(path) !== path)
    fail('conflict', 'Attachment has changed.')
  return { path, name: item.name, bytes: item.bytes }
}

export async function openAttachment(backend, record, file) {
  const item = await getAttachment(backend, record, file)
  const handle = await open(item.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const [opened, listed] = await Promise.all([handle.stat(), lstat(item.path)])
    if (!opened.isFile() || !listed.isFile() || opened.ino !== listed.ino || opened.dev !== listed.dev
        || opened.size !== item.bytes || await realpath(item.path) !== item.path)
      fail('conflict', 'Attachment has changed.')
    return { ...item, handle }
  } catch (error) {
    await handle.close()
    throw error
  }
}

export async function addAttachment(backend, record, sourceAbsolutePath, name) {
  if (typeof sourceAbsolutePath !== 'string' || !isAbsolute(sourceAbsolutePath) || !noControl(sourceAbsolutePath))
    fail('invalid', 'An absolute file path is required.')
  const rec = await attachmentRecord(backend, record)
  const path = await realpath(sourceAbsolutePath).catch(() => null)
  if (!path || privatePath(sourceAbsolutePath) || privatePath(path) || inside(rec.root, path))
    fail('invalid', 'Choose a regular file outside the memory library.')
  const file = name ?? basename(path)
  const info = await lstat(path).catch(() => null)
  if (!info?.isFile() || info.size > MAX_ATTACHMENT_BYTES || !validAttachmentName(file))
    fail('invalid', 'Choose a regular file with a valid name, up to 50 MiB.')
  if ((await inventory(backend, rec)).some(row => basename(row.name) === file))
    fail('conflict', 'An attachment with this name already exists.')
  const result = await backend.raw(['attach', 'add', rec.selector, path, '--name=' + file])
  if (!result.ok) fail('unknown', 'Upload could not be verified. Refresh the attachment list before retrying.')
  const [item] = (await inventory(backend, rec)).filter(row => basename(row.name) === file && row.bytes === info.size)
  if (!item) fail('unknown', 'Upload could not be verified. Refresh the attachment list before retrying.')
  return { record, ...item }
}

export async function removeAttachment(backend, record, file) {
  const rec = await attachmentRecord(backend, record)
  const item = uniqueFile(await inventory(backend, rec), file)
  const result = await backend.raw(['attach', 'rm', rec.selector, item.name])
  if (!result.ok || (await inventory(backend, rec)).some(row => row.name === item.name))
    fail('unknown', 'Deletion could not be verified. Refresh the attachment list before retrying.')
  return { record, name: item.name, permanent: true }
}

export async function attachmentPath(backend, record) {
  const rec = await attachmentRecord(backend, record)
  const result = await backend.raw(['attach', 'path', rec.selector, '--dry-run'])
  const path = result.stdout?.split(/\r?\n/u, 1)[0]
  if (!result.ok || !path || !isAbsolute(path) || !allowedPath(rec, path))
    fail('unsupported', 'Cannot verify the attachment directory.')
  return { record, path }
}

export async function checkAttachments(backend) {
  const result = await backend.raw(['attach', 'check', '--dry-run', '--json'])
  if ((!result.ok && result.code !== 3) || !Array.isArray(result.json?.items))
    fail('unsupported', 'Cannot check attachments.')
  const root = await realpath(backend.root)
  const items = [...result.json.items]
  for (const plane of [...PLANES, 'tombstones']) {
    const records = join(root, 'planes', plane, 'records')
    const meta = await lstat(records).catch(error => {
      if (plane === 'tombstones' && error.code === 'ENOENT') return
      throw error
    })
    if (!meta) continue
    if (!meta.isDirectory() || await realpath(records) !== records)
      fail('unsupported', 'Cannot verify the attachment directory.')
    const entries = await readdir(records, { withFileTypes: true })
    const fileNames = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name))
    for (const entry of entries) {
      if (!entry.isDirectory() || !validRelative(entry.name)) continue
      const suffix = attachmentSuffixes.find(kind => entry.name.endsWith('-' + kind))
      if (!suffix) continue
      const stem = entry.name.slice(0, -suffix.length - 1)
      if (stem && !fileNames.has(stem + '.json') && !fileNames.has(stem + '.md'))
        items.push({ dir: ['planes', plane, 'records', entry.name].join('/') })
    }
  }
  return { orphans: items.length, items }
}
