import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { BACKEND_VERSION, backendFor } from './runtime.mjs'

// Match the format limit in abook for the ZIP itself. The native implementation
// independently validates the archive members, expanded sizes and checksums.
export const MAX_TRANSFER_ZIP_BYTES = 8 * 1024 ** 3
const FORMAT = 'abook.library-transfer.v1'
const MARKER = 'abook.memory.layout.v1'
const RECEIPT = /^[a-f0-9]{64}$/
const MAX_RESPONSE_BYTES = 1024 * 1024
const SCRATCH_TIMEOUT_MS = 10 * 60 * 1000

function problem(code, message) {
  return Object.assign(new Error(message), { code })
}

function checkMode(mode) {
  if (mode !== 'merge' && mode !== 'replace') {
    throw problem('invalid_mode', '请选择合并或替换。')
  }
}

function localPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\u0000-\u001f\u007f]/u.test(path) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path))) {
    throw problem('invalid_path', '请输入本机绝对路径。')
  }
  return resolve(path)
}

async function metadata(path) {
  try { return await lstat(path) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    return undefined
  }
}

function inside(root, candidate) {
  const path = relative(root, candidate)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
}

async function targetRoot(paths) {
  const requested = localPath(paths.bookRoot)
  if (dirname(requested) === requested) throw problem('invalid_path', '不能将文件系统根目录用作记忆库。')
  const info = await metadata(requested)
  if (info && !info.isDirectory()) throw problem('invalid_path', '记忆库必须是真实目录。')
  if (info) return realpath(requested)
  if (paths.requireExistingLibrary) {
    throw problem('library_unavailable', '当前记忆库目录不可用，请检查所选目录。')
  }
  return join(await realpath(dirname(requested)), basename(requested))
}

async function archivePath(path, root) {
  const requested = localPath(path)
  const candidate = join(await realpath(dirname(requested)), basename(requested))
  if (inside(root, candidate)) throw problem('invalid_path', 'ZIP 文件必须在记忆库目录外。')
  return candidate
}

async function withScratch(paths, root, work) {
  // Prefer a private, executable plugin data location where possible. When a
  // custom library encompasses it, use the OS temp directory outside the library.
  const dataDir = await realpath(localPath(paths.dataDir))
  const base = inside(root, dataDir) ? await realpath(tmpdir()) : dataDir
  if (inside(root, base)) throw problem('invalid_path', '需要一个位于记忆库目录外的临时目录。')
  const scratch = await mkdtemp(join(base, '.aurorix-transfer-'))
  try {
    return await work(scratch)
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 2 }).catch(() => {})
  }
}

async function hashFile(path) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  return digest.digest('hex')
}

// Read an ordinary file once into a private copy that will actually be opened
// by abook. A later edit to the user's original ZIP cannot change that input.
async function stageArchive(input, destination) {
  const file = await metadata(input)
  if (!file?.isFile()) throw problem('invalid_archive', '请选择一个普通 ZIP 文件。')
  if (file.size === 0 || file.size > MAX_TRANSFER_ZIP_BYTES) {
    throw problem('invalid_archive', 'ZIP 文件为空或超过 8 GiB。')
  }
  const handle = await open(input, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const first = await handle.stat({ bigint: true })
    if (!first.isFile() || first.size === 0n || first.size > BigInt(MAX_TRANSFER_ZIP_BYTES)) {
      throw problem('invalid_archive', '请选择有效大小的普通 ZIP 文件。')
    }
    const digest = createHash('sha256')
    let bytes = 0
    const meter = new Transform({
      transform(chunk, _, callback) {
        bytes += chunk.length
        if (bytes > MAX_TRANSFER_ZIP_BYTES) return callback(problem('invalid_archive', 'ZIP 文件超过 8 GiB。'))
        digest.update(chunk)
        callback(null, chunk)
      },
    })
    await pipeline(handle.createReadStream({ autoClose: false }), meter,
      createWriteStream(destination, { flags: 'wx', mode: 0o600 }))
    const last = await handle.stat({ bigint: true })
    if (BigInt(bytes) !== first.size || first.size !== last.size ||
        first.mtimeNs !== last.mtimeNs || first.ctimeNs !== last.ctimeNs) {
      throw problem('preview_stale', '读取期间 ZIP 已变化，请重新选择文件并预演。')
    }
    return digest.digest('hex')
  } finally {
    await handle.close().catch(() => {})
  }
}

function nativeJson(bin, args, isolated) {
  return new Promise((done, fail) => {
    let child
    try { child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }) }
    catch (error) { fail(error); return }
    const output = []
    let bytes = 0
    let timedOut = false
    let oversized = false
    // A live import can switch directories. Keep waiting for its real exit
    // status, without killing it mid-switch to satisfy an HTTP timeout.
    const timer = isolated ? setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, SCRATCH_TIMEOUT_MS) : null
    timer?.unref()
    child.stdout.on('data', chunk => {
      bytes += chunk.length
      if (bytes > MAX_RESPONSE_BYTES) {
        oversized = true
        if (isolated) child.kill('SIGKILL')
      } else output.push(chunk)
    })
    child.stderr.resume()
    child.once('error', error => {
      clearTimeout(timer)
      fail(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut) return fail(problem('transfer_timeout', '备份校验超时。'))
      let value
      if (!oversized) {
        try { value = JSON.parse(Buffer.concat(output).toString('utf8')) } catch {}
      }
      done({ code, signal, value })
    })
  })
}

function nativeFailure(action, phase, result) {
  const tag = result.value?.error?.tag
  const message = String(result.value?.error?.message ?? '')
  if (phase === 'validate') {
    if (message.includes('.abook-transfer-manifest.json')) {
      return problem('legacy_archive', 'ZIP 缺少 abook 传输清单。旧 AgentsBook.zip 请使用离线合并工具。')
    }
    if (tag === 'INTEGRITY' || tag === 'USAGE') {
      return problem('invalid_archive', 'ZIP 格式、内容或校验值无效。请选择通过「下载备份」生成的 ZIP。')
    }
  }
  if (phase === 'merge' && (tag === 'INTEGRITY' || tag === 'CONFLICT')) {
    return problem('transfer_conflict', '备份与当前库存在无法合并的数据，请核对两边内容。')
  }
  if (action === 'export') {
    return problem('export_failed', '导出失败，请检查记忆库、目录权限和剩余空间。已有 ZIP 不会被覆盖。')
  }
  if (phase === 'apply') {
    if (tag === 'CONFLICT' || (tag === 'INTEGRITY' && /冲突|不同|不一致|同名/u.test(message))) {
      return problem('transfer_conflict', '导入时发现冲突，请刷新后重新预演。')
    }
    return problem('transfer_unconfirmed', '导入结果未确认，请先检查当前记忆库和导入前备份。')
  }
  return problem('transfer_failed', '无法完成备份校验，请检查文件权限和剩余空间。')
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0
}

async function invoke(bin, root, action, zip, { mode, phase, isolated = false } = {}) {
  const args = [action, '--zip', zip, '--root', root, '--json']
  if (mode !== undefined) args.push('--mode', mode)
  let result
  try { result = await nativeJson(bin, args, isolated) }
  catch (error) {
    if (error.code === 'transfer_timeout') throw error
    throw problem('backend_unavailable', '无法启动随插件安装的 abook。')
  }
  const row = result.value
  const valid = result.code === 0 && !result.signal && row?.format === FORMAT &&
    row.action === action && row.checksum === 'sha256' && count(row.files) && count(row.bytes) &&
    typeof row.root === 'string' && typeof row.zip === 'string'
  if (!valid) throw nativeFailure(action, phase, result)
  if (action === 'export') return { root, zip, files: row.files, bytes: row.bytes }
  if (row.mode !== mode || row.verified !== true || typeof row.changed !== 'boolean' ||
      !count(row.added_records) || !count(row.deduplicated_records) ||
      !(row.backup === null || (typeof row.backup === 'string' && isAbsolute(row.backup)))) {
    throw nativeFailure(action, phase, result)
  }
  return {
    root, mode, files: row.files, bytes: row.bytes, addedRecords: row.added_records,
    deduplicatedRecords: row.deduplicated_records, changed: row.changed, backup: row.backup,
  }
}

async function targetSnapshot(bin, root, scratch, paths) {
  if (!await metadata(root)) {
    if (paths.requireExistingLibrary) throw problem('library_unavailable', '当前记忆库目录不可用。')
    return { digest: 'missing' }
  }
  if (!await metadata(join(root, MARKER))) {
    if (paths.requireExistingLibrary || (await readdir(root)).length !== 0) {
      throw problem('library_unavailable', '当前目录不是可导入的记忆库，请选择有效记忆库。')
    }
    return { digest: 'empty' }
  }
  const zip = join(scratch, 'current.zip')
  await invoke(bin, root, 'export', zip)
  return { zip, digest: await hashFile(zip) }
}

function makeReceipt(paths, root, mode, archiveHash, targetHash) {
  return createHash('sha256').update(JSON.stringify([
    FORMAT, BACKEND_VERSION, paths.libraryVersion ?? 'default', root, mode, archiveHash, targetHash,
  ])).digest('hex')
}

async function backendAndRoot(paths) {
  // The pinned plugin binary is prepared in the runtime cache only. Do not call
  // the ordinary memory context helper here because it can initialize a book.
  let bin
  try { bin = await backendFor(paths).ensure() }
  catch { throw problem('backend_unavailable', '无法准备随插件安装的 abook。') }
  return { bin, root: await targetRoot(paths) }
}

export async function exportZip(paths, absoluteZip) {
  const { bin, root } = await backendAndRoot(paths)
  const zip = await archivePath(absoluteZip, root)
  if (await metadata(zip)) throw problem('export_exists', '目标 ZIP 已存在。请选择其他文件名。')
  return invoke(bin, root, 'export', zip)
}

export async function previewZip(paths, absoluteZip, mode) {
  checkMode(mode)
  const { bin, root } = await backendAndRoot(paths)
  const input = await archivePath(absoluteZip, root)
  return withScratch(paths, root, async scratch => {
    const archive = join(scratch, 'incoming.zip')
    const archiveHash = await stageArchive(input, archive)
    // Validate in a new library first, so a malformed archive can be
    // distinguished from a conflict against the selected target.
    const validatedRoot = join(scratch, 'validated')
    const validated = await invoke(bin, validatedRoot, 'import', archive, {
      mode: 'replace', phase: 'validate', isolated: true,
    })
    const target = await targetSnapshot(bin, root, scratch, paths)
    let planned = validated
    if (mode === 'merge' && target.zip) {
      // Release the validation copy before cloning the selected library.
      await rm(validatedRoot, { recursive: true, force: true, maxRetries: 2 })
      const candidate = join(scratch, 'target')
      await invoke(bin, candidate, 'import', target.zip, { mode: 'replace', isolated: true })
      planned = await invoke(bin, candidate, 'import', archive, { mode, phase: 'merge', isolated: true })
    }
    const { files, bytes, addedRecords, deduplicatedRecords, changed } = planned
    return {
      root, mode, files, bytes, addedRecords, deduplicatedRecords, changed,
      receipt: makeReceipt(paths, root, mode, archiveHash, target.digest),
    }
  })
}

export async function applyZip(paths, absoluteZip, mode, receipt, { checkCurrent } = {}) {
  checkMode(mode)
  if (typeof receipt !== 'string' || !RECEIPT.test(receipt)) {
    throw problem('invalid_receipt', '请先预演并确认导入。')
  }
  const { bin, root } = await backendAndRoot(paths)
  const input = await archivePath(absoluteZip, root)
  return withScratch(paths, root, async scratch => {
    const archive = join(scratch, 'incoming.zip')
    const archiveHash = await stageArchive(input, archive)
    const target = await targetSnapshot(bin, root, scratch, paths)
    if (makeReceipt(paths, root, mode, archiveHash, target.digest) !== receipt) {
      throw problem('preview_stale', 'ZIP、导入方式或记忆库已改变，请重新预演。')
    }
    await checkCurrent?.()
    // The native import takes its own library lock and keeps the previous tree
    // on successful replacement. Its CLI has no compare-and-swap argument:
    // the separate fingerprint check cannot exclude another process writing
    // between this check and the native import's lock acquisition.
    return invoke(bin, root, 'import', archive, { mode, phase: 'apply' })
  })
}
