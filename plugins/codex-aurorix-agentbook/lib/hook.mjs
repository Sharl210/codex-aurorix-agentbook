import { realpathSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { activeRuntimePaths, backendFor, readSettings, runtimePaths, snapshotFingerprint, snapshotFor,
  SNAPSHOT_PREAMBLE as instructions, SNAPSHOT_PREAMBLE_BYTES as reservedBytes } from './runtime.mjs'
import { hookMemoryFrame, isHookMemoryState, projectMemory } from './memory-context.js'

const sources = new Set(['startup', 'resume', 'clear', 'compact', 'fork'])
const themeTimeoutMs = 3000
const unavailableStatus = 'Aurorix 快照暂不可用。请先用工具核对，再使用相关记忆。'

export async function hookResult(event, paths = runtimePaths()) {
  const hook = event?.hook_event_name
  if (!['SessionStart', 'UserPromptSubmit'].includes(hook) ||
    typeof event.session_id !== 'string' || !event.session_id || event.session_id.length > 200) return {}
  const settings = await readSettings(paths)
  if (!settings.injectSnapshot) return {}
  paths = await activeRuntimePaths(paths)

  const folder = join(paths.cacheDir, 'hook-frames')
  const key = createHash('sha256').update(event.session_id).digest('hex')
  const checkpoint = join(folder, key + '.json')
  let saved
  try {
    saved = JSON.parse(await readFile(checkpoint, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  const currentCheckpoint = isHookMemoryState(saved) ? saved : undefined
  // Older checkpoints can prove an earlier injection. Their row keys cannot
  // be mixed with the current schema, so they only trigger a full rebase.
  const receivedSnapshot = currentCheckpoint || (saved?.schema === undefined &&
    isHookMemoryState({ ...saved, schema: 3 }))
  const rebase = hook === 'SessionStart' && sources.has(event.source)
  const previous = rebase ? undefined : currentCheckpoint

  if (hook === 'UserPromptSubmit' && previous?.fingerprint &&
      previous.fingerprint === snapshotFingerprint(paths, settings, reservedBytes)) return {}

  const snapshot = await snapshotFor(backendFor(paths), paths, { reservedBytes, settings, themeTimeoutMs })
  if (snapshot.error && !receivedSnapshot) return { systemMessage: unavailableStatus }
  if (!snapshot.error && !snapshot.stats.total && !receivedSnapshot) return {}

  const unavailable = projectMemory({
    status: [['unavailable', unavailableStatus]],
    maxContextBytes: settings.maxContextBytes - reservedBytes,
  })
  // Replace an older baseline on failure, and rebase again when reads resume.
  // Withhold the fingerprint on errors so the next prompt retries the read.
  if (snapshot.error && previous?.version === unavailable.revision) return {}
  const baseline = snapshot.error || previous?.version === unavailable.revision ||
    saved?.libraryVersion !== paths.libraryVersion ? undefined : previous
  const { frame, state } = hookMemoryFrame(snapshot.error ? unavailable : snapshot.projection, baseline)
  const additionalContext = frame ? instructions + frame : ''
  if (Buffer.byteLength(additionalContext) > settings.maxContextBytes) {
    return { systemMessage: 'Aurorix 快照超过本地字节预算。' }
  }
  if (!frame && previous?.fingerprint === snapshot.fingerprint) return {}
  await mkdir(folder, { mode: 0o700, recursive: true })
  const temp = checkpoint + '.' + randomUUID()
  try {
    await writeFile(temp, JSON.stringify({ ...state, fingerprint: snapshot.fingerprint, libraryVersion: paths.libraryVersion }), { flag: 'wx', mode: 0o600 })
    await rename(temp, checkpoint)
  } finally {
    await rm(temp, { force: true })
  }
  return frame ? { hookSpecificOutput: { hookEventName: hook, additionalContext } } : {}
}

async function main() {
  let body = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    body += chunk
    if (Buffer.byteLength(body) > 1024 * 1024) return {}
  }
  return hookResult(JSON.parse(body))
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
  main().then(result => process.stdout.write(JSON.stringify(result) + '\n')).catch(() => {
    process.stdout.write(JSON.stringify({ systemMessage: 'Aurorix 快照未加载，请检查本地设置。' }) + '\n')
  })
}
