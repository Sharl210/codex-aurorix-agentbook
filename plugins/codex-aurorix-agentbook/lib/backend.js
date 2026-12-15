// 后端二进制：跟着插件包一起发，按当前架构挑一份。
//
// 为什么这么设计（和上一版的关键区别）：
//   1. **不联网**。以前要在运行时查 GitHub Release 再下载，网络一抖就整页报错，
//      遇到 GitHub API 限流还会给一个和用户无关的 HTTP 403。现在二进制就在包里，
//      首次使用只是把它复制到插件自己的数据目录并加执行位，不依赖任何外部服务。
//   2. **不碰系统**。以前会在 PATH 里找个可写目录建软链，等于往系统里插了一个 `abook`。
//      现在不建软链、不改 PATH、不写 shell 配置；要让 shell 里能敲到它，
//      只经由插件的 shell 工具在那一条子进程里临时前置 PATH。
//   3. **版本对齐**。插件和二进制同一个仓库一起维护、一起发版，命令行参数不会再出现
//      "插件按新契约传参、二进制还是老版本"这种错位。
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join as joinPath, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const DATA_DIR = 'dsh-aurorix-agentbook'
const BIN_NAME = process.platform === 'win32' ? 'abook.exe' : 'abook'

/** 包内二进制目录。源码运行时是 ../vendor，装成 npm 包后仍是同一层的 vendor/。 */
const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export const VENDOR_DIR = joinPath(PACKAGE_ROOT, 'vendor')

/**
 * 平台 + 架构 → 包内文件名。
 * 找不到就是找不到：不猜一个"差不多能用"的，那种猜法只会在运行时报更难看懂的错误。
 */
export function assetName(platform = process.platform, arch = process.arch, isAndroid = detectAndroid()) {
  if (platform === 'linux' || platform === 'android') {
    isAndroid = platform === 'android' || isAndroid
    if (arch === 'arm64') return isAndroid ? 'abook-aarch64-linux-android' : 'abook-aarch64-unknown-linux-musl'
    if (arch === 'x64') return isAndroid ? 'abook-x86_64-linux-android' : 'abook-x86_64-unknown-linux-musl'
    if (arch === 'arm') return isAndroid ? 'abook-armv7-linux-androideabi' : 'abook-armv7-unknown-linux-musleabihf'
    if (arch === 'ia32') return isAndroid ? 'abook-i686-linux-android' : 'abook-i686-unknown-linux-musl'
    if (arch === 'riscv64') return 'abook-riscv64gc-unknown-linux-gnu'
    if (arch === 'loong64') return 'abook-loongarch64-unknown-linux-gnu'
  }
  if (platform === 'darwin') {
    if (arch === 'arm64') return 'abook-aarch64-apple-darwin'
    if (arch === 'x64') return 'abook-x86_64-apple-darwin'
  }
  if (platform === 'win32') {
    if (arch === 'x64') return 'abook-x86_64-pc-windows-msvc.exe'
    if (arch === 'arm64') return 'abook-aarch64-pc-windows-msvc.exe'
  }
  return undefined
}

/** 判断 Node 所在的用户态；Ubuntu 容器挂了 /system 也不等于 Android 原生。 */
export function detectAndroid(platform = process.platform, env = process.env,
  getReport = () => process.report?.getReport(), fileExists = existsSync) {
  if (platform === 'android') return true
  if (platform !== 'linux') return false
  try {
    const report = getReport()
    if (report?.header?.glibcVersionRuntime || report?.sharedObjects?.some((path) => /(?:^|\/)(?:ld-musl|libc\.musl)[-.]/.test(path))) return false
  } catch {
    // Node 无法生成诊断时，保留旧环境的 Android 判据。
  }
  return Boolean(env.ANDROID_ROOT || env.ANDROID_DATA || fileExists('/system/build.prop'))
}

/** 插件自己的数据目录：放已经加过执行位的二进制副本，和记忆库（~/AgentsBook）分开。 */
export function backendDir(home = process.env.DSH_HOME ?? joinPath(homedir(), '.dsh')) {
  // home 为空串时 joinPath 会给出相对路径，那种路径会跟着 cwd 乱跑——当成没配处理。
  const base = typeof home === 'string' && home !== '' ? home : joinPath(homedir(), '.dsh')
  return joinPath(base, 'cache', DATA_DIR, 'bin')
}

export function installedPath(home, asset = assetName()) {
  return joinPath(backendDir(home), asset, BIN_NAME)
}

function versionFile(home, asset) {
  return joinPath(dirname(installedPath(home, asset)), 'VERSION')
}

/** 包内那份候选文件的绝对路径。 */
export function vendoredPath(platform, arch, isAndroid) {
  const name = assetName(platform, arch, isAndroid)
  return name === undefined ? undefined : joinPath(VENDOR_DIR, name)
}

/** 文件头是不是真二进制——防着包里混进 HTML 错误页或者被截断的下载。 */
function looksExecutable(buf) {
  if (buf.length < 4) return false
  const m = buf.subarray(0, 4)
  return (
    (m[0] === 0x7f && m[1] === 0x45 && m[2] === 0x4c && m[3] === 0x46) || // ELF
    (m[0] === 0x4d && m[1] === 0x5a) || // MZ
    (m[0] === 0xcf && m[1] === 0xfa && m[2] === 0xed && m[3] === 0xfe) || // Mach-O 64 LE
    (m[0] === 0xfe && m[1] === 0xed && m[2] === 0xfa && m[3] === 0xcf) || // Mach-O 64 BE
    (m[0] === 0xca && m[1] === 0xfe && m[2] === 0xba && m[3] === 0xbe) // fat
  )
}

/** 已经落地的副本还能不能用：存在、够大、文件头对、版本对得上。 */
function readInstalled(home, want, asset) {
  const bin = installedPath(home, asset)
  try {
    if (!existsSync(bin)) return undefined
    const st = statSync(bin)
    if (st.size < 100_000) return undefined
    if (!looksExecutable(readFileSync(bin).subarray(0, 4))) return undefined
    const record = versionFile(home, asset)
    const ver = existsSync(record) ? readFileSync(record, 'utf8').trim() : ''
    if (typeof want === 'string' && want !== '' && ver !== want) return undefined
    return { bin, version: ver, size: st.size }
  } catch {
    return undefined
  }
}

/** 包内二进制的版本号：包根 package.json 的 version 就是它，两者一起发版。 */
export function packageVersion() {
  try {
    return JSON.parse(readFileSync(joinPath(PACKAGE_ROOT, 'package.json'), 'utf8')).version ?? ''
  } catch {
    return ''
  }
}

/**
 * 确保后端可用，全程离线。
 * 返回 { bin, version, source }，source 为 'configured' | 'cached' | 'vendored'。
 */
export async function ensureBackend(options = {}) {
  // 1. 显式配置最优先：用户指了哪个就用哪个，不再自作主张
  if (typeof options.configured === 'string' && options.configured !== '') {
    if (!existsSync(options.configured)) {
      throw backendError('configured-missing', `配置里的 abookPath 不存在：${options.configured}`)
    }
    return { bin: options.configured, version: 'configured', source: 'configured' }
  }

  // 按发行资产分开缓存，不复用旧的不区分 ABI 的 abook 副本。
  const asset = assetName()
  if (asset === undefined) {
    throw backendError(
      'unsupported-platform',
      `这个包没有附带给 ${process.platform}/${process.arch} 的 abook，插件无法在这个平台上工作。`,
    )
  }
  const want = options.version ?? packageVersion()
  const checksumFile = process.platform === 'win32' ? asset + '.sha256' : 'SHA256SUMS'
  const lines = readFileSync(joinPath(VENDOR_DIR, checksumFile), 'utf8').split(/\r?\n/)
  const checksum = lines.map(line => line.trim().split(/\s+/)).find(([hash, name]) => /^[a-f0-9]{64}$/.test(hash) && name?.replace(/^\*/, '') === asset)?.[0]
  if (!checksum) throw backendError('missing-checksum', '后端没有已固定的 SHA-256')
  const digest = bytes => createHash('sha256').update(bytes).digest('hex')
  const cached = readInstalled(options.home, want, asset)
  if (cached !== undefined && digest(readFileSync(cached.bin)) === checksum) {
    return { bin: cached.bin, version: cached.version, source: 'cached', sha256: checksum }
  }

  const src = joinPath(VENDOR_DIR, asset)
  if (!existsSync(src)) {
    throw backendError(
      'vendor-missing',
      `安装包不完整：缺少 ${src.slice(PACKAGE_ROOT.length + 1)}。重装一次插件即可。`,
    )
  }
  const buf = readFileSync(src)
  if (!looksExecutable(buf) || digest(buf) !== checksum) {
    throw backendError('bad-vendor', `包内的 ${src.split('/').pop()} 不是可执行文件，安装包可能损坏。`)
  }

  const target = installedPath(options.home, asset)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const suffix = `${process.pid}-${randomBytes(8).toString('hex')}`
  const tmp = `${target}.tmp-${suffix}`
  try {
    writeFileSync(tmp, buf, { flag: 'wx', mode: 0o600 })
    if (process.platform !== 'win32') chmodSync(tmp, 0o700)
    renameSync(tmp, target) // 原子替换：中途失败不会留下半个文件
    writeFileSync(versionFile(options.home, asset), `${want}\n`, { mode: 0o600 })
  } finally {
    try { rmSync(tmp, { force: true }) } catch {}
  }
  return {
    bin: target,
    version: want,
    source: 'vendored',
    sha256: createHash('sha256').update(buf).digest('hex'),
  }
}

const LAYOUT_MARKER = 'abook.memory.layout.v1'
const PLANES = ['soul', 'rules', 'profile', 'explicit', 'long_term', 'episodic']

/**
 * 六平面库的最小骨架。用户第一次装插件时本机什么都没有，得能自己建出来。
 *
 * 注意不要用 `abook init`：那条命令建的是老的两层结构（canonical/candidate），
 * 和六平面互斥——先 init 再放 marker 会报「混入旧模型标记」。
 *
 * 返回：'ready' | 'created' | 'legacy' | 'blocked'
 */
export function ensureLibrary(root) {
  if (typeof root !== 'string' || root === '') return 'blocked'
  const marker = joinPath(root, LAYOUT_MARKER)
  const soulDir = joinPath(root, 'planes', 'soul')
  try {
    if (existsSync(marker) && existsSync(soulDir)) return 'ready'
    // 老库在场：不碰用户已有的东西，交给显式迁移
    if (existsSync(joinPath(root, 'canonical')) || existsSync(joinPath(root, 'Global.md'))) return 'legacy'

    mkdirSync(joinPath(root, 'planes', 'tombstones'), { recursive: true })
    mkdirSync(joinPath(root, 'vault'), { recursive: true })
    for (const plane of PLANES) mkdirSync(joinPath(root, 'planes', plane, 'records'), { recursive: true })
    writeFileSync(marker, `${LAYOUT_MARKER}\n`)
    return 'created'
  } catch {
    return 'blocked'
  }
}

export function backendError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}
