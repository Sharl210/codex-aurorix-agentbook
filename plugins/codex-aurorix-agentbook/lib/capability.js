// 后端命令索引，不是模型工具白名单。分组也可单独返回，因此各组提示要能独立阅读。
// 顶层命令及别名供 driftOf 与当前二进制对账；子命令的参数不在漂移检查范围内。
import { join } from 'node:path'

/**
 * 命令地图，按任务意图分组。
 * `args` 只写「不看文档就会写错的」参数位，不抄完整契约——完整契约用 `describe` 现取。
 */
export const COMMAND_GROUPS = [
  {
    title: '读：了解库与单条内容',
    hint: '后端参考。模型按 ID 用 aurorix_abook 查询 memory read；批读用 aurorix_batch 的 read。',
    commands: [
      { name: 'memory read', what: '单条详情；精简视图的 content_offset、content_limit 按码点分段；另选 view:"raw" 取全字段', args: 'memory read --id ID --json' },
      { name: 'memory list', what: '按平面分页列记录', args: 'memory list --plane rules --limit 8 --offset 0 --json' },
      { name: 'memory context', what: '六平面计数和凭据域标记' },
      { name: 'state', what: '库状态：记录数、地图数、一致性' },
      { name: 'stats', what: '分布统计（平面/KIND/STATUS），支持 --page' },
      { name: 'paths', what: '各目录绝对路径' },
      { name: 'list | ls', what: '列表' },
      { name: 'show', what: '字段和正文；--fields 看完整字段值' },
      { name: 'cat', what: '只输出正文' },
      { name: 'get', what: '取单字段；不带字段名则列出字段名与长度', args: 'get <记录> [字段]' },
      { name: 'tree', what: '分支树；有 PARENT 时按层级缩进', args: 'tree [--flat]' },
      { name: 'path', what: '反查记录所属分支链；给分支名则向下展开子树' },
      { name: 'history', what: '某条记录的变更' },
      { name: 'recent', what: '最近变更' },
      { name: 'log', what: '变更记录，带大小；--page N' },
      { name: 'diff', what: '两条记录的差异' },
      { name: 'related', what: '从一条记录走到相邻记录（显式边/共享引用键/共享硬标识符）' },
      { name: 'map | atlas', what: '地图分支概览：分支数、路径数、收录时刻；atlas 可看单分支卡片' },
      { name: 'budget', what: '读取量估算：预载与单条读取相对规则上限还剩多少' },
      { name: 'num', what: '短编号与完整编号互查；--of <号> 反查' },
    ],
  },
  {
    title: '找：检索与召回',
    hint: '后端参考。模型按需用 aurorix_recall，默认最多 4 条短摘要；需要原文再按完整 ID 查询。',
    commands: [
      { name: 'memory search', what: '六平面检索，多词 AND；--regex 走正则', args: 'memory search --query <词> --limit N --json' },
      { name: 'search | find', what: '顶层全文检索：字面/正则/模糊/语义', args: 'search --regex "a|b" --limit N --json' },
      { name: 'index-search', what: '同上，旧入口名' },
      { name: 'grep', what: '逐行原文搜索，--context N 给上下文' },
      { name: 'recall', what: '分级召回：词面 → READ_WHEN → 分支摘要' },
      { name: 'index', what: '索引查询' },
      { name: 'identity', what: '凭据身份索引（只有标识，不含任何凭据值）' },
      { name: 'refs', what: '检查引用' },
      // 主题相关命令依赖后端版本，不是默认预载步骤。
      {
        name: 'memory themes',
        what: '把 long_term / episodic 的标题聚成主题簇（本地算，不写库）。带稳定簇 id，可拿去展开',
        args: 'memory themes --algorithm aplusplus --input title --json',
        optional: true,
      },
      {
        name: 'theme-search',
        what: '按查询给记录标题排序；精确展开已知主题仍用 theme-members',
        args: 'theme-search --algorithm aplusplus --input title --query <词> --limit 10 --json',
        optional: true,
      },
      {
        name: 'theme-members',
        what: '展开一簇的成员：--cluster <簇id> 精确取，或 --id <记录id> 看它落在哪几簇',
        args: 'theme-members --algorithm aplusplus --input title --cluster <id> --json',
        optional: true,
      },
    ],
  },
  {
    title: '写：新增与修改',
    hint: '仅后端，aurorix_abook 不透传写操作。用户要求保存时用 aurorix_remember；更新、转层和永久删除用 aurorix_batch。',
    commands: [
      { name: 'memory write', what: '新增普通记忆' },
      { name: 'memory update', what: '更新记录，--expect-revision 对应已读修订号' },
      { name: 'memory move-plane', what: '移动到 --to-plane 指定的平面' },
      { name: 'memory delete | memory restore', what: '仅旧后端接口，插件不调用；插件 delete 永久删除且不备份，无法恢复' },
      { name: 'memory merge', what: '--id 是保留条，--into 是被并入的条；模型工具不透传 merge' },
      { name: 'write | add', what: '兼容入口：新建记录' },
      { name: 'update | edit', what: '改头部或正文' },
      { name: 'append | prepend', what: '正文末尾追加 / 开头插入' },
      { name: 'patch', what: '按文本替换，可限定字段' },
      { name: 'set | unset', what: '改单个字段 / 删正文里的一段' },
      { name: 'rename', what: '改标题' },
      { name: 'copy | cp', what: '复制成新记录' },
      { name: 'move | mv', what: '换分支' },
      { name: 'branch', what: '分支卡片增删改' },
      { name: 'delete | rm', what: '删除记录' },
      { name: 'restore', what: '独立后端的历史入口，插件不提供恢复' },
      { name: 'split | merge', what: '一条拆成多条 / 多条合一' },
    ],
  },
  {
    title: '附件（文件域）',
    hint: '下列是后端参数位。模型用 aurorix_attach 查询、复制添加或永久删除指定的库内附件。',
    commands: [
      { name: 'attach list', what: '列附件', args: 'attach list <记录>' },
      { name: 'attach add', what: '添加附件，模型工具只复制、不搬移', args: 'attach add <记录> <文件> [--name 名字]' },
      { name: 'attach get', what: '拿附件绝对路径（不搬字节）', args: 'attach get <记录> <附件名>' },
      { name: 'attach rm', what: '删一个附件', args: 'attach rm <记录> <附件名>' },
      { name: 'attach path', what: '看这条记录的附件目录' },
      { name: 'attach check', what: '找孤立附件目录（有目录没记录）' },
    ],
  },
  {
    title: '凭据保险箱',
    hint: '凭据走独立入口。模型仅可按需查询，查询前先告知用户，不把凭据写进普通记忆。以下含后端管理命令，不是授权清单。',
    commands: [
      { name: 'vault ls', what: '列标识、用途、大小；不含凭据正文' },
      { name: 'vault search', what: '查询词走 stdin，查标识、用途和正文；返回命中凭据的正文', args: 'vault search --stdin --json' },
      { name: 'vault get', what: '读取单条凭据正文', args: 'vault get <标识> --json' },
      { name: 'vault put', what: '写入或覆盖' },
      { name: 'vault rm', what: '删除一条' },
      { name: 'vault ledger', what: '操作账本' },
      { name: 'vault verify | lint | repair', what: '校验 / 体检 / 修复' },
      { name: 'vault rekey', what: '换主密钥' },
      { name: 'vault export', what: '整箱导出' },
      { name: 'vault import', what: '整箱导入' },
      { name: 'vault name', what: '改标识' },
    ],
  },
  {
    title: '维护：查健康、对账、修复',
    hint: '以下为后端能力。普通记忆维护见 aurorix_curate；不可透传修复命令，整理不自动新增。',
    commands: [
      { name: 'check', what: '格式校验，不改文件' },
      { name: 'lint', what: '风格检查' },
      { name: 'audit', what: '全库格式审计：纠偏多少处、有无 ERROR', args: 'audit [--all] [--json]' },
      { name: 'doctor', what: '健康诊断' },
      { name: 'fix | repair', what: '按校验结果修复' },
      { name: 'reconcile', what: '目录/地图/名册三方对账' },
      { name: 'recount', what: '按磁盘修正 COUNT/MAXSIZE' },
      { name: 'refresh | sync', what: '按磁盘重建地图路径' },
      { name: 'normalize', what: '旧命名升级为新命名' },
      { name: 'leftover', what: '残留文件' },
      { name: 'recover', what: '检查或应用未完成事务的恢复' },
    ],
  },
  {
    title: '批次与流水',
    hint: '以下是后端能力，不是模型批量工具。aurorix_batch 支持单页预演和直接执行。建议删除前预演；传目标与 apply:true 就能执行，不要求 plan。逐条核对修订号，非原子，可能部分失败，不自动回滚。',
    commands: [
      { name: 'txn', what: '批次事务：preview / apply / rollback / status' },
      { name: 'promote | demote', what: '候选升正式 / 正式降候选；--all 批量' },
      { name: 'review', what: '晋升记录' },
      { name: 'skill', what: 'Skill 约定与候选管理；子命令见 skill guide' },
      { name: 'commit', what: '写一条变更记录' },
      { name: 'staging', what: '待决暂存件；resolve <名> --decision 结论 结清一件' },
    ],
  },
  {
    title: '导出与迁移',
    hint: '仅后端参考，模型工具不提供导出写文件、迁移或初始化。',
    commands: [
      { name: 'export', what: '导出' },
      { name: 'migrate', what: '旧库迁移与核验' },
      { name: 'init', what: '建库骨架' },
    ],
  },
  {
    title: '工具自身',
    hint: '后端命令可用 ["commands"] 和 ["describe","命令"] 查询；模型不得自行安装或升级后端。',
    commands: [
      { name: 'commands', what: '当前二进制支持的全部命令名' },
      { name: 'describe', what: '命令契约：用法、参数面、是否分页、是否支持 JSON', args: 'describe <命令>' },
      { name: 'help', what: '总帮助' },
      { name: 'version', what: '版本号' },
      { name: 'detect | where', what: '安装位置与平台探测' },
      { name: 'selftest', what: '内置自检；--only N 只跑第 N 条' },
      { name: 'spec', what: '取回被抽离的规范全文；不带名字列目录' },
      { name: 'upgrade | self-update', what: '自更新到最新版' },
      { name: 'install | self-install', what: '自安装到库根' },
    ],
  },
]

/** 一条命令一行，给「想知道全部命令」的场合用。 */
export function commandIndex() {
  const rows = []
  for (const group of COMMAND_GROUPS) {
    for (const c of group.commands) rows.push(`- \`${c.name}\`：${c.what}`)
  }
  return rows.join('\n')
}

/** 完整地图文本：分组 + 每条一句人话 + 关键参数位。 */
export function capabilityText() {
  const blocks = COMMAND_GROUPS.map((group) => {
    const lines = group.commands.map((c) => {
      const base = `- \`${c.name}\`：${c.what}`
      const tail = c.args === undefined ? base : `${base}\n  用法：\`${c.args}\``
      return c.optional === true ? `${tail}（取决于后端版本）` : tail
    })
    return `**${group.title}**\n${group.hint}\n${lines.join('\n')}`
  })
  return [
    '## abook 能力地图',
    '',
    '以下是后端二进制的命令参考，不是模型权限表。`aurorix_abook` 只允许限定的只读查询。不得通过文件、shell 或其他命令绕过限制。',
    '`["commands"]` 列后端顶层命令，`["describe","memory"]` 查单条契约，`["drift"]` 核对顶层命令差异。模型用法见 `aurorix_guide` 的 tools 和 cli 章。',
    '',
    ...blocks,
  ].join('\n')
}

/**
 * 实时核对：并发拉 `abook describe <命令>`，默认 200 毫秒量级。
 * 用途是发现「静态地图和当前二进制不一致」，不是替代静态地图。
 */
export async function describeAll(backend, options = {}) {
  if (backend === undefined) return { ok: false, reason: '后端不可用' }
  const cache = options.cache
  const ttl = options.ttlMs ?? 10 * 60 * 1000
  if (cache !== undefined && cache.value !== undefined && Date.now() - cache.at < ttl) return cache.value

  const listed = await backend.raw(['commands'])
  if (!listed.ok) return { ok: false, reason: String(listed.stderr || listed.stdout || 'commands 失败').trim() }
  const names = String(listed.stdout ?? '').split('\n').map((x) => x.trim()).filter((x) => x !== '')
  if (names.length === 0) return { ok: false, reason: 'commands 没有返回任何命令名' }

  const entries = await Promise.all(names.map(async (name) => {
    const r = await backend.raw(['describe', name])
    return [name, parseDescribe(name, String(r.stdout ?? ''))]
  }))
  const commands = Object.fromEntries(entries)
  const value = { ok: true, commands, names, fetchedAt: Date.now() }
  if (cache !== undefined) {
    cache.value = value
    cache.at = Date.now()
  }
  return value
}

/** 把 `describe` 的五段文本拆成字段，别让调用方再正则一遍。 */
function parseDescribe(name, text) {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l !== '')
  const summary = lines[0] ?? ''
  const body = summary.startsWith(name) ? summary.slice(name.length).trim() : summary
  const usage = lines.find((l) => l.startsWith('用法')) ?? ''
  const paramLine = lines.find((l) => l.startsWith('参数')) ?? ''
  const params = paramLine.replace(/^参数[:：]\s*/, '').split(/\s+/).filter((p) => p !== '')
  return {
    summary: body,
    usage: usage.replace(/^用法[:：]\s*/, ''),
    params,
    paged: lines.some((l) => l.startsWith('分页') && !/不分页/.test(l)),
    json: lines.some((l) => l.startsWith('JSON') && !/不支持/.test(l)),
  }
}

/**
 * 漂移检查：静态地图里写了、但当前二进制没有的命令；以及二进制有、地图没覆盖的命令。
 * 版本升级后先跑一次，就知道该改哪几行。
 */
export function driftOf(described) {
  if (described?.ok !== true) return { ok: false, reason: described?.reason ?? '没有契约数据' }
  const known = new Set(described.names)
  const mapped = new Set()
  const optional = new Set()
  const subcommands = new Set()
  for (const group of COMMAND_GROUPS) {
    for (const c of group.commands) {
      for (const alt of c.name.split('|').map((x) => x.trim()).filter(Boolean)) {
        const [head, ...rest] = alt.split(/\s+/)
        mapped.add(head)
        if (c.optional === true) optional.add(head)
        // 「vault import」「memory search」里的第二个词是子命令，不是顶层命令，
        // 不能拿去和 `commands` 的输出对账——那边只有顶层命令名。
        if (rest.length > 0) subcommands.add(`${head} ${rest.join(' ')}`)
      }
    }
  }
  // 硬缺失：地图说有、二进制确实没有，且不是「需要新版」的那类——这是真写错了。
  const missing = [...mapped].filter((n) => !known.has(n) && !optional.has(n))
  // 软缺失：需要新版二进制，当前这份没有。不算错，但要让人看见。
  const optionalMissing = [...optional].filter((n) => !known.has(n))
  const uncovered = [...known].filter((n) => !mapped.has(n))
  return {
    ok: missing.length === 0 && uncovered.length === 0,
    missing,
    optionalMissing: optionalMissing.sort(),
    uncovered,
    subcommands: [...subcommands].length,
  }
}

/** 地图里每条命令拼成 CLI 手册可用的简表。 */
export function capabilityTable() {
  return COMMAND_GROUPS.flatMap((group) =>
    group.commands.map((c) => ({ group: group.title, name: c.name, what: c.what, args: c.args })),
  )
}

/** 供写盘核对：地图模块自身在哪儿，出问题好定位。 */
export const CAPABILITY_FILE = join(import.meta.dirname ?? '.', 'capability.js')
