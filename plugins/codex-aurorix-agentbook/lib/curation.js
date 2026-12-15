// aurorix_curate 与手册 maintenance 章共用。
export const CURATION_MANUAL = `# 记忆整理与维护

## 触发与范围

按当前用户的实际意思选择动作和范围，不按固定话术理解。只要求检查就只读；不要把整理理解成新增或删除，不默认全库。范围清楚时不用再问。

## 读清目标

aurorix_batch 只处理六个普通平面。read 指定完整 ids 或单个 plane，例如 {"action":"read","plane":"long_term","limit":8}。按层默认 active；按 ID 默认不限状态。旧版遗留的软删条目仅可查阅。projection 可选 ids、summary（默认）或 content。每页默认 8 条，最多 20 条；offset 从 0 起。

核对完整 ID、平面、状态、revision 和原文。摘要或 truncated 字段不足以判断时，用 aurorix_abook 的 ["memory","read","--id","ID","--json"] 读详情。检查适用条件、时间、例外、附件和引用；同名不代表相同，分歧无法判定就保留并说明。凭据走独立入口，查询前先告知用户，不把凭据写进普通记忆。

## 单页预演与执行

1. 用完整 ids 或单个 plane 选目标。update 用 set 统一改字段，或用 changes 逐条给 id、已读 revision 和 set（不再传 ids）。set 只含要替换的 title、content、read_when；content 是完整新正文。move 要给 to_plane。
2. 按目标发起预演，不传 apply。核对本页 ID、修订号和拟执行的变更。删除会永久移除普通记录和专属库内附件，无法恢复，也不生成备份。附件原文件保留。
3. 确认符合当前用户要求后，只传同一 action、apply:true 和预演返回的 plan。计划在同一工具连接中 10 分钟内仅可使用一次。按执行回执的 next_offset 续页，可能仍为 0。收到 null 即停止。

## 验收与部分失败

逐条检查修订号并回读，非原子操作，可能部分成功，不自动回滚。逐项核对 applied、unchanged 和失败原因；遇到冲突、unknown 或 not_attempted，先按 ID 查实际状态，不自动重放整页。回复说明实际范围、各层变化、未处理项及原因，不另写整理记录。

模型工具不透传合并命令，不能用更新加删除冒充合并。仅就后端 memory merge 的参数含义而言，--id 是保留条，--into 是被并入的条。不得改文件、用 shell 或其他命令绕过工具边界。`
