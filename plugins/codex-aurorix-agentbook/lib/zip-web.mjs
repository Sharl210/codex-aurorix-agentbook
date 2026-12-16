import { randomBytes } from 'node:crypto'
import { mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { applyZip, exportZip, MAX_TRANSFER_ZIP_BYTES, previewZip } from './zip-transfer.mjs'

const TICKET = /^[a-f0-9]{64}$/
const TTL_MS = 10 * 60_000
const modes = new Set(['merge', 'replace'])
const actions = new Set(['transfer-export', 'transfer-download', 'transfer-preview', 'transfer-apply'])
const statuses = {
  archive_too_large: 413, invalid_archive: 400, legacy_archive: 400, invalid_mode: 400,
  invalid_path: 400, invalid_receipt: 400, library_changed: 409, preview_stale: 409,
  transfer_conflict: 409, transfer_busy: 409, preview_expired: 410, download_expired: 410,
  library_unavailable: 503, backend_unavailable: 503, transfer_timeout: 504,
  settings_locked: 503,
}
const problem = (code, message) => Object.assign(new Error(message), { code })
const remove = entry => rm(entry.dir, { recursive: true, force: true, maxRetries: 2 })

function zipContentType(req) {
  return req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() === 'application/zip'
}

async function receiveZip(req, path, signal) {
  const length = Number(req.headers['content-length'])
  if (Number.isFinite(length) && length > MAX_TRANSFER_ZIP_BYTES) {
    req.resume()
    throw problem('archive_too_large', 'ZIP 超过 8 GiB。')
  }
  const file = await open(path, 'wx', 0o600)
  try {
    let size = 0
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      signal?.throwIfAborted()
      size += chunk.length
      if (size > MAX_TRANSFER_ZIP_BYTES) {
        req.resume()
        throw problem('archive_too_large', 'ZIP 超过 8 GiB。')
      }
      let offset = 0
      while (offset < chunk.length) {
        const { bytesWritten } = await file.write(chunk, offset)
        if (bytesWritten <= 0) throw new Error('Cannot write the staged ZIP')
        offset += bytesWritten
      }
    }
    if (size === 0) throw problem('invalid_archive', 'ZIP 文件为空。')
  } finally { await file.close() }
}

async function sendZip(entry, res, signal) {
  const file = await open(entry.zip, 'r')
  try {
    const { size } = await file.stat()
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-length': size,
      'content-disposition': 'attachment; filename="' + entry.name + '"',
    })
    await pipeline(file.createReadStream({ autoClose: false }), res, { signal })
  } finally { await file.close() }
}

async function archiveEntry(paths) {
  const root = await realpath(paths.bookRoot).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return resolve(paths.bookRoot)
  })
  const base = await realpath(tmpdir())
  const rel = relative(root, base)
  if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))) {
    throw problem('invalid_path', '临时目录必须位于记忆库外。')
  }
  return mkdtemp(join(base, '.aurorix-panel-zip-')).then(dir => ({
    dir,
    zip: join(dir, 'book.zip'),
    name: 'Aurorix-' + new Date().toISOString().replace(/[:.]/g, '-') + '.zip',
  }))
}

export function createZipWeb({ selectPaths, readLibrary, invalidateLibrary, readJsonBody, sendJson }) {
  let preview, download, running, closing
  const removeQuietly = entry => remove(entry).catch(() => {})

  function discard(slot) {
    const entry = slot === 'preview' ? preview : download
    if (!entry) return undefined
    if (slot === 'preview') preview = undefined
    else download = undefined
    clearTimeout(entry.timer)
    return entry
  }

  function remember(slot, entry) {
    entry.timer = setTimeout(() => {
      if ((slot === 'preview' ? preview : download) === entry) void removeQuietly(discard(slot))
    }, TTL_MS)
    entry.timer.unref()
    if (slot === 'preview') preview = entry
    else download = entry
  }

  const respond = (res, status, code, reason) => sendJson(res, status, { ok: false, code, reason })

  async function run(action, req, res, url, selected, access) {
    const { signal } = access
    if (action === 'transfer-download') {
      if (req.method !== 'GET') return respond(res, 405)
      const ticket = url.searchParams.get('ticket')
      if (!TICKET.test(ticket ?? '') || download?.ticket !== ticket) return respond(res, 410, 'download_expired')
      const entry = discard('download')
      try {
        if (entry.version !== selected.libraryVersion || entry.root !== selected.path)
          return respond(res, 409, 'library_changed')
        return await sendZip(entry, res, signal)
      } finally { await removeQuietly(entry) }
    }

    if (req.method !== 'POST') return respond(res, 405)
    const version = req.headers['x-aurorix-library']
    if (version === undefined) return respond(res, 428, 'library_version_required')
    if (version !== selected.libraryVersion) return respond(res, 409, 'library_changed')
    const paths = await selectPaths(selected)
    const checkCurrent = async () => {
      signal?.throwIfAborted()
      const current = await readLibrary()
      if (current.libraryVersion !== version || current.path !== selected.path) {
        throw problem('library_changed', '记忆库已切换。请重新预演。')
      }
    }

    if (action === 'transfer-apply') {
      const parsed = await readJsonBody(req)
      if (!parsed.ok) return respond(res, parsed.status, 'invalid_receipt', parsed.reason)
      const { mode, receipt } = parsed.value
      if (Object.keys(parsed.value).length !== 2 || !modes.has(mode) || !TICKET.test(receipt ?? ''))
        return respond(res, 400, 'invalid_receipt')
      if (preview?.receipt !== receipt) return respond(res, 410, 'preview_expired')
      if (preview.mode !== mode) return respond(res, 400, 'invalid_mode')
      if (preview.version !== version || preview.root !== selected.path) return respond(res, 409, 'library_changed')
      const entry = discard('preview')
      try {
        let library
        let result
        try {
          result = await applyZip(paths, entry.zip, mode, receipt, {
            async checkCurrent() {
              await checkCurrent()
              library = await invalidateLibrary(selected)
            },
          })
        } finally {
          if (library) {
            // A view opened by another process during unpacking may still
            // point at the previous tree. Invalidate it after the switch, too.
            try { library = await invalidateLibrary(library) }
            catch (error) {
              if (error.code !== 'library_changed') {
                throw problem('transfer_unconfirmed', '导入后未能刷新库版本，请核对当前库和原库备份。')
              }
              library = await readLibrary()
            }
          }
        }
        if (!res.destroyed) sendJson(res, 200, { ok: true, result, library })
      } finally { await removeQuietly(entry) }
      return
    }

    if (action === 'transfer-preview') {
      const mode = url.searchParams.get('mode')
      if (!modes.has(mode)) { req.resume(); return respond(res, 400, 'invalid_mode') }
      if (!zipContentType(req)) { req.resume(); return respond(res, 415, 'invalid_archive') }
      const existing = discard('preview')
      if (existing) await removeQuietly(existing)
      const entry = await archiveEntry(paths)
      let keep = false
      try {
        await receiveZip(req, entry.zip, signal)
        const result = await previewZip(paths, entry.zip, mode)
        await checkCurrent()
        keep = result.changed
        if (keep) remember('preview', { ...entry, mode, receipt: result.receipt, version, root: selected.path })
        sendJson(res, 200, { ok: true, result })
      } finally { if (!keep) await removeQuietly(entry) }
      return
    }

    req.resume()
    const entry = await archiveEntry(paths)
    let keep = false
    try {
      await checkCurrent()
      await exportZip(paths, entry.zip)
      await checkCurrent()
      if (url.searchParams.get('prepare') !== '1') return await sendZip(entry, res, signal)
      const existing = discard('download')
      if (existing) await removeQuietly(existing)
      const ticket = randomBytes(32).toString('hex')
      keep = true
      remember('download', { ...entry, ticket, version, root: selected.path })
      sendJson(res, 200, { ok: true, download: '/api/transfer-download?ticket=' + ticket, name: entry.name })
    } finally { if (!keep) await removeQuietly(entry) }
  }

  return {
    accepts: action => actions.has(action),
    get busy() { return Boolean(running) },
    get applying() { return running?.action === 'transfer-apply' && !running.response.writableEnded },
    async handle(action, req, res, url, selected, access) {
      // A streamed response can finish just before its file handle and private
      // directory are released. Let the very next request wait for that cleanup.
      while (running?.response.writableEnded) await running.done.catch(() => {})
      if (closing || running) {
        req.resume()
        return respond(res, 409, 'transfer_busy', '另一项备份或导入操作正在运行。')
      }
      const done = run(action, req, res, url, selected, access)
      running = { action, response: res, done }
      try { await done }
      catch (err) {
        if (res.destroyed) return
        if (res.headersSent) { res.destroy(); return }
        const code = Object.hasOwn(statuses, err?.code) || ['export_failed', 'transfer_failed', 'transfer_unconfirmed'].includes(err?.code)
          ? err.code : 'transfer_failed'
        respond(res, statuses[code] ?? 500, code,
          code === err?.code ? err.message : '无法完成 ZIP 操作，请检查目录权限和剩余空间。')
      } finally { running = undefined }
    },
    close() {
      return closing ??= (async () => {
        await running?.done.catch(() => {})
        for (const entry of [discard('preview'), discard('download')]) {
          if (entry) await removeQuietly(entry)
        }
      })()
    },
  }
}
