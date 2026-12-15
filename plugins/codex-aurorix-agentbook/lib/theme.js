// 主题簇：把「哪些记录在讲同一件事」这件事交给 abook 自己算。
//
// 这里只做三件事：探一下当前二进制认不认这几条命令、把 `memory themes` 的结果
// 取回来、把某一簇的成员精确展开。分组、标签、相似度全在二进制里算——
// 插件侧再写一套启发式，就等于有两套判据，谁对谁错说不清。
//
// 旧二进制（1.8.243 及更早，包括用户自己配置的那份）没有 `memory themes`，
// 这种情况必须能被上层看见：返回 unavailable 而不是空结果，否则「没有主题」
// 和「算不出主题」会变成同一件事，标题就悄悄丢了。

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

// 只用于插件注入；abook 自己的 CLI 默认值不变。展开时必须用同一组参数。
export const SNAPSHOT_THEME_ARGS = Object.freeze([
  '--algorithm', 'aplusplus', '--input', 'title', '--rank', '48', '--neighbors', '10', '--similarity', '0.40',
])

/** abook 自己的诊断噪声：linker 警告与截断提示都不是判断依据。 */
const NOISE = [/^linker: Warning:/, /^WARNING: linker:/, /^\[abook\] 检测到输出/]

/** 从 stderr 里挑第一行有意义的话当失败原因。 */
function firstReason(text) {
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    if (NOISE.some((re) => re.test(trimmed))) continue
    return trimmed
  }
  return ''
}

/** 失败原因：优先用 abook 自己的 error.message，其次 stderr，最后退码。 */
function reasonOf(result) {
  const err = result?.json?.error
  if (err !== null && typeof err === 'object' && typeof err.message === 'string' && err.message !== '') return err.message
  const line = firstReason(result?.stderr)
  if (line !== '') return line
  if (result?.code === 'timeout') return 'abook 计算主题超过时限'
  return `退出码 ${String(result?.code ?? '未知')}`
}

/**
 * 二进制身份：`--version` 的原文。
 *
 * 用它当能力探测的缓存键——换了二进制（升级插件、用户改 abookPath）身份就变，
 * 旧的「不支持」结论自动作废，不会一直卡在降级状态里。
 */
export function createThemeClient(backend, options = {}) {
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 30_000)
  const args = SNAPSHOT_THEME_ARGS

  let identityPromise
  let capabilityPromise

  const identity = () => {
    if (identityPromise !== undefined) return identityPromise
    identityPromise = (async () => {
      if (backend === undefined) return ''
      const r = await backend.raw(['--version'], { timeoutMs: Math.min(timeoutMs, 1500) })
      return String(r?.stdout ?? '').trim()
    })()
    return identityPromise
  }

  /**
   * 探一次：当前二进制有没有主题命令。
   *
   * 用 `describe` 而不是真跑一次 `memory themes`——探测几毫秒，真算一遍要几百毫秒，
   * 不能拿它当探测。结论按二进制身份缓存：升级二进制后身份变，旧结论自动作废，
   * 不会一直卡在「不支持」里。
   */
  const capability = () => {
    if (capabilityPromise !== undefined) return capabilityPromise
    capabilityPromise = (async () => {
      if (backend === undefined) {
        return { ok: false, unavailable: true, reason: '找不到 abook，主题簇无法计算' }
      }
      const key = await identity()
      const cached = readProbeCache(options.cachePath, key)
      if (cached !== undefined) return cached

      const described = await backend.raw(['describe', 'theme-members', '--json'], { timeoutMs: Math.min(timeoutMs, 1500) })
      let answer
      if (described?.ok === true) {
        // 新契约在簇上带稳定 id，`theme-members --cluster <id>` 才能精确展开。
        // 契约本身从 `params` 读；拿不到就按「没有 --cluster」处理（展开退回 --id）。
        const params = String(payloadOf(described)?.params ?? '')
        answer = { ok: true, supportsCluster: params.split(/\s+/).includes('--cluster') }
      } else {
        answer = {
          ok: false,
          unavailable: true,
          reason: reasonOf(described) || '当前 abook 没有主题簇命令',
        }
      }
      writeProbeCache(options.cachePath, key, answer)
      return answer
    })()
    return capabilityPromise
  }

  /**
   * 取主题簇。
   *
   * 返回 `{ ok: true, clusters, unclustered, stats }`，或
   * `{ ok: false, unavailable, reason }`——后者表示「这些二进制算不了」，
   * 上层据此把标题原样列出并显示一行原因。
   */
  async function themes() {
    const cap = await capability()
    if (cap.ok !== true) return { ok: false, unavailable: cap.unavailable === true, reason: cap.reason }

    const result = await backend.raw(
      ['memory', 'themes', ...args, '--json'],
      { timeoutMs },
    )
    if (result?.ok !== true || result?.json === null || typeof result?.json !== 'object') {
      // 命令存在但跑不动（库损坏、超时、库根不对）也算不可用：
      // 不能把它和「这次恰好没有主题」混为一谈。
      return { ok: false, unavailable: false, reason: reasonOf(result) }
    }

    const json = result.json
    const clusters = Array.isArray(json.clusters) ? json.clusters.filter(isCluster) : []
    const unclustered = Array.isArray(json.unclustered)
      ? json.unclustered.map((id) => String(id)).filter((id) => id !== '')
      : []
    const schema = String(json.schema_version ?? '')
    if (schema !== '' && schema !== 'theme-v1') {
      return { ok: false, unavailable: false, reason: `主题输出格式不认识（${schema}）` }
    }
    return {
      ok: true,
      supportsCluster: cap.supportsCluster === true,
      clusters,
      unclustered,
      stats: json.stats !== null && typeof json.stats === 'object' ? json.stats : {},
    }
  }

  /**
   * 精确展开一簇：`theme-members --cluster <id>`。
   *
   * 老二进制没有 `--cluster`，这时返回失败并带原文，让调用方去用 `--id <记录id>`
   * ——那条路在旧契约里就有，不能假装不存在。
   */
  async function members({ cluster, id } = {}) {
    const selector = typeof cluster === 'string' && cluster !== ''
      ? ['--cluster', cluster]
      : (typeof id === 'string' && id !== '' ? ['--id', id] : null)
    if (selector === null) return { ok: false, reason: '要么给 --cluster，要么给 --id' }

    const result = await backend.raw(
      ['theme-members', ...args, ...selector, '--json'],
      { timeoutMs },
    )
    if (result?.ok !== true || result?.json === null || typeof result?.json !== 'object') {
      return { ok: false, reason: reasonOf(result) }
    }
    const json = result.json
    return {
      ok: true,
      clusters: Array.isArray(json.clusters) ? json.clusters.filter(isCluster) : [],
      unclustered: Array.isArray(json.unclustered) ? json.unclustered.map(String) : [],
    }
  }

  return { themes, members, capability, identity }
}

/**
 * 能力探测的磁盘缓存：`{ version, identity, answer }`。
 *
 * 存在的意义只有一个——旧二进制每轮都要走一次「探测失败」，用户会看到同一句
 * 失败说明被反复执行。缓存让这件事在同一份二进制上只发生一次。
 * 读不出来就当没有（重探一次而已），绝不因为缓存坏掉而假定「支持」。
 */
function readProbeCache(file, identity) {
  if (typeof file !== 'string' || file === '' || identity === '') return undefined
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (raw?.version !== 1) return undefined
    if (raw.identity !== identity) return undefined
    if (raw.answer === null || typeof raw.answer !== 'object') return undefined
    if (typeof raw.answer.ok !== 'boolean') return undefined
    return raw.answer
  } catch {
    return undefined
  }
}

function writeProbeCache(file, identity, answer) {
  if (typeof file !== 'string' || file === '' || identity === '') return
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: 1, identity, answer }), 'utf8')
    renameSync(tmp, file)
  } catch {
    // 写不进去只影响下次重探，不影响正确性。
  }
}

/**
 * 从一次 raw 调用里取 JSON 载荷。
 *
 * 正常路径上 `raw` 已经把 stdout 解成 `json`；这里再兜一层 stdout 原文，
 * 是因为解析失败时 `json` 会缺席，而「契约读不到」不该被当成「契约不存在」。
 */
function payloadOf(result) {
  if (result?.json !== null && typeof result?.json === 'object') return result.json
  const text = String(result?.stdout ?? '').trim()
  if (text === '' || !text.startsWith('{')) return undefined
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

/** 一条簇必须至少有短语和成员，否则渲染出来是个空壳。 */
function isCluster(value) {
  if (value === null || typeof value !== 'object') return false
  if (typeof value.phrase !== 'string' || value.phrase.trim() === '') return false
  if (!Array.isArray(value.members) || value.members.length === 0) return false
  return value.members.every((m) => m !== null && typeof m === 'object' && typeof m.id === 'string' && m.id !== '')
}
