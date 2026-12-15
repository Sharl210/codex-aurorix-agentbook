// 模型查询与后端命令分开说明；避免复制某个发行版的完整 help 而过期。
export const CLI_MANUAL = `# abook 命令参考

aurorix_abook 是只读查询入口，不是通用命令执行器。argv 是字符串数组，每个命令、选项和值各占一项。库根由插件固定。只使用当前工具允许的查询；二进制支持某条命令，不代表模型可以执行。禁止通过文件、shell 或其他命令绕过限制。

## 查用法

- {"argv":["capability"],"group":"附件"}：按用途取一组，省略 group 看全图。
- {"argv":["commands"]}：当前二进制的顶层命令名，不是模型可调用清单。
- {"argv":["describe","memory"]}：单条后端契约，核对用法、参数、分页和 JSON 支持。
- {"argv":["drift"]}：核对能力地图与当前二进制的顶层命令差异，不验证子命令或授权。capability 和 drift 是插件提供的查询。

## 查普通记忆

- 按话题找 ID：aurorix_recall，例如 {"query":"项目命名","limit":4}。
- 按 ID 取详情：aurorix_abook {"argv":["memory","read","--id","ID","--json"]}。全字段另加 "view":"raw"；长正文分段用 content_offset、content_limit（按码点，见 integrity）。这些是工具参数，不是 argv 选项。
- 状态与列表：aurorix_abook {"argv":["state"]} 或 {"argv":["memory","list","--plane","rules","--limit","8","--offset","0","--json"]}。按 next_offset 续页。
- 批读：aurorix_batch {"action":"read","plane":"rules","projection":"summary","limit":8,"offset":0}。

## 凭据专项查询

凭据独立于普通平面。确有需要时先告知用户正在查什么，随后用 aurorix_abook 专项查询，不等回复。搜索用 {"argv":["vault","search","--stdin","--json"],"stdin":"查询词"}，已知标识用 {"argv":["vault","get","标识","--json"]}。两者可能返回凭据正文，不能写入普通记忆、附件或报告。

## 后端变更术语（仅供辨认，不透传）

memory write 是新增；模型仅在当前真人用户明确要求「记住」「记下来」等时用 aurorix_remember 保存指定内容一次，不扩写。用户手动面板与 /remember 独立可用。

memory update、move-plane 分别对应编辑和移动。插件不调用旧后端的软删除或恢复接口。aurorix_batch 的 delete 永久删除记忆及其库内附件，不能恢复，不生成备份。先按目标预演，然后只传 action、apply:true 和 plan。不保证整批原子性。

memory merge 的 --id 是保留条（--expect-revision），--into 是被并入的条（--expect-into-revision）。模型工具不透传 merge，也不能改用其他命令模拟。`
