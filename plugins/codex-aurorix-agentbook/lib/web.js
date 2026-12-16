// 本地浏览器面板沿用上游网页交互，通过 Aurorix 的共享库读写。
import { randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { runBatch } from './batch.js'
import { addAttachment, listAttachments, openAttachment, removeAttachment, validAttachmentName, MAX_ATTACHMENT_BYTES } from './attachments.mjs'
import { PLANES } from './abook.js'
import { displayReadWhen } from './message-memory.js'
import { words } from './words.js'
import { createZipWeb } from './zip-web.mjs'


// 静态页面不含记忆内容。数据由同源的本机 API 提供。
function copy(locale) {
  const zh = !String(locale).toLowerCase().startsWith('en')
  const { injectDetail, vaultSingleLine, vaultBodyEnd } = words(locale)
  const injectTitle = zh ? '快照预览' : 'Snapshot preview'
  return { zh, injectTitle, injectDetail, vaultSingleLine, vaultBodyEnd, order: PLANES, ...(zh ? {
    batch:'批量维护', batchNames:{update:'修改',move:'转层',delete:'永久删除'}, batchTarget:'作用范围', batchPlane:'当前平面的一页', batchIds:'按完整 ID（每行一条）', batchConfirm:'执行这页预演', batchTitle:'新标题（留空保留）', batchReadWhen:'新读时机（留空保留）', batchBody:'新正文（留空保留）', batchPreview:'预演', batchNext:'预演下一页', batchChanged:'处理记录后，请以回执为准。',
    attachments:'附件', attachmentEmpty:'这条记录暂无附件。', upload:'上传', download:'下载', removeAttachment:'永久移除',
    budget:'快照预算（UTF-8 字节）', budgetReset:'恢复默认', budgetCurrent:'当前', budgetDefault:'默认', budgetRange:'可设范围',
    budgetSaved:'已保存预算。', budgetRestored:'已恢复默认预算。', budgetError:'请输入范围内的整数。', previewRetry:'重新加载预览',
    budgetLoadError:'暂时无法读取快照预算。', budgetOmitted:'预算不足，未载入 {count} 项。需要时可检索。',
    budgetWriteError:'无法保存预算，请重新加载后核对。',
    library:'记忆库位置', libraryPath:'目录路径', libraryBrowse:'浏览目录', libraryReset:'使用默认路径',
    librarySaved:'已切换记忆库。', libraryDefault:'已恢复默认路径。', libraryLoadError:'读不到当前路径。',
    libraryEnter:'请输入记忆库的绝对目录路径。', folderUp:'上一级', folderUse:'选择当前目录',
    folderEmpty:'没有子目录。', folderRetry:'重新读取',
    folderPlaces:{home:'主目录', data:'插件目录', shared:'共享存储', mounted:'挂载目录', root:'文件系统根目录'},
    libraryChanged:'记忆库已在另一处切换。请重新加载后再操作。', libraryReload:'重新加载面板',
    transfer:'备份与恢复', transferLibrary:'当前记忆库', transferExport:'准备备份', transferDownload:'下载 ZIP',
    transferSensitive:'整库 ZIP 包含普通记忆、附件、历史和密封保险箱。请妥善保管。',
    transferReady:'备份已准备好。', transferPreparing:'正在打包记忆库…', transferArchive:'备份 ZIP',
    transferMode:'导入方式', transferMerge:'合并到当前库', transferReplace:'替换当前库',
    transferMergeHint:'相同条目会去重，发现冲突时导入会停止。',
    transferReplaceHint:'此操作会用 ZIP 内容替换当前库。导入前请停止其他会话向此库写入。',
    transferPreview:'预演导入', transferPreviewing:'正在校验 ZIP 并预演导入…', transferVerified:'预演通过',
    transferTarget:'目标', transferFiles:'归档文件', transferBytes:'归档数据量', transferAdded:'导入记录', transferDedup:'重复记录',
    transferApplyMerge:'确认合并', transferApplyReplace:'确认替换', transferApplying:'正在导入…',
    transferDone:'导入完成。', transferNoChange:'当前库已包含相同数据。', transferBackup:'原库备份',
    transferReceipt:'预演回执', transferStale:'这份预演已失效。请重新预演。',
    transferLarge:'请选择不超过 8 GiB 的 ZIP。', transferRefreshFailed:'导入已完成。暂时无法刷新记忆列表。',
    title:'记忆库', memories:'普通记忆', search:'搜索', keyword:'搜索记忆、凭据标识或用途', filter:'筛选', filterPh:'标识、用途或正文',
    searchError:'检索失败：', noHit:'没有匹配的记忆', empty:'这里还没有记忆', untitled:'无标题', results:'搜索结果',
    vault:'凭据库', vaultSub:'独立保险箱 · 不计入普通记忆', vaultEmpty:'保险箱是空的', vaultNoHit:'没有匹配的凭据', incomplete:'部分凭据未能参与搜索。',
    plane:'平面', titleField:'标题', bodyField:'正文', readWhen:'何时读取', purpose:'用途', ident:'标识', size:'大小',
    saveMem:'新建记忆', saveVault:'新建凭据', save:'保存', detail:'详情', edit:'编辑', cancel:'取消', back:'返回', close:'关闭',
    prev:'上一页', next:'下一页', retry:'重试', loading:'正在读取…', saving:'正在保存…', saved:'已保存', deleting:'正在删除…', deleted:'已删除',
    remove:'永久删除', confirmDelete:'永久删除', confirmVault:'永久删除这条凭据？此操作无法撤销。',
    deleteUnknown:'删除结果不明，请先核对，勿重试。', deleteFailed:'删除失败：', deleteUnavailable:'无法确认当前版本。请重新打开详情。', deleteConflict:'这条记录或附件已更改。请重新打开详情，核对后再删除。',
    deleteMissing:'这条记录已不存在。', deleteUnsupported:'当前无法安全地删除这条记录。', discard:'放弃未保存的更改？',
    conflict:'这条记录已更改。草稿仍在，请复制所需内容后重新打开详情。', duplicate:'标识已存在，请从列表打开后编辑。',
    vaultError:'暂时无法读取凭据库。', vaultCountError:'凭据数量暂时不可用。',
    fail:'操作失败：', invalid:'服务器返回的数据无效', needBoth:'请填写标题与正文', needVault:'请填写标识、用途与正文', injectUnavailable:'读不到注入快照',
    planes:{soul:'自身原则',rules:'硬规则',profile:'用户画像',explicit:'明确要点',long_term:'长期事实',episodic:'事件记录'},
  } : {
    batch:'Batch maintenance', batchNames:{update:'Edit',move:'Move',delete:'Permanently delete'}, batchTarget:'Scope', batchPlane:'Current page of the selected plane', batchIds:'Complete IDs, one per line', batchConfirm:'Apply this preview', batchTitle:'New title (blank keeps current)', batchReadWhen:'New read when (blank keeps current)', batchBody:'New body (blank keeps current)', batchPreview:'Preview', batchNext:'Preview next page', batchChanged:'Review the receipt before continuing.',
    attachments:'Attachments', attachmentEmpty:'This record has no attachments.', upload:'Upload', download:'Download', removeAttachment:'Permanently remove',
    budget:'Snapshot budget (UTF-8 bytes)', budgetReset:'Restore default', budgetCurrent:'Current', budgetDefault:'Default', budgetRange:'Allowed range',
    budgetSaved:'Budget saved.', budgetRestored:'Default budget restored.', budgetError:'Enter a whole number within the allowed range.', previewRetry:'Reload preview',
    budgetLoadError:'Cannot read the snapshot budget.', budgetOmitted:'{count} snapshot items did not fit. Search for them as needed.',
    budgetWriteError:'Could not save the budget. Reload it to check.',
    library:'Library location', libraryPath:'Directory path', libraryBrowse:'Browse folders', libraryReset:'Use default path',
    librarySaved:'Library switched.', libraryDefault:'Default path restored.', libraryLoadError:'Cannot read the current path.',
    libraryEnter:'Enter an absolute path to the library directory.', folderUp:'Up one level', folderUse:'Select current folder',
    folderEmpty:'No subfolders.', folderRetry:'Reload',
    folderPlaces:{home:'Home', data:'Plugin data', shared:'Shared storage', mounted:'Mounted volumes', root:'File system root'},
    libraryChanged:'The library changed elsewhere. Reload the panel before continuing.', libraryReload:'Reload panel',
    transfer:'Backup & restore', transferLibrary:'Current library', transferExport:'Prepare backup', transferDownload:'Download ZIP',
    transferSensitive:'The ZIP includes memories, attachments, history, and the sealed vault. Keep it somewhere private.',
    transferReady:'Your backup is ready.', transferPreparing:'Preparing the library ZIP…', transferArchive:'Backup ZIP',
    transferMode:'Import mode', transferMerge:'Merge into this library', transferReplace:'Replace this library',
    transferMergeHint:'Identical records are reused. Import stops if a conflict is found.',
    transferReplaceHint:'The ZIP contents will replace the current library. Stop writes from other sessions before importing.',
    transferPreview:'Preview import', transferPreviewing:'Checking the ZIP and previewing the import…', transferVerified:'Preview passed',
    transferTarget:'Destination', transferFiles:'Files in ZIP', transferBytes:'Archived data', transferAdded:'Records to import', transferDedup:'Duplicate records',
    transferApplyMerge:'Confirm merge', transferApplyReplace:'Confirm replacement', transferApplying:'Importing…',
    transferDone:'Import complete.', transferNoChange:'This library already contains the same data.', transferBackup:'Previous library backup',
    transferReceipt:'Preview receipt', transferStale:'This preview has expired. Preview the import again.',
    transferLarge:'Choose a ZIP of 8 GiB or less.', transferRefreshFailed:'Import completed. The memory list could not be refreshed.',
    title:'Memory', memories:'Memories', search:'Search', keyword:'Memories, credential names or purposes', filter:'Filter', filterPh:'Name, purpose or content',
    searchError:'Search failed: ', noHit:'No matching memories', empty:'No memories here yet', untitled:'Untitled', results:'Search results',
    vault:'Vault', vaultSub:'Stored separately from memories', vaultEmpty:'Vault is empty', vaultNoHit:'No matching credentials', incomplete:'Some credentials could not be searched.',
    plane:'Plane', titleField:'Title', bodyField:'Body', readWhen:'Read when', purpose:'Purpose', ident:'Name', size:'Size',
    saveMem:'New memory', saveVault:'New credential', save:'Save', detail:'Details', edit:'Edit', cancel:'Cancel', back:'Back', close:'Close',
    prev:'Previous', next:'Next', retry:'Retry', loading:'Loading…', saving:'Saving…', saved:'Saved', deleting:'Deleting…', deleted:'Deleted',
    remove:'Permanently delete', confirmDelete:'Permanently delete', confirmVault:'Permanently delete this credential? This cannot be undone.',
    deleteUnknown:'Deletion could not be verified. Check the record and its attachments before doing anything else.', deleteFailed:'Delete failed: ', deleteUnavailable:'Version unavailable. Reopen details.', deleteConflict:'This record or its attachments changed. Reopen the detail and review it before deleting.',
    deleteMissing:'This record no longer exists.', deleteUnsupported:'This record cannot be safely deleted right now.', discard:'Discard unsaved changes?',
    conflict:'The record has changed. Copy your draft before reopening the detail.', duplicate:'That name already exists. Open the credential to edit it.',
    vaultError:'Vault unavailable.', vaultCountError:'Credential count unavailable.',
    fail:'Failed: ', invalid:'Invalid server response', needBoth:'Title and body are required', needVault:'Name, purpose and body are required', injectUnavailable:'Cannot read the injection snapshot',
    planes:{soul:'Principles',rules:'Rules',profile:'Profile',explicit:'Explicit',long_term:'Long-term',episodic:'Episodes'},
  }) }
}

// 宿主使用实际主题别名。独立浏览器地址没有主题服务，只在该文档定义本地色板。
const standalonePalette = `
html,body{margin:0;height:100%;color-scheme:light dark;font-family:-apple-system,system-ui,"PingFang SC",sans-serif}
:root{--dsw-alias-bg-module-platform:#f2f2f7;--dsw-alias-bg-layer-2:#fff;--dsw-alias-label-primary:#18181b;--dsw-alias-label-secondary:#5d5d66;--dsw-alias-border-l2:#dcdce1;--dsw-alias-link:#0061cb;--dsw-alias-interactive-bg-hover:#e9eef6;--dsw-alias-state-error-primary:#bc2526;--dsw-alias-label-on-color:white;--dsw-alias-button-info-fill:#0061cb}
@media(prefers-color-scheme:dark){:root{--dsw-alias-bg-module-platform:#101012;--dsw-alias-bg-layer-2:#1e1e22;--dsw-alias-label-primary:#f2f2f7;--dsw-alias-label-secondary:#b2b2bb;--dsw-alias-border-l2:#38383d;--dsw-alias-link:#69afff;--dsw-alias-interactive-bg-hover:#2d3037;--dsw-alias-state-error-primary:#ff7771;--dsw-alias-button-info-fill:#125fac}}
`
const panelStyles = `
*{box-sizing:border-box}
[hidden],.hidden{display:none!important}
#book{--bg:var(--dsw-alias-bg-module-platform);--panel:var(--dsw-alias-bg-layer-2);--ink:var(--dsw-alias-label-primary);--muted:var(--dsw-alias-label-secondary);--line:var(--dsw-alias-border-l2);--link:var(--dsw-alias-link);--danger:var(--dsw-alias-state-error-primary);display:flex;flex-direction:column;height:100%;min-width:0;background:var(--bg);color:var(--ink);font:inherit;font-size:15px;line-height:1.45;text-align:start;overflow-wrap:anywhere;isolation:isolate}
#book :is(input,textarea,select,button){font:inherit;color:inherit;min-width:0;margin:0;border:0;border-radius:10px}
#book :is(input,textarea,select){padding:9px 11px;background:var(--panel);width:100%;min-height:42px;box-shadow:inset 0 0 0 1px var(--line)}
#book textarea{resize:vertical;min-height:clamp(128px,25dvh,260px);line-height:1.55;white-space:pre-wrap}
#book #er{min-height:62px;height:62px}
#book :is(#ep,#vp){min-height:44px;height:44px}
#book button,summary{display:inline-flex;align-items:center;justify-content:center;cursor:pointer;min-height:42px;padding:6px 11px;touch-action:manipulation;background:transparent;color:var(--link);font-weight:500}
#book .primary{background:var(--dsw-alias-button-info-fill);color:var(--dsw-alias-label-on-color)}
#book .danger,.err{color:var(--danger)}
#book button:disabled{opacity:.55;cursor:default}
#book :focus-visible{outline:2px solid var(--link);outline-offset:1px}
#book .group :is(button,summary):focus-visible{outline-offset:-3px}
@media(hover:hover){#book :is(button:enabled,summary):hover{background:var(--dsw-alias-interactive-bg-hover)}#book button.primary:enabled:hover{background:var(--dsw-alias-button-info-hover,var(--dsw-alias-button-info-fill))}}
@media(pointer:coarse){#book :is(input,textarea,select){font-size:16px}#book button,summary{min-height:44px}}
header{flex:none;background:var(--panel);border-bottom:1px solid var(--line);padding-top:env(safe-area-inset-top)}
.bar,.wrap{width:100%;max-width:690px;margin:0 auto;padding-inline:max(12px,env(safe-area-inset-left)) max(12px,env(safe-area-inset-right))}
.bar,.actions,.fieldrow,.pages,.stat{display:flex;align-items:center;gap:6px}
.bar{min-height:48px;padding-block:3px;flex-wrap:wrap}
h1{flex:1;min-width:0;margin:0;font-size:17px;font-weight:650;line-height:1.3;letter-spacing:-.02em}
#book .bar button{padding-inline:7px;font-size:14px}
#book :where(button,input,textarea,select){scroll-margin-block:12px}
#book #back{padding-left:0;gap:5px}
#book .chev{width:8px;height:8px;flex:none;border:solid currentColor;border-width:1.6px 1.6px 0 0;transform:rotate(45deg);margin-right:3px;opacity:.65}
#book #back .chev{transform:rotate(225deg);margin-left:5px;margin-right:0}
.screen{min-height:0;overflow:auto;overscroll-behavior:contain;scroll-padding-block:8px;flex:1;scrollbar-gutter:stable}
.wrap{padding-top:12px;padding-bottom:max(16px,env(safe-area-inset-bottom))}
.group{border-radius:13px;background:var(--panel);overflow:hidden}
.group:empty,.err:empty,.hint:empty,.pages:empty,.notice:empty{display:none}
#book .row,#book .item,summary{display:flex;width:100%;text-align:start;justify-content:flex-start;align-items:center;gap:11px;padding:9px 14px;min-height:44px;border-radius:0;position:relative;color:var(--ink)}
#book .row:not(:last-child)::after,#book .item:not(:last-child)::after,details:not(:last-child)::after{content:'';position:absolute;inset:auto 0 0 14px;height:1px;background:var(--line)}
#book .row:not(:last-child)::after{left:50px}
@media(min-resolution:2dppx){#book .row::after,#book .item::after,details::after{transform:scaleY(.5)}}
.row .name,.txt{flex:1;min-width:0}
.row .symbol{flex:none;width:25px;height:25px;display:grid;place-items:center;border-radius:7px;color:var(--link);background:color-mix(in srgb,var(--link) 10%,transparent)}
.row .name,.t{font-weight:500}
.t,.m{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.m,.count,.stat,.hint,.err,.notice,label,.meta,.bytes{font-size:13px;color:var(--muted)}
.m{margin-top:2px;font-weight:400}
.bytes,.count,.stat,.pages{font-variant-numeric:tabular-nums;font-weight:400}
.count{font-size:14px}
.stat,.actions,.pages{justify-content:space-between}
.stat{margin:10px 6px 6px;flex-wrap:wrap}
.stat b{font-weight:500;color:var(--ink)}
.fieldrow{gap:8px;align-items:stretch}
.fieldrow button{flex:none}
.hint,.err,.notice{margin:7px 3px;line-height:1.5}
.err{color:var(--danger)}
.notice{color:var(--link)}
progress{display:block;width:100%;height:3px;border:0;accent-color:var(--link)}
.pages{position:sticky;bottom:0;padding-bottom:env(safe-area-inset-bottom);background:var(--bg);font-size:14px;flex-wrap:wrap}
.pages button:only-child{margin-inline:auto}
#tools,#credential,#vlist{margin-top:12px}
#book .group>.hint,#book .group>.err{padding:9px 12px;margin:0}
summary{list-style:none;justify-content:space-between}
summary::-webkit-details-marker{display:none}
summary::after{content:'';width:7px;height:7px;transform:rotate(135deg);border:solid var(--muted);border-width:1.5px 1.5px 0 0;margin-right:2px}
details{position:relative}
details[open] summary::after{transform:rotate(-45deg)}
.inner{padding:0 13px 13px}
label{display:block;margin:10px 2px 4px}
#book .inner button{margin-top:10px}
#dt{font-size:17px;font-weight:600;margin:0 0 10px;line-height:1.4}
.meta{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 12px;margin-bottom:12px}
.meta b{font-weight:400}
.meta span{color:var(--ink);white-space:pre-wrap}
.body{white-space:pre-wrap;margin:0;padding:12px 14px;line-height:1.65;overflow-wrap:anywhere;user-select:text}
#inject-text{max-height:48dvh;overflow:auto;font-size:13px;padding:8px 2px}
#snapshot-budget{border-block-end:1px solid var(--line);padding-bottom:12px;margin-bottom:12px}
#snapshot-budget .actions{justify-content:flex-start;flex-wrap:wrap}
#snapshot-budget-input{max-width:15em;font-variant-numeric:tabular-nums}
#dconfirm{padding:12px 14px;margin-bottom:10px;border:1px solid var(--line)}
#dconfirmtext{margin:0 0 6px}
#library-settings .actions{justify-content:flex-start;flex-wrap:wrap}
#book #library-path{font-family:ui-monospace,monospace}
#book #library-browse{margin-top:0}
#transfer-panel .actions{justify-content:flex-start;flex-wrap:wrap}
#transfer-library{display:block;margin:3px 2px 9px;font-size:13px;overflow-wrap:anywhere}
#transfer-download{display:inline-flex;align-items:center;min-height:44px;padding-inline:11px;color:var(--link)}
#transfer-form{border-block-start:1px solid var(--line);margin-top:12px;padding-top:4px}
#transfer-result{border:1px solid var(--line);border-radius:10px;padding:11px;margin-top:12px}
#transfer-result h2{font-size:15px;margin:0 0 7px}
#transfer-result dl{margin:0}
#transfer-result dd{margin:0;color:var(--ink);overflow-wrap:anywhere}
#transfer-result :is(code,dd){font-size:13px}
#transfer-result code{overflow-wrap:anywhere}
#transfer-mode-hint.danger{font-weight:500}
@media(max-width:420px){#library-settings .fieldrow{flex-wrap:wrap}#book #library-browse{min-height:38px;padding-inline:4px}}
#folder-dialog{color:var(--ink);background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:16px;width:min(36rem,calc(100% - 24px));max-height:calc(100dvh - 24px);overflow:auto}
#folder-dialog::backdrop{background:#0008}
#folder-dialog h2{font-size:17px;margin:0}
#folder-path{display:block;font-size:.87em;overflow-wrap:anywhere;padding:10px 2px}
#folder-roots{display:flex;align-items:center;flex-wrap:wrap;gap:4px}
#folder-list{max-height:min(32dvh,280px);overflow:auto;border-block:1px solid var(--line)}
#folder-dialog .actions{flex-wrap:wrap;margin-top:10px}
#book #folder-dialog .item{margin-top:0}
#book #library-changed{padding:9px 12px;background:var(--panel);border-bottom:1px solid var(--line)}
#library-changed:not([hidden])~.screen{display:none!important}
#attachment-box,#batch-panel{margin-top:12px}
#attachment-box h3{font-size:15px;margin:0;padding:12px 13px 0}
#attach-tools,#attachment-list li{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
#attach-input{flex:1}
#attachment-list,#batch-receipt{padding:0;margin:10px 0;list-style:none}
#attachment-list li,#batch-receipt li{border-block-end:1px solid var(--line);padding:5px 0}
#attachment-list li:last-child,#batch-receipt li:last-child{border:0}
#attachment-list li span{flex:1}
#batch-receipt code{display:block;overflow-wrap:anywhere;font-size:.8em;color:var(--muted)}
#batch-text,#batch-ids{min-height:78px}
#detail .body{max-width:74ch}
@media(min-width:950px){
  #book.detail-open{display:grid;grid-template-columns:minmax(275px,32%) minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}
  #book.detail-open header{grid-column:1/-1}
  #book.detail-open .bar{max-width:none}
  #book.detail-open #browser[hidden]{display:block!important;border-inline-end:1px solid var(--line)}
  #book.detail-open #detail .wrap{max-width:850px;padding-inline:clamp(16px,2.5vw,32px)}
  #book.detail-open #results .item[aria-current="true"]{background:var(--dsw-alias-interactive-bg-hover)}
}
@media(max-width:360px){.bar,.actions{gap:3px}#book .bar button{padding-inline:4px}.screen{scrollbar-gutter:auto}#book .row,#book .item{gap:9px;padding-inline:12px}}
`

function panelMarkup(t, libraryManaged) {
  const duringStartup = libraryManaged ? ' inert' : ''
  const glyphs = {
    soul:'M12 3l2.75 6 6.5.7-4.8 4.5 1.3 6.7L12 17.5l-5.75 3.4 1.3-6.7-4.8-4.5L9.25 9Z',
    rules:'M12 3l8 3v5c0 4-3 8-8 10-5-2-8-6-8-10V6z M8.5 11.5l2.5 2.6L16 9',
    profile:'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M5 20a7 6 0 0 1 14 0',
    explicit:'M6 4h12v17l-6-4-6 4z',
    long_term:'M4 4h16v4H4z M5 8v12h14V8 M10 12h4',
    episodic:'M4 6h16v14H4z M8 3v5 M16 3v5 M4 11h16 M8 15h2',
    vault:'M5 10h14v10H5z M8 10V7a4 4 0 0 1 8 0v3 M12 14v2',
  }
  const chev = '<span class="chev" aria-hidden="true"></span>'
  const row = (key) => `<button class="row" id="plane-${key}" data-plane="${key}">
    <span class="symbol" aria-hidden="true"><svg viewBox="0 0 24 24" width="17" height="17" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${glyphs[key]}"/></svg></span>
    <span class="name">${t.planes[key] || t.vault}${key === 'vault' ? `<span class="m">${t.vaultSub}</span>` : ''}</span>
    <span class="count" id="count-${key}">—</span>${chev}</button>`
  return `<main id="book" lang="${t.zh ? 'zh-CN' : 'en'}">
  <header><div class="bar">
    <button id="back" hidden>${chev}${t.back}</button><h1 tabindex="-1" id="heading">${t.title}</h1>
    <button hidden id="dedit">${t.edit}</button><button hidden id="ddelete" class="danger">${t.remove}</button>
    <button hidden id="dcancel">${t.cancel}</button><button hidden id="dsave">${t.save}</button>

  </div><progress hidden id="loading" aria-label="${t.loading}"></progress></header>
  <div id="library-changed" hidden>
    <p class="notice" role="alert">${t.libraryChanged}</p>
    <button id="library-reload" type="button" class="primary">${t.libraryReload}</button>
  </div>
  <div class="screen" id="browser"><div class="wrap">
    <div id="search-box" class="fieldrow" role="search"${duringStartup}>
      <input type="search" id="q" maxlength="120" aria-label="${t.keyword}" placeholder="${t.keyword}" autocomplete="off" enterkeyhint="search">
      <button class="primary" id="go">${t.search}</button>
    </div>
    <div class="notice" id="receipt" role="status"></div>
    <div id="home">
      <div class="stat"><span>${t.memories} · <b id="total">—</b></span><span id="planeCount"></span></div>
      <div class="err" id="sub" role="alert"></div><button id="retry" hidden>${t.retry}</button>
      <nav class="group" aria-label="${t.plane}" id="ptable"${duringStartup}>${t.order.map(row).join('')}</nav>
      <div class="group" id="credential"${duringStartup}>${row('vault')}</div>
      <div class="group" id="tools">
        <details id="new-memory"${duringStartup}><summary>${t.saveMem}</summary><div class="inner">
          <label for="wp">${t.plane}</label><select id="wp">${t.order.map(k => `<option value="${k}"${k === 'explicit' ? ' selected' : ''}>${t.planes[k]}</option>`).join('')}</select>
          <label for="wt">${t.titleField}</label><input id="wt" maxlength="160" autocomplete="off">
          <label for="wb">${t.bodyField}</label><textarea id="wb" autocomplete="off"></textarea>
          <label for="wr">${t.readWhen}</label><input id="wr" maxlength="200" autocomplete="off">
          <div class="err" id="werr" role="alert"></div><button class="primary" id="wsave">${t.save}</button>
        </div></details>
        <details id="library-panel"${libraryManaged ? '' : ' hidden'}><summary>${t.library}</summary><div class="inner">
          <form id="library-settings">
            <label for="library-path">${t.libraryPath}</label>
            <div class="fieldrow">
              <input id="library-path" type="text" autocomplete="off" spellcheck="false" autocapitalize="off" required disabled>
              <button id="library-browse" type="button" disabled>${t.libraryBrowse}</button>
            </div>
            <div class="actions">
              <button id="library-save" type="submit" class="primary" disabled>${t.save}</button>
              <button id="library-reset" type="button" disabled>${t.libraryReset}</button>
              <button id="library-retry" type="button" hidden>${t.retry}</button>
            </div>
            <div id="library-error" class="err" role="alert"></div>
            <div id="library-status" class="notice" role="status"></div>
          </form>
        </div></details>
        ${t.transferEnabled ? `<details id="transfer-panel"><summary>${t.transfer}</summary><div class="inner">
          <label for="transfer-library">${t.transferLibrary}</label>
          <output id="transfer-library"></output>
          <p class="hint">${t.transferSensitive}</p>
          <div class="actions">
            <button id="transfer-export" type="button" disabled>${t.transferExport}</button>
            <a id="transfer-download" hidden download>${t.transferDownload}</a>
          </div>
          <form id="transfer-form">
            <label for="transfer-file">${t.transferArchive}</label>
            <input id="transfer-file" type="file" accept=".zip,application/zip" required disabled>
            <label for="transfer-mode">${t.transferMode}</label>
            <select id="transfer-mode" aria-describedby="transfer-mode-hint" disabled>
              <option value="merge">${t.transferMerge}</option>
              <option value="replace">${t.transferReplace}</option>
            </select>
            <p class="hint" id="transfer-mode-hint">${t.transferMergeHint}</p>
            <div class="actions">
              <button id="transfer-preview" type="submit" disabled>${t.transferPreview}</button>
              <button id="transfer-apply" class="primary" type="button" hidden disabled>${t.transferApplyMerge}</button>
            </div>
            <section id="transfer-result" aria-labelledby="transfer-result-title" hidden>
              <h2 id="transfer-result-title"></h2>
              <dl class="meta" id="transfer-facts"></dl>
            </section>
          </form>
          <div id="transfer-status" class="notice" role="status"></div>
          <div id="transfer-error" class="err" role="alert"></div>
          <button id="transfer-reload" type="button" hidden>${t.libraryReload}</button>
        </div></details>` : ''}
        <details id="inject-panel"${duringStartup}><summary>${t.injectTitle}</summary><div class="inner">
          <form id="snapshot-budget" novalidate hidden>
            <label for="snapshot-budget-input">${t.budget}</label>
            <input id="snapshot-budget-input" type="number" inputmode="numeric" step="1" required aria-describedby="snapshot-budget-range">
            <div id="snapshot-budget-range" class="hint"></div>
            <div class="actions">
              <button id="snapshot-budget-save" class="primary" type="submit">${t.save}</button>
              <button id="snapshot-budget-reset" type="button">${t.budgetReset}</button>
            </div>
          </form>
          <div id="snapshot-budget-error" class="err" role="alert"></div>
          <div id="snapshot-budget-feedback" class="notice" role="status"></div>
          <div id="inject-note" class="hint" role="status"></div><div id="inject-stats" class="hint"></div>
          <div id="inject-omitted" class="hint"></div>
          <button id="inject-retry" type="button" hidden>${t.previewRetry}</button>
          <button id="inject-detail" disabled>${t.injectDetail}</button>
          <pre class="body hidden" id="inject-text" tabindex="0" aria-label="${t.injectDetail}"></pre>
        </div></details>
      </div>
    </div>
    <div id="memories" hidden>
      <div class="hint" role="status" id="memory-count"></div><div class="group" id="results"></div><div class="pages" id="search-pages"></div>
      <details id="batch-panel" class="group"><summary>${t.batch}</summary><div class="inner">
        <label for="batch-action">${t.batch}</label><select id="batch-action">${Object.entries(t.batchNames).map(([key,label]) => `<option value="${key}">${label}</option>`).join('')}</select>
        <label for="batch-target">${t.batchTarget}</label><select id="batch-target"><option value="plane">${t.batchPlane}</option><option value="ids">${t.batchIds}</option></select>
        <div id="batch-id-box" hidden><label for="batch-ids">${t.batchIds}</label><textarea id="batch-ids" autocomplete="off" spellcheck="false"></textarea></div>
        <div id="batch-update"><label for="batch-title">${t.batchTitle}</label><input id="batch-title" autocomplete="off" maxlength="160">
          <label for="batch-when">${t.batchReadWhen}</label><input id="batch-when" autocomplete="off" maxlength="200">
          <label for="batch-text">${t.batchBody}</label><textarea id="batch-text" autocomplete="off"></textarea></div>
        <div id="batch-target-plane" hidden><label for="batch-to">${t.plane}</label><select id="batch-to">${t.order.map(k => `<option value="${k}">${t.planes[k]}</option>`).join('')}</select></div>
        <div role="status" id="batch-status" class="hint"></div><ul id="batch-receipt"></ul>
        <div class="actions"><button id="batch-preview" class="primary">${t.batchPreview}</button><button id="batch-apply" hidden>${t.batchConfirm}</button><button id="batch-next" hidden>${t.batchNext}</button></div>
      </div></details>
    </div>
    <div id="vault" hidden>
      <div class="fieldrow" role="search">
        <input id="vq" type="search" maxlength="120" placeholder="${t.filterPh}" aria-label="${t.filterPh}" autocomplete="off" spellcheck="false" enterkeyhint="search">
        <button id="vgo" class="primary">${t.filter}</button>
      </div>
      <div class="hint" id="vcount" role="status"></div>
      <details class="group" id="new-vault"><summary>${t.saveVault}</summary><div class="inner">
        <label for="vi">${t.ident}</label><input id="vi" maxlength="160" autocomplete="off" spellcheck="false">
        <label for="vp">${t.purpose}</label><textarea id="vp" rows="1" autocomplete="off" spellcheck="false"></textarea>
        <label for="vb">${t.bodyField}</label><textarea id="vb" autocomplete="off" spellcheck="false"></textarea>
        <div class="err" id="verr" role="alert"></div><button class="primary" id="vsave">${t.save}</button>
      </div></details>
      <div id="vlist" class="group"></div><div class="pages" id="vault-pages"></div>
    </div>
    <button id="list-retry" hidden>${t.retry}</button>
  </div></div>
  <div id="detail" class="screen" hidden><div class="wrap">
    <div class="notice" id="dstatus" role="status"></div><div class="err" id="derr" role="alert"></div>
    <button id="detail-retry" hidden>${t.retry}</button>
    <h2 id="dt"></h2><div class="meta" id="dm"></div>
    <div id="dconfirm" class="group hidden" role="group" aria-labelledby="dconfirmtext">
      <p id="dconfirmtext"></p><div class="actions"><button id="dkeep">${t.cancel}</button><button class="danger" id="dremove">${t.confirmDelete}</button></div>
    </div>
    <div class="body group" id="db"></div><div id="de" hidden></div>
    <section class="group" id="attachment-box" aria-labelledby="attachment-title" hidden>
      <h3 id="attachment-title">${t.attachments}</h3><div class="inner">
        <ul id="attachment-list"></ul><div id="attachment-status" class="hint" role="status"></div>
        <label for="attach-input">${t.upload}</label><div id="attach-tools"><input type="file" id="attach-input"><button id="attach-upload">${t.upload}</button></div>
      </div>
    </section>
  </div></div>
  <dialog id="folder-dialog" aria-labelledby="folder-title">
    <h2 id="folder-title">${t.libraryBrowse}</h2>
    <code id="folder-path"></code>
    <div id="folder-roots"></div>
    <button id="folder-up" type="button" disabled>${t.folderUp}</button>
    <div id="folder-list" class="group"></div>
    <div id="folder-status" class="hint" role="status"></div>
    <div id="folder-error" class="err" role="alert"></div>
    <button id="folder-retry" type="button" hidden>${t.folderRetry}</button>
    <div class="actions">
      <button id="folder-cancel" type="button">${t.cancel}</button>
      <button id="folder-use" type="button" class="primary" disabled>${t.folderUse}</button>
    </div>
  </dialog>
</main>`
}

// 新建、编辑和 HTTP 路由共用。用途用单行高度的 textarea，避免普通 input
// 在粘贴时悄悄去掉换行；先检查原始值，再做首尾空格规范化。
function vaultFormatProblem(purpose, body) {
  if (/[\r\n]/.test(purpose)) return 'vaultSingleLine'
  if (/[\p{White_Space}\uFEFF]$/u.test(body)) return 'vaultBodyEnd'
  return ''
}

export function pageHtml(locale = 'zh-CN', scriptNonce = randomBytes(18).toString('base64'), libraryManaged = false, transferEnabled = false) {
  const t = { ...copy(locale), libraryManaged, transferEnabled: libraryManaged && transferEnabled }
  return `<!doctype html><html lang="${t.zh ? 'zh-CN' : 'en'}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${t.title}</title><style nonce="${scriptNonce}">${standalonePalette}${panelStyles}</style></head>
<body>${panelMarkup(t, libraryManaged)}<script nonce="${scriptNonce}">(${bootstrap})(${runPanel},${JSON.stringify(t)},${vaultFormatProblem});</script></body></html>`
}

function bootstrap(run, labels, checkVault) {
  function request(path, options = {}) {
    const headers = new Headers(options.headers)
    headers.set('x-aurorix-request', '1')
    return fetch(path, { ...options, headers, credentials: 'omit', cache: 'no-store' })
  }
  run(document, labels, checkVault, request)
}

// 页面内容使用 textContent 或转义后渲染。
function runPanel(root, T, checkVault, fetchPanel) {
  const $ = id => root.getElementById(id)
  const esc = v => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
  const hide = (id, hidden) => { $(id).hidden = hidden }
  const focus = id => $(id).focus?.({ preventScroll: true })
  const controller = new AbortController()
  const signal = controller.signal
  let view = 'home', activeRow, rowIndex, detail, editing = false, confirming = false, stale = false, busy = false
  let listEpoch = 0, detailEpoch = 0, stateEpoch = 0, injectionEpoch = 0
  let pageOffset = 0, query = '', vaultFilter = '', listLoading = false, rowNodes = []
  let librarySettings, librarySaving = false, folderLocation, folderEpoch = 0, folderRequest
  let transferPreview
  const pageSize = 20
  const loading = active => hide('loading', !active)
  const totalText = n => T.zh ? `共 ${n} 条` : `${n} ${n === 1 ? 'record' : 'records'}`
  const subtitle = () => view === 'home' ? T.title : view === 'search' ? T.results : view === 'vault' ? T.vault : T.planes[view]
  const hasDetail = () => Boolean(activeRow)
  const dirty = () => editing && ($('eb').value !== detail.body || (detail.kind === 'vault' ? $('ep').value !== detail.purpose
    : $('et').value !== detail.title || $('er').value !== detail.readWhen))
  const discard = () => !dirty() || window.confirm(T.discard)
  function dispose() {
    ++listEpoch; ++detailEpoch; ++stateEpoch; ++injectionEpoch
    controller.abort()
    detail = activeRow = null
  }
  async function request(path, options = {}) {
    const headers = new Headers(options.headers)
    const version = librarySettings?.libraryVersion
    if (T.libraryManaged && !version &&
        !(path.startsWith('/api/library-settings?') && options.method === undefined)) throw new Error(T.libraryLoadError)
    if (version) headers.set('x-aurorix-library', version)
    const response = await fetchPanel(path, { ...options, headers })
    if (response.status === 409) {
      const problem = await response.clone().json().catch(() => null)
      if (problem?.code === 'library_changed' && !signal.aborted) {
        dispose()
        if ($('folder-dialog').open) $('folder-dialog').close()
        hide('library-changed', false)
        loading(false)
        focus('library-reload')
      }
    }
    return response
  }
  $('library-reload').onclick = () => window.location.reload()
  async function api(name, body, suffix = '') {
    const opt = body === undefined ? {} : { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body) }
    const r = await request('/api/' + encodeURIComponent(name) + suffix, { ...opt, signal })
    let data
    try { data = await r.json() } catch { throw new Error(r.ok ? T.invalid : 'HTTP ' + r.status) }
    if (!r.ok || data?.ok === false) throw Object.assign(new Error(data?.reason || 'HTTP ' + r.status), { code: data?.code })
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(T.invalid)
    return data
  }

  function renderCounts(s) {
    const valid = !s.statsError && Number.isSafeInteger(s.total) && s.total >= 0 && s.planes
    $('total').textContent = valid ? String(s.total) : '—'
    for (const key of T.order) $('count-' + key).textContent = valid && Number.isSafeInteger(s.planes[key]) ? String(s.planes[key]) : '—'
    if (Object.hasOwn(s, 'vaultCount')) $('count-vault').textContent = String(s.vaultCount)
    const n = T.order.length + (s.hasCredentialPlane ? 1 : 0)
    $('planeCount').textContent = valid ? (T.zh ? `${n} 个平面` : `${n} planes`) : ''
    $('sub').textContent = !valid ? T.fail + (s.statsError || T.invalid) : s.vaultCountError ? T.vaultCountError : ''
    hide('retry', Boolean(valid) && !s.vaultCountError)
  }
  async function overview() {
    const epoch = ++stateEpoch
    if (view === 'home') loading(true)
    try {
      const s = await api('state', undefined, '?summary=1')
      if (epoch === stateEpoch) renderCounts({ vaultCount: '—', ...s })
      return !s.statsError && Number.isSafeInteger(s.total) && s.total >= 0 && Boolean(s.planes)
    } catch (e) {
      if (epoch === stateEpoch) renderCounts({ statsError: e.message, vaultCount: '—' })
      return false
    }
    finally { if (epoch === stateEpoch && view === 'home') loading(false) }
  }
  function navigate(next) {
    view = next
    ++listEpoch
    ++stateEpoch
    listLoading = false
    rowNodes = []
    resetBatch()
    $('batch-panel').open = false
    $('heading').textContent = subtitle()
    hide('home', next !== 'home'); hide('search-box', next !== 'home' && next !== 'search')
    hide('vault', next !== 'vault'); hide('memories', next === 'home' || next === 'vault')
    hide('back', next === 'home'); hide('list-retry', true)
    $('receipt').textContent = ''
    $('browser').scrollTop = 0
    if (next !== 'home') $('inject-panel').open = false
    $('batch-target').value = next === 'search' ? 'ids' : 'plane'
    $('batch-target').disabled = next === 'search'
    batchSettings()
    focus('heading')
  }
  function goHome() {
    const previous = view
    if (previous === 'vault') {
      if (['vi','vp','vb'].some(id => $(id).value) && !window.confirm(T.discard)) return
      for (const id of ['vi','vp','vb','vq']) $(id).value = ''
      vaultFilter = ''
      $('new-vault').open = false
      $('verr').textContent = ''
    }
    navigate('home')
    for (const id of ['vlist','results','search-pages','vault-pages']) $(id).textContent = ''
    focus(previous === 'search' ? 'go' : 'plane-' + previous)
    return overview()
  }
  function back() {
    if (busy) return
    if (confirming) return cancelDelete()
    if (editing) return cancelEdit()
    if (hasDetail()) return closeDetail()
    if (view !== 'home') return goHome()
  }
  $('back').onclick = back
  $('retry').onclick = overview
  $('book').addEventListener('keydown', e => {
    if (e.isComposing || e.defaultPrevented || $('folder-dialog').open) return
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); back() }
    if (editing && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); $('dsave').click() }
  })
  for (const key of [...T.order, 'vault']) $('plane-' + key).onclick = () => {
    if (busy) return
    navigate(key)
    return loadPage(0)
  }

  function renderRows(el, rows, emptyText) {
    if (!rows.length) { el.innerHTML = `<div class="hint">${esc(emptyText)}</div>`; return }
    const vault = view === 'vault'
    el.innerHTML = rows.map((row, i) => {
      const name = vault ? row.ident : row.title || T.untitled
      const plane = row.kind === 'vault' ? T.vault : T.planes[row.plane]
      const line = vault ? row.purpose : [view === 'search' && plane, row.preview].filter(Boolean).join(' · ')
      return `<button class="item" data-${vault ? 'v' : 'i'}="${i}" title="${esc(name)}"><span class="txt"><span class="t">${esc(name)}</span>` +
        (line ? `<span class="m">${esc(line)}</span>` : '') + '</span>' +
        (vault ? `<span class="bytes">${Number(row.bytes) || 0} B</span>` : '') + '<span class="chev" aria-hidden="true"></span></button>'
    }).join('')
    rowNodes = [...el.querySelectorAll('.item')]
    rowNodes.forEach((node, i) => {
      node.onclick = () => openDetail(rows[i], i)
    })
  }
  function renderPages(el, total, limit) {
    const add = (label, offset) => {
      const button = document.createElement('button')
      button.textContent = label
      button.onclick = () => loadPage(offset)
      el.appendChild(button)
    }
    if (pageOffset > 0) add(T.prev, Math.max(0, pageOffset - limit))
    if (pageOffset + limit < total) add(T.next, pageOffset + limit)
  }
  const listId = () => view === 'vault' ? 'vlist' : 'results'
  function focusRow() {
    const item = rowNodes[Math.min(rowIndex, rowNodes.length - 1)]
    if (item?.focus) item.focus()
    else focus('back')
  }
  async function loadPage(offset, keepPosition = false) {
    const epoch = ++listEpoch
    const vault = view === 'vault', search = view === 'search'
    const list = $(listId()), count = $(vault ? 'vcount' : 'memory-count'), pages = $(vault ? 'vault-pages' : 'search-pages')
    const pos = keepPosition ? $('browser').scrollTop : 0
    listLoading = true
    rowNodes = []
    if (!hasDetail()) loading(true)
    pageOffset = offset
    count.textContent = T.loading
    list.textContent = ''; pages.textContent = ''; hide('list-retry', true)
    if (!keepPosition) { $('receipt').textContent = ''; $('browser').scrollTop = 0 }
    try {
      const result = vault ? await api('vault-list', { query: vaultFilter, limit: pageSize, offset })
        : search ? await api('search', offset ? { query, offset } : { query })
        : await api('list', { plane: view, limit: pageSize, offset })
      if (epoch !== listEpoch) return
      const rows = search ? result.hits : result.items
      const total = search ? result.searchTotal : result.total
      const limit = result.limit || pageSize
      if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new Error(T.invalid)
      // 删除尾页最后一行或并发删改后，直接回到仍存在的最后一页。
      if (offset > 0 && offset >= total) return loadPage(Math.max(0, Math.floor((total - 1) / limit) * limit), keepPosition)
      if (search) renderCounts(result)
      if (!search && !vaultFilter) $('count-' + view).textContent = String(total)
      const page = total > limit ? ` · ${Math.floor(offset / limit) + 1} / ${Math.ceil(total / limit)}` : ''
      count.textContent = totalText(total) + page + (result.incomplete ? ' · ' + T.incomplete : '')
      renderRows(list, rows, vault ? (vaultFilter ? T.vaultNoHit : T.vaultEmpty) : search ? T.noHit : T.empty)
      renderPages(pages, total, limit)
      $('browser').scrollTop = pos
      if (!hasDetail()) { if (keepPosition) focusRow(); else focus('heading') }
    } catch (e) {
      if (epoch !== listEpoch) return
      count.textContent = ''
      const message = e.code === 'vault_unavailable' ? T.vaultError : (search ? T.searchError : T.fail) + e.message
      list.innerHTML = `<div class="err" role="alert">${esc(message)}</div>`
      hide('list-retry', false)
    } finally {
      if (epoch === listEpoch) { listLoading = false; if (!hasDetail()) loading(false) }
    }
  }
  $('list-retry').onclick = () => loadPage(pageOffset)
  $('go').onclick = () => {
    if (busy || (editing && !discard())) return
    if (detail) closeDetail()
    query = $('q').value.trim()
    navigate(query ? 'search' : 'long_term')
    return loadPage(0)
  }
  $('vgo').onclick = () => {
    if (busy || (editing && !discard())) return
    if (detail) closeDetail()
    vaultFilter = $('vq').value.trim()
    return loadPage(0)
  }
  for (const [input, button] of [['q','go'],['vq','vgo']]) $(input).addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $(button).click() }
  })

  function deleteTarget() {
    if (!detail || stale) return null
    if (detail.kind === 'vault') return typeof detail.version === 'string' && detail.version.trim() !== ''
      ? { action:'vault-delete', body:{ ident: detail.id, expectedVersion: detail.version } } : null
    return Number.isSafeInteger(detail.revision) && detail.revision > 0
      ? { action:'delete', body:{ id: detail.id, plane: detail.plane, revision: detail.revision } } : null
  }
  function updateActions() {
    hide('dedit', !detail || editing); hide('ddelete', !detail || editing)
    hide('dsave', !editing); hide('dcancel', !editing)
    $('dconfirm').classList.toggle('hidden', !confirming)
    $('dedit').disabled = busy || !deleteTarget()
    $('ddelete').disabled = busy || !deleteTarget()
    $('ddelete').title = !deleteTarget() ? T.deleteUnavailable : ''
    $('dsave').disabled = busy || stale
    for (const id of ['dcancel','dkeep','dremove']) $(id).disabled = busy
    for (const el of $('de').querySelectorAll('input,textarea')) el.disabled = busy
  }
  function setBusy(value, text = '') {
    busy = value
    loading(value)
    if (hasDetail()) { $('dstatus').textContent = text; updateActions() }
    for (const id of ['back','vi','vp','vb','wt','wb','wr','wp','wsave','vsave','batch-action','batch-to','batch-ids','batch-title','batch-when','batch-text','batch-preview','batch-apply','batch-next','attach-input','attach-upload']) $(id).disabled = busy
    $('batch-target').disabled = busy || view === 'search'
    syncLibraryControls()
  }
  function show() {
    const vault = detail.kind === 'vault'
    $('heading').textContent = editing ? T.edit : T.detail
    $('dt').textContent = detail.title || T.untitled
    const fields = vault ? [[T.purpose, detail.purpose], [T.size, `${detail.bytes || 0} B`]]
      : [[T.plane, T.planes[detail.plane] || detail.plane], ['ID', detail.id], [T.readWhen, detail.readWhen]]
    $('dm').innerHTML = fields.filter(([, v]) => v).map(([k,v]) => `<b>${esc(k)}</b><span>${esc(v)}</span>`).join('')
    $('db').textContent = editing ? '' : detail.body || ''
    hide('db', editing); hide('dt', editing); hide('dm', editing); hide('de', !editing)
    $('de').replaceChildren()
    if (editing) {
      const form = vault ? [['ep', T.purpose, detail.purpose]] : [['et', T.titleField, detail.title], ['er', T.readWhen, detail.readWhen]]
      form.push(['eb', T.bodyField, detail.body])
      $('de').innerHTML = form.map(([id, label]) => `<label for="${id}">${esc(label)}</label>` +
        (id === 'et' ? `<input id="${id}" autocomplete="off" spellcheck="false">` : `<textarea id="${id}" autocomplete="off" spellcheck="false"></textarea>`)).join('')
      for (const [id, , value] of form) $(id).value = value || ''
    }
    $('derr').textContent = ''
    $('dstatus').textContent = !deleteTarget() ? T.deleteUnavailable : ''
    $('detail').scrollTop = 0
    updateActions()
    focus(editing ? vault ? 'ep' : 'et' : 'heading')
    hide('attachment-box', vault || editing)
    if (!vault && !editing) void loadAttachments()
  }
  async function openDetail(row, index) {
    if (busy || (detail && !discard())) return
    if (detail) closeDetail()
    const epoch = ++detailEpoch
    activeRow = row; rowIndex = index
    const kind = view === 'vault' || row.kind === 'vault' ? 'vault' : 'memory'
    $('heading').textContent = T.detail
    $('book').classList.add('detail-open')
    const item = rowNodes[index]
    item?.setAttribute('aria-current', 'true')
    hide('attachment-box', true)
    hide('browser', true); hide('detail', false); hide('detail-retry', true)
    $('detail').classList.add('on')
    $('derr').textContent = ''; $('dstatus').textContent = T.loading
    focus('heading'); loading(true)
    try {
      const r = await api('detail', { id: row.id || row.ident, kind })
      if (epoch !== detailEpoch) return
      if (!r.detail || r.detail.kind !== kind) throw new Error(T.invalid)
      detail = r.detail
      show()
    } catch (e) {
      if (epoch === detailEpoch) {
        $('dstatus').textContent = ''
        $('derr').textContent = e.code === 'not_found' ? T.deleteMissing : e.code === 'vault_unavailable' ? T.vaultError : T.fail + e.message
        hide('detail-retry', false)
      }
    } finally { if (epoch === detailEpoch) loading(false) }
  }
  $('detail-retry').onclick = () => openDetail(activeRow, rowIndex)
  function closeDetail() {
    ++detailEpoch
    rowNodes[rowIndex]?.removeAttribute('aria-current')
    activeRow = detail = null
    $('book').classList.remove('detail-open')
    hide('attachment-box', true)
    $('attachment-list').replaceChildren()
    $('attach-input').value = ''
    editing = confirming = stale = false
    $('de').replaceChildren()
    for (const id of ['dt','dm','db','derr','dstatus','dconfirmtext']) $(id).textContent = ''
    $('detail').classList.remove('on')
    hide('detail', true); hide('browser', false)
    $('heading').textContent = subtitle()
    loading(listLoading)
    updateActions(); focusRow()
  }
  function cancelEdit() {
    if (busy || !editing || !discard()) return
    editing = false; show(); focus('dedit')
  }
  $('dcancel').onclick = cancelEdit
  $('dedit').onclick = () => {
    if (!detail || busy || stale || $('dedit').disabled) return
    editing = true; show()
  }
  $('ddelete').onclick = () => {
    const target = deleteTarget()
    if (!target || busy || editing) return
    $('derr').textContent = ''
    // 普通记忆没有第二段确认：删除键本身就是唯一一次点按。凭据仍要在
    // 确认框里再点一次「永久删除」，保险箱不走这条快捷路径。
    if (detail.kind !== 'vault') return remove(target)
    confirming = true
    $('dconfirmtext').textContent = T.confirmVault
    $('dstatus').textContent = ''
    updateActions(); $('dkeep').focus()
  }
  function cancelDelete() {
    if (!confirming || busy) return
    confirming = false; updateActions(); focus('ddelete')
  }
  $('dkeep').onclick = cancelDelete
  async function reloadSource() {
    const reloadCounts = view === 'search' ? null : overview()
    await Promise.all([reloadCounts, loadPage(pageOffset, true)])
  }
  // 删除只发一笔请求。连点第二下时第一笔已把 detail 交给 closeDetail，
  // deleteTarget() 随之失效，不会拿旧 revision 再删一次。
  async function remove(target) {
    if (busy) return
    const epoch = detailEpoch
    setBusy(true, T.deleting)
    try {
      await api(target.action, target.body)
    } catch (e) {
      if (epoch !== detailEpoch) return
      stale = ['conflict', 'not_found', 'unknown'].includes(e.code)
      confirming = false
      $('derr').textContent = e.code === 'conflict' ? T.deleteConflict : e.code === 'not_found' ? T.deleteMissing
        : e.code === 'unknown' ? T.deleteUnknown : e.code === 'unsupported' ? T.deleteUnsupported : T.deleteFailed + e.message
      setBusy(false); focus(stale ? 'back' : 'ddelete')
      return
    }
    if (epoch !== detailEpoch) return
    setBusy(false); closeDetail(); $('receipt').textContent = T.deleted
    return reloadSource()
  }
  $('dremove').onclick = () => {
    const target = deleteTarget()
    if (!confirming || busy || !target) return
    return remove(target)
  }
  $('dsave').onclick = async () => {
    if (!detail || !editing || busy || !deleteTarget()) return
    const epoch = detailEpoch
    const vault = detail.kind === 'vault'
    const value = vault ? { ident: detail.id, purpose: $('ep').value, body: $('eb').value, expectedVersion: detail.version }
      : { id: detail.id, title: $('et').value, readWhen: $('er').value, body: $('eb').value, revision: detail.revision }
    const issue = vault && checkVault(value.purpose, value.body)
    if (issue) { $('derr').textContent = T[issue]; $('detail').scrollTop = 0; return }
    $('derr').textContent = ''
    setBusy(true, T.saving)
    try {
      const r = await api(vault ? 'vault-save' : 'save', value)
      if (epoch !== detailEpoch) return
      if (!r.detail || r.detail.id !== detail.id) throw new Error(T.invalid)
      detail = r.detail; editing = false; setBusy(false); show()
      $('dstatus').textContent = T.saved
      return reloadSource()
    } catch (e) {
      if (epoch !== detailEpoch) return
      stale = e.code === 'conflict' || e.code === 'not_found'
      setBusy(false)
      $('derr').textContent = stale ? T.conflict : T.fail + e.message
      $('detail').scrollTop = 0
    }
  }

  async function create(vault) {
    if (busy) return
    const error = $(vault ? 'verr' : 'werr')
    const value = vault ? { ident: $('vi').value.trim(), purpose: $('vp').value, body: $('vb').value, expectedVersion: null }
      : { plane: $('wp').value, title: $('wt').value.trim(), body: $('wb').value, readWhen: $('wr').value.trim() }
    const issue = vault && checkVault(value.purpose, value.body)
    if (issue) { error.textContent = T[issue]; return }
    if (!value.body.trim() || (vault ? !value.ident || !value.purpose.trim() : !value.title)) {
      error.textContent = vault ? T.needVault : T.needBoth; return
    }
    error.textContent = ''; $('receipt').textContent = ''; setBusy(true)
    try {
      await api(vault ? 'vault-save' : 'write', value)
      if (signal.aborted) return
      for (const id of vault ? ['vi','vp','vb'] : ['wt','wb','wr']) $(id).value = ''
      $(vault ? 'new-vault' : 'new-memory').open = false
      setBusy(false); $('receipt').textContent = T.saved
      $('browser').scrollTop = 0
      if (vault) { vaultFilter = $('vq').value = ''; return reloadSource() }
      focus('plane-' + value.plane)
      return overview()
    } catch (e) {
      if (!signal.aborted) { setBusy(false); error.textContent = vault && e.code === 'conflict' ? T.duplicate : T.fail + e.message }
    }
  }

  let batchGeneration = 0, batchPlan, batchRequest, batchOffset
  function resetBatch() {
    ++batchGeneration
    batchPlan = batchRequest = batchOffset = undefined
    $('batch-receipt').replaceChildren()
    $('batch-status').textContent = ''
    hide('batch-apply', true)
    hide('batch-next', true)
  }
  function batchSettings() {
    const action = $('batch-action').value
    const useIds = view === 'search' || $('batch-target').value === 'ids'
    hide('batch-id-box', !useIds)
    hide('batch-update', action !== 'update')
    hide('batch-target-plane', action !== 'move')
    return { action, useIds }
  }
  for (const id of ['batch-action','batch-target','batch-to','batch-ids','batch-title','batch-when','batch-text']) {
    $(id).addEventListener('input', () => { resetBatch(); batchSettings() })
  }
  $('batch-panel').addEventListener('toggle', batchSettings)
  function renderBatch(result, action) {
    if (!Array.isArray(result?.items)) throw new Error(T.invalid)
    $('batch-receipt').replaceChildren()
    const statuses = T.zh ? {
      planned:'待执行', applied:'已处理', unchanged:'未变更', failed:'失败', conflict:'修订冲突', unknown:'结果不明', not_attempted:'未尝试',
    } : {
      planned:'Planned', applied:'Applied', unchanged:'Unchanged', failed:'Failed', conflict:'Conflict', unknown:'Unverified', not_attempted:'Not attempted',
    }
    for (const item of result.items) {
      const row = document.createElement('li')
      const name = document.createElement('span')
      const ref = document.createElement('code')
      name.textContent = [statuses[item.result] || item.result, item.title || item.before?.title, item.reason].filter(Boolean).join(' · ')
      const targetPlane = item.to_plane || item.after?.plane
      const revision = item.expected_revision ?? item.revision ?? item.before?.revision
      ref.textContent = [item.id, item.from_plane || item.plane, targetPlane && '→ ' + targetPlane, revision && 'r' + revision].filter(Boolean).join(' ')
      row.append(name, ref)
      $('batch-receipt').append(row)
    }
    $('batch-status').textContent = [T.batchNames[action], totalText(result.items.length),
      result.apply ? T.batchChanged : ''].filter(Boolean).join(' · ')
    batchPlan = !result.apply && result.plan ? result.plan : undefined
    batchOffset = Number.isSafeInteger(result.next_offset) ? result.next_offset : undefined
    hide('batch-apply', !batchPlan)
    hide('batch-next', batchOffset === undefined || !!batchPlan)
  }
  async function batchPreview(offset = 0) {
    if (busy || (editing && !discard())) return
    if (detail) closeDetail()
    const { action, useIds } = batchSettings()
    const parameters = { action, ...(useIds ? {ids:$('batch-ids').value.trim().split(/\s+/u).filter(Boolean)} : {plane:view}),
      limit: 20, offset }
    if (action === 'move') parameters.to_plane = $('batch-to').value
    if (action === 'update') {
      parameters.set = Object.fromEntries([['title','batch-title'],['content','batch-text'],['read_when','batch-when']]
        .map(([key, id]) => [key, $(id).value]).filter(([, value]) => value.trim()))
    }
    const generation = ++batchGeneration
    batchPlan = undefined
    hide('batch-apply', true)
    hide('batch-next', true)
    $('batch-status').textContent = T.loading
    try {
      const result = await api('batch', parameters)
      if (batchGeneration !== generation) return
      batchRequest = parameters
      renderBatch(result.result, action)
    } catch (error) {
      if (batchGeneration === generation) $('batch-status').textContent = T.fail + error.message
    }
  }
  $('batch-preview').onclick = () => batchPreview()
  $('batch-next').onclick = () => batchPreview(batchOffset)
  $('batch-apply').onclick = async () => {
    if (!batchPlan || busy || (editing && !discard())) return
    if (detail) closeDetail()
    const generation = batchGeneration
    const params = {action:batchRequest.action, apply:true, plan:batchPlan}
    if (params.action === 'delete' && !window.confirm(T.zh ? '永久删除预演中的记录及库内附件？无法撤销。' : 'Permanently delete these memories and their stored attachments? This cannot be undone.')) return
    batchPlan = undefined
    hide('batch-apply', true)
    setBusy(true)
    try {
      const result = await api('batch', params)
      if (batchGeneration !== generation) return
      renderBatch(result.result, params.action)
      await reloadSource()
    } catch (error) {
      if (batchGeneration === generation) $('batch-status').textContent = T.fail + error.message
    } finally { setBusy(false) }
  }

  async function loadAttachments() {
    const id = detail?.id, epoch = detailEpoch
    const list = $('attachment-list')
    list.replaceChildren()
    $('attachment-status').textContent = T.loading
    try {
      const data = await api('attachment-list', {id})
      if (epoch !== detailEpoch || editing) return
      if (!Array.isArray(data.items)) throw new Error(T.invalid)
      $('attachment-status').textContent = data.items.length ? '' : T.attachmentEmpty
      for (const item of data.items) {
        const row = document.createElement('li')
        const name = document.createElement('span')
        name.textContent = item.name.split('/').at(-1) + ' · ' + item.bytes + ' B'
        const download = document.createElement('button')
        const remove = document.createElement('button')
        download.textContent = T.download
        remove.textContent = T.removeAttachment
        remove.className = 'danger'
        download.onclick = () => downloadAttachment(id, item.name)
        remove.onclick = () => changeAttachment(id, item.name)
        row.append(name, download, remove)
        list.append(row)
      }
    } catch (error) {
      if (epoch === detailEpoch) $('attachment-status').textContent = T.fail + error.message
    }
  }
  async function downloadAttachment(id, name) {
    if (busy) return
    try {
      const response = await request('/api/attachment-download', {
        method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({id,file:name}), signal,
      })
      if (!response.ok) throw new Error((await response.json()).reason || 'HTTP ' + response.status)
      const local = URL.createObjectURL(await response.blob())
      const link = document.createElement('a')
      link.href = local
      link.download = name.split('/').at(-1)
      link.click()
      setTimeout(() => URL.revokeObjectURL(local), 5000)
    } catch (error) { $('attachment-status').textContent = T.fail + error.message }
  }
  async function changeAttachment(id, name) {
    const source = $('attach-input').files?.[0]
    if (!id || busy || (!name && !source)) return
    if (name && !window.confirm(T.zh ? '永久移除此库内附件副本？' : 'Permanently remove this stored attachment?')) return
    if (!name && source.size > 50 * 1024 * 1024) {
      $('attachment-status').textContent = T.zh ? '附件不得超过 50 MiB。' : 'Attachment exceeds 50 MiB.'
      return
    }
    const epoch = detailEpoch
    setBusy(true, T.saving)
    try {
      if (name) await api('attachment-remove', {id,file:name})
      else {
        const args = new URLSearchParams({id, name:source.name})
        const response = await request('/api/attachment-upload?' + args, {
          method:'POST', headers:{'content-type':'application/octet-stream'}, body:source, signal,
        })
        if (!response.ok) throw new Error((await response.json()).reason || 'HTTP ' + response.status)
        $('attach-input').value = ''
      }
      const result = await api('detail', {id,kind:'memory'})
      if (epoch === detailEpoch) { detail = result.detail; show() }
    } catch (error) {
      if (epoch === detailEpoch) $('attachment-status').textContent = T.fail + error.message
    } finally { if (epoch === detailEpoch) setBusy(false) }
  }
  $('attach-upload').onclick = () => changeAttachment(detail?.id)
  $('wsave').onclick = () => create(false)
  $('vsave').onclick = () => create(true)
  const locale = T.zh ? 'zh-CN' : 'en'
  const suffix = '?lang=' + locale
  const formatNumber = new Intl.NumberFormat(locale)
  let budgetSettings, budgetSaving = false

  function syncLibraryControls() {
    const disabled = busy || librarySaving || !librarySettings
    for (const id of ['library-path', 'library-browse', 'library-save']) $(id).disabled = disabled
    $('library-reset').disabled = disabled || librarySettings.path === librarySettings.defaultPath
    if (T.transferEnabled) {
      for (const id of ['transfer-export','transfer-file','transfer-mode']) $(id).disabled = disabled
      $('transfer-preview').disabled = disabled || !$('transfer-file').files?.length
      $('transfer-apply').disabled = disabled || transferPreview?.changed !== true
    }
  }

  function renderLibrarySettings(settings) {
    if (typeof settings.path !== 'string' || typeof settings.defaultPath !== 'string' ||
        typeof settings.libraryVersion !== 'string' || !settings.libraryVersion) throw new Error(T.invalid)
    const switched = librarySettings?.path !== settings.path || librarySettings?.libraryVersion !== settings.libraryVersion
    librarySettings = settings
    const input = $('library-path')
    input.value = settings.path
    input.defaultValue = settings.defaultPath
    input.removeAttribute('aria-invalid')
    if (T.transferEnabled) {
      $('transfer-library').textContent = settings.path
      if (switched) {
        $('transfer-file').value = ''
        $('transfer-mode').value = 'merge'
        clearTransferDownload()
        resetTransferPreview()
      }
    }
    syncLibraryControls()
  }

  async function loadLibrarySettings() {
    hide('library-retry', true)
    $('library-error').textContent = ''
    $('library-status').textContent = T.loading
    try {
      renderLibrarySettings(await api('library-settings', undefined, suffix))
    } catch {
      $('library-error').textContent = T.libraryLoadError
      hide('library-retry', false)
      $('library-panel').open = true
      return
    } finally {
      $('library-status').textContent = ''
    }
    for (const id of ['search-box','ptable','credential','new-memory','inject-panel']) $(id).inert = false
    await overview()
  }

  async function saveLibrarySettings(reset) {
    if (busy || librarySaving || !librarySettings) return
    const input = $('library-path')
    const path = reset ? null : input.value
    $('library-error').textContent = ''
    $('library-status').textContent = ''
    if (!reset && !path.trim()) {
      $('library-error').textContent = T.libraryEnter
      input.setAttribute('aria-invalid', 'true')
      focus('library-path')
      return
    }
    if (!reset && path === librarySettings.path) return
    const drafts = ['wt', 'wb', 'wr']
    if (drafts.some(id => $(id).value) && !window.confirm(T.discard)) return
    librarySaving = true
    setBusy(true)
    $('library-status').textContent = T.saving
    try {
      renderLibrarySettings(await api('library-settings', { path }, suffix))
      for (const id of [...drafts, 'q', 'vq']) $(id).value = ''
      $('new-memory').open = false
      $('werr').textContent = ''
      $('inject-panel').open = false
      ++injectionEpoch
      clearPreview()
      for (const id of ['vlist', 'results', 'search-pages', 'vault-pages']) $(id).replaceChildren()
      query = vaultFilter = ''
      navigate('home')
      renderCounts({ vaultCount: '—' })
      $('sub').textContent = ''
      hide('retry', true)
      await overview()
      $('library-status').textContent = reset ? T.libraryDefault : T.librarySaved
    } catch (error) {
      $('library-status').textContent = ''
      $('library-error').textContent = error.message
      input.setAttribute('aria-invalid', 'true')
    } finally {
      librarySaving = false
      setBusy(false)
      focus('library-path')
    }
  }

  function folderButton({ name, path }, item = false) {
    const button = root.createElement('button')
    button.type = 'button'
    button.textContent = !item && Object.hasOwn(T.folderPlaces, name) ? T.folderPlaces[name] : name
    if (item) button.className = 'item'
    button.onclick = () => readFolders(path)
    return button
  }

  async function readFolders(path) {
    const epoch = ++folderEpoch
    const folderDialog = $('folder-dialog')
    folderRequest = path
    folderLocation = undefined
    $('folder-use').disabled = true
    $('folder-up').disabled = true
    hide('folder-retry', true)
    $('folder-error').textContent = ''
    $('folder-status').textContent = T.loading
    $('folder-path').textContent = path ?? ''
    $('folder-list').replaceChildren()
    try {
      const result = await api('library-folders', path === undefined ? {} : { path }, suffix)
      if (epoch !== folderEpoch || !folderDialog.open) return
      if (typeof result.path !== 'string' || !Array.isArray(result.folders) || !Array.isArray(result.roots)) {
        throw new Error(T.invalid)
      }
      folderLocation = result
      $('folder-path').textContent = result.path
      $('folder-list').replaceChildren(...result.folders.map(folder => folderButton(folder, true)))
      $('folder-roots').replaceChildren(...result.roots.map(folder => folderButton(folder)))
      $('folder-status').textContent = result.folders.length ? '' : T.folderEmpty
      $('folder-up').disabled = !result.parent
      $('folder-use').disabled = false
      const first = $('folder-list').firstElementChild
      if (first) first.focus({ preventScroll: true })
      else focus('folder-use')
    } catch (error) {
      if (epoch !== folderEpoch || !folderDialog.open) return
      $('folder-status').textContent = ''
      $('folder-error').textContent = error.message
      hide('folder-retry', false)
      focus('folder-retry')
    }
  }

  $('library-settings').addEventListener('submit', event => {
    event.preventDefault()
    void saveLibrarySettings(false)
  })
  $('library-reset').onclick = () => saveLibrarySettings(true)
  $('library-retry').onclick = loadLibrarySettings
  $('library-path').addEventListener('input', () => {
    $('library-path').removeAttribute('aria-invalid')
    $('library-error').textContent = ''
    $('library-status').textContent = ''
  })
  $('library-browse').onclick = () => {
    if (busy || !librarySettings) return
    const dialog = $('folder-dialog')
    $('folder-roots').replaceChildren()
    dialog.showModal()
    void readFolders()
  }
  $('folder-up').onclick = () => {
    if (folderLocation?.parent) void readFolders(folderLocation.parent)
  }
  $('folder-retry').onclick = () => readFolders(folderRequest)
  $('folder-cancel').onclick = () => $('folder-dialog').close()
  $('folder-dialog').addEventListener('close', () => {
    ++folderEpoch
    if (!signal.aborted) focus('library-browse')
  })
  $('folder-use').onclick = () => {
    if (!folderLocation) return
    const input = $('library-path')
    input.value = folderLocation.path
    input.dispatchEvent(new Event('input'))
    $('folder-dialog').close()
  }

  function clearTransferDownload() {
    $('transfer-download').removeAttribute('href')
    hide('transfer-download', true)
  }

  function resetTransferPreview() {
    transferPreview = undefined
    $('transfer-facts').replaceChildren()
    $('transfer-status').textContent = ''
    $('transfer-error').textContent = ''
    hide('transfer-result', true)
    hide('transfer-apply', true)
    hide('transfer-reload', true)
    const replace = $('transfer-mode').value === 'replace'
    $('transfer-mode-hint').textContent = replace ? T.transferReplaceHint : T.transferMergeHint
    $('transfer-mode-hint').classList.toggle('danger', replace)
    $('transfer-apply').textContent = replace ? T.transferApplyReplace : T.transferApplyMerge
    $('transfer-apply').classList.toggle('primary', !replace)
    $('transfer-apply').classList.toggle('danger', replace)
    syncLibraryControls()
  }

  function validTransferResult(result, mode) {
    return result && typeof result.root === 'string' && result.root !== '' &&
      result.mode === mode && typeof result.changed === 'boolean' &&
      ['files', 'bytes', 'addedRecords', 'deduplicatedRecords'].every(key => Number.isSafeInteger(result[key]) && result[key] >= 0)
  }

  function showTransferResult(result, heading, receipt) {
    const facts = [
      [T.transferTarget, result.root, true],
      [T.transferMode, result.mode === 'replace' ? T.transferReplace : T.transferMerge],
      [T.transferFiles, formatNumber.format(result.files)],
      [T.transferBytes, formatNumber.format(result.bytes) + ' B'],
      [T.transferAdded, formatNumber.format(result.addedRecords)],
      [T.transferDedup, formatNumber.format(result.deduplicatedRecords)],
      [T.transferBackup, result.backup, true],
      [T.transferReceipt, receipt, true],
    ]
    const children = []
    for (const [name, value, monospace] of facts) {
      if (!value) continue
      const term = root.createElement('dt')
      const definition = root.createElement('dd')
      term.textContent = name
      if (monospace) {
        const code = root.createElement('code')
        code.textContent = value
        definition.append(code)
      } else {
        definition.textContent = value
      }
      children.push(term, definition)
    }
    $('transfer-result-title').textContent = heading
    $('transfer-facts').replaceChildren(...children)
    hide('transfer-result', false)
  }

  function showTransferError(error) {
    if (signal.aborted) return
    $('transfer-status').textContent = ''
    $('transfer-error').textContent = ['preview_stale', 'preview_expired'].includes(error.code)
      ? T.transferStale : T.fail + error.message
  }

  async function prepareTransferExport() {
    if (busy || !librarySettings) return
    clearTransferDownload()
    $('transfer-error').textContent = ''
    $('transfer-status').textContent = T.transferPreparing
    setBusy(true)
    let ready = false
    try {
      const { download, name } = await api('transfer-export', {}, '?prepare=1')
      if (typeof download !== 'string' || !/^\/api\/transfer-download\?ticket=[a-f0-9]+$/.test(download) ||
          typeof name !== 'string' || !/^[\w.-]+\.zip$/i.test(name)) throw new Error(T.invalid)
      const link = $('transfer-download')
      link.setAttribute('href', download)
      link.download = name
      hide('transfer-download', false)
      $('transfer-status').textContent = T.transferReady
      ready = true
    } catch (error) {
      showTransferError(error)
    } finally {
      setBusy(false)
      if (ready) focus('transfer-download')
    }
  }

  async function previewTransferImport() {
    const file = $('transfer-file').files?.[0]
    if (busy || !librarySettings || !file) return
    const mode = $('transfer-mode').value
    resetTransferPreview()
    if (file.size > 8 * 1024 * 1024 * 1024) {
      $('transfer-error').textContent = T.transferLarge
      focus('transfer-file')
      return
    }
    $('transfer-status').textContent = T.transferPreviewing
    setBusy(true)
    try {
      const params = new URLSearchParams({ mode })
      const response = await request('/api/transfer-preview?' + params, {
        method:'POST', headers:{'content-type':'application/zip'}, body:file, signal,
      })
      let data
      try { data = await response.json() } catch { throw new Error(response.ok ? T.invalid : 'HTTP ' + response.status) }
      if (!response.ok || data?.ok !== true) {
        throw Object.assign(new Error(data?.reason || 'HTTP ' + response.status), { code:data?.code })
      }
      const { result } = data
      if (!validTransferResult(result, mode) || typeof result.receipt !== 'string' || !/^[a-f0-9]{64}$/.test(result.receipt)) {
        throw new Error(T.invalid)
      }
      transferPreview = result
      showTransferResult(result, T.transferVerified, result.receipt)
      hide('transfer-apply', !result.changed)
      $('transfer-status').textContent = result.changed ? '' : T.transferNoChange
    } catch (error) {
      showTransferError(error)
    } finally {
      setBusy(false)
      if (transferPreview?.changed) focus('transfer-apply')
    }
  }

  async function applyTransferImport() {
    const preview = transferPreview
    if (busy || !preview?.changed || !librarySettings || preview.mode !== $('transfer-mode').value) return
    transferPreview = undefined
    hide('transfer-apply', true)
    $('transfer-status').textContent = T.transferApplying
    $('transfer-error').textContent = ''
    setBusy(true)
    try {
      const { result, library } = await api('transfer-apply', { mode:preview.mode, receipt:preview.receipt })
      if (!validTransferResult(result, preview.mode) || !(result.backup === null || typeof result.backup === 'string')) throw new Error(T.invalid)
      if (library !== undefined) renderLibrarySettings(library)
      $('transfer-file').value = ''
      showTransferResult(result, result.changed ? T.transferDone : T.transferNoChange, preview.receipt)
      $('transfer-status').textContent = result.changed ? T.transferDone : T.transferNoChange
      clearTransferDownload()
      ++injectionEpoch
      clearPreview()
      $('inject-panel').open = false
      if (hasDetail()) closeDetail()
      for (const id of ['q','vq']) $(id).value = ''
      for (const id of ['vlist','results','search-pages','vault-pages']) $(id).replaceChildren()
      query = vaultFilter = ''
      navigate('home')
      if (!await overview()) {
        $('transfer-error').textContent = T.transferRefreshFailed
        hide('transfer-reload', false)
      }
    } catch (error) {
      hide('transfer-result', true)
      showTransferError(error)
    } finally {
      setBusy(false)
    }
  }

  if (T.transferEnabled) {
    $('transfer-export').onclick = prepareTransferExport
    $('transfer-file').onchange = resetTransferPreview
    $('transfer-mode').onchange = resetTransferPreview
    $('transfer-form').addEventListener('submit', event => {
      event.preventDefault()
      void previewTransferImport()
    })
    $('transfer-apply').onclick = applyTransferImport
    $('transfer-reload').onclick = () => window.location.reload()
  }

  function renderBudget(settings) {
    budgetSettings = settings
    hide('snapshot-budget', !settings?.supported)
    if (!settings?.supported) return
    const input = $('snapshot-budget-input')
    input.min = settings.minBytes
    input.max = settings.maxBytes
    input.value = settings.maxContextBytes
    input.defaultValue = settings.defaultBytes
    $('snapshot-budget-range').textContent = [
      T.budgetCurrent + ' ' + formatNumber.format(settings.maxContextBytes),
      T.budgetDefault + ' ' + formatNumber.format(settings.defaultBytes),
      T.budgetRange + ' ' + formatNumber.format(settings.minBytes) + '–' + formatNumber.format(settings.maxBytes),
    ].join(' · ')
    syncBudgetControls()
  }

  function syncBudgetControls() {
    $('snapshot-budget-input').disabled = budgetSaving
    $('snapshot-budget-save').disabled = budgetSaving
    $('snapshot-budget-reset').disabled = budgetSaving || !budgetSettings?.customized
  }

  function clearPreview() {
    $('inject-text').textContent = ''
    $('inject-text').classList.add('hidden')
    $('inject-detail').disabled = true
    $('inject-stats').textContent = ''
    $('inject-omitted').textContent = ''
  }

  async function refreshPreview({ showText = false, force = false } = {}) {
    const epoch = ++injectionEpoch
    clearPreview()
    hide('inject-retry', true)
    $('inject-note').textContent = T.loading
    try {
      const query = suffix + (showText ? '&preview=1' : '') + (force ? '&refresh=1' : '')
      const result = await api('injection', undefined, query)
      if (epoch !== injectionEpoch) return
      $('inject-note').textContent = result.note
      $('inject-stats').textContent = result.stats
      $('inject-omitted').textContent = result.omitted > 0
        ? T.budgetOmitted.replace('{count}', formatNumber.format(result.omitted)) : ''
      $('inject-detail').disabled = !result.hasText
      hide('inject-retry', !result.unavailable)
      if (showText && result.hasText && typeof result.text === 'string') {
        $('inject-text').textContent = result.text
        $('inject-text').classList.remove('hidden')
      }
    } catch {
      if (epoch === injectionEpoch) {
        $('inject-note').textContent = T.injectUnavailable
        hide('inject-retry', false)
      }
    }
  }

  async function loadBudget() {
    $('snapshot-budget-error').textContent = ''
    try {
      const settings = await api('snapshot-budget', undefined, suffix)
      if ($('inject-panel').open && !budgetSaving) renderBudget(settings)
    } catch {
      if ($('inject-panel').open && !budgetSaving) {
        $('snapshot-budget-error').textContent = T.budgetLoadError
        hide('inject-retry', false)
      }
    }
  }

  async function saveBudget(reset) {
    if (budgetSaving || !budgetSettings?.supported) return
    $('snapshot-budget-error').textContent = ''
    $('snapshot-budget-feedback').textContent = ''
    const input = $('snapshot-budget-input')
    const maxContextBytes = reset ? null : input.valueAsNumber
    if (!reset && (!Number.isSafeInteger(maxContextBytes) || maxContextBytes < budgetSettings.minBytes || maxContextBytes > budgetSettings.maxBytes)) {
      $('snapshot-budget-error').textContent = T.budgetError
      input.setAttribute('aria-invalid', 'true')
      focus('snapshot-budget-input')
      return
    }
    input.removeAttribute('aria-invalid')
    budgetSaving = true
    syncBudgetControls()
    try {
      renderBudget(await api('snapshot-budget', { maxContextBytes }, suffix))
      if (!$('inject-panel').open) return
      $('snapshot-budget-feedback').textContent = reset ? T.budgetRestored : T.budgetSaved
      await refreshPreview({ showText: true, force: true })
    } catch (error) {
      if ($('inject-panel').open) $('snapshot-budget-error').textContent = error.message
    } finally {
      budgetSaving = false
      syncBudgetControls()
    }
  }
  $('snapshot-budget').addEventListener('submit', event => {
    event.preventDefault()
    void saveBudget(false)
  })
  $('snapshot-budget-reset').onclick = () => saveBudget(true)
  $('snapshot-budget-input').addEventListener('input', () => {
    $('snapshot-budget-input').removeAttribute('aria-invalid')
    $('snapshot-budget-error').textContent = ''
    $('snapshot-budget-feedback').textContent = ''
  })
  $('inject-panel').addEventListener('toggle', () => {
    ++injectionEpoch
    clearPreview()
    if (!$('inject-panel').open) return
    if (!budgetSaving) hide('snapshot-budget', true)
    $('snapshot-budget-error').textContent = ''
    $('snapshot-budget-feedback').textContent = ''
    void refreshPreview()
    void loadBudget()
  })
  $('inject-retry').onclick = () => {
    void refreshPreview({ force: true })
    void loadBudget()
  }
  $('inject-detail').onclick = () => refreshPreview({ showText: true })
  if (T.libraryManaged) void loadLibrarySettings()
  else void overview()
  return { back, dispose }
}

/** 最大 JSON 请求体：阻止误操作和跨站请求导致的大体量内存占用。 */
const MAX_REQUEST_BYTES = 4 * 1024 * 1024
// 单次请求的正文上限：只挡误操作和跨站灌包，不挡正常长记录（库里最长记录约 7300 字）。
const MAX_MEMORY_BODY_CHARS = 200_000
const MAX_VAULT_BODY_BYTES = 512 * 1024
const API_PREFIX = '/api/'

// 旧版 12 位标识可能以短横线开头。普通记忆只传 --id=值，保险箱仍禁用选项式标识。
function validMemoryId(id) {
  return validRecordId(id) || (typeof id === 'string' && /^-[a-zA-Z0-9_][a-zA-Z0-9_-]{10}$/.test(id))
}

function validRecordId(id) {
  // 记录标识会作为 argv 参数传给 abook；保持原值，不把它当作路径或选项。
  return typeof id === 'string' && id.trim() !== '' && id.length <= 256
    && !id.startsWith('-') && !id.includes('..') && !id.includes('/') && !id.includes('\\')
    && !/[\x00-\x1f\x7f]/.test(id)
}

function vaultDetail(record) {
  const { ident, purpose, body, version } = record
  return {
    ok: true,
    detail: { kind: 'vault', id: ident, title: ident, purpose, body, bytes: Buffer.byteLength(body ?? ''), version, blocks: [] },
    draft: { purpose, body },
  }
}

// 只返回列表所需的白名单字段；正文、读时机、版本等留在详情接口。
function memoryRow({ id, title, plane, preview }) {
  return { id, title, plane, preview: typeof preview === 'string' ? preview.slice(0, 160) : '' }
}

function pageRequest(body) {
  const { limit = 20, offset = 0 } = body
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(offset + limit)) return null
  return { limit, offset }
}

function sendDeleteResult(res, result, isVault) {
  if (result.ok === true) { sendJson(res, 200, { ok: true }); return }
  const errors = {
    conflict: [409, '记录已更改，请重新打开详情后再删除'],
    not_found: [404, '记录已不存在'],
    unknown: [500, '删除结果不明，请先核对，勿重试'],
    unsupported: [503, '当前无法安全地删除记录'],
  }
  if (Object.hasOwn(errors, result.code)) {
    const [status, reason] = errors[result.code]
    sendJson(res, status, { ok: false, code: result.code, reason })
    return
  }
  // 保险箱错误不透传命令输出，避免把凭据内容带入响应。
  sendJson(res, 409, { ok: false, reason: isVault ? '删除凭据失败' : result.reason || '删除记忆失败' })
}

function sendJson(res, status, value) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  })
  res.end(JSON.stringify(value))
}

function readJsonBody(req) {
  const contentType = String(req.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    return Promise.resolve({ ok: false, status: 415, reason: '请求必须使用 application/json' })
  }
  const length = Number(req.headers?.['content-length'])
  if (Number.isFinite(length) && length > MAX_REQUEST_BYTES) {
    req.resume?.()
    return Promise.resolve({ ok: false, status: 413, reason: '请求体超过 4 MiB' })
  }
  return new Promise((resolve) => {
    const chunks = []
    let bytes = 0
    let tooLarge = false
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    req.on('data', (chunk) => {
      if (tooLarge) return
      bytes += chunk.length
      if (bytes > MAX_REQUEST_BYTES) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('aborted', () => finish({ ok: false, status: 400, reason: '请求未完整到达' }))
    req.on('error', () => finish({ ok: false, status: 400, reason: '读取请求体失败' }))
    req.on('end', () => {
      if (tooLarge) return finish({ ok: false, status: 413, reason: '请求体超过 4 MiB' })
      const raw = Buffer.concat(chunks).toString('utf8')
      let value
      try { value = JSON.parse(raw === '' ? '{}' : raw) } catch {
        return finish({ ok: false, status: 400, reason: 'JSON 格式无效' })
      }
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return finish({ ok: false, status: 400, reason: 'JSON 顶层必须是对象' })
      }
      finish({ ok: true, value })
    })
  })
}

/**
 * 独立构造路由 handler，供真实请求形态的测试复用。
 * WebServer 验证回环地址、Host 和请求来源。
 */
export function createWebHandler({ backend: defaultBackend, backendForRequest, injectInfo, snapshotBudget, library, transferPaths }) {
  const transfer = library && transferPaths
    ? createZipWeb({ selectPaths: transferPaths, readLibrary: library.read, invalidateLibrary: library.invalidate, readJsonBody, sendJson })
    : null
  let librarySwitching = false
  const handler = async (req, res, access) => {
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const path = url.pathname
    const isPublic = req.method === 'GET' && path === '/'
    if (!isPublic && !access?.batchScope) { sendJson(res, 403, { ok: false }); return }
    const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'zh-CN'
    const cspNonce = randomBytes(18).toString('base64')
    const csp = `default-src 'none'; script-src 'nonce-${cspNonce}'; style-src 'nonce-${cspNonce}'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`
    if (isPublic) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
        'content-security-policy': csp,
      })
      res.end(pageHtml(lang, cspNonce, Boolean(library), Boolean(transfer)))
      return
    }
    if (!path.startsWith(API_PREFIX)) {
      sendJson(res, 404, { ok: false, reason: 'not found' })
      return
    }

    const action = path.slice(API_PREFIX.length)
    const ok = (value) => sendJson(res, 200, value)
    try {
      const isSettings = action === 'library-settings'
      const isPicker = action === 'library-folders'
      const selected = library ? await library.read() : undefined
      const version = req.headers['x-aurorix-library']
      if (transfer?.accepts(action)) {
        if (librarySwitching) {
          req.resume()
          return sendJson(res, 409, { ok: false, code: 'transfer_busy' })
        }
        return await transfer.handle(action, req, res, url, selected, access)
      }
      if (transfer?.applying) {
        req.resume()
        return sendJson(res, 409, { ok: false, code: 'transfer_busy' })
      }
      if (selected && !(isSettings && req.method === 'GET') && version !== undefined && version !== selected.libraryVersion) {
        sendJson(res, 409, { ok: false, code: 'library_changed', reason: 'The active library changed.' })
        return
      }
      if (isSettings || isPicker) {
        if (!library) { sendJson(res, 404, { ok: false }); return }
        if (isSettings && req.method === 'GET') { ok({ ok: true, ...selected }); return }
        if (req.method !== 'POST') { sendJson(res, 405, { ok: false }); return }
        const parsed = await readJsonBody(req)
        if (!parsed.ok) { sendJson(res, parsed.status, { ok: false, reason: parsed.reason }); return }
        const { path: input } = parsed.value
        if (Object.keys(parsed.value).some(key => key !== 'path') ||
          !(typeof input === 'string' && input.length > 0 || (isSettings ? input === null : input === undefined))) {
          sendJson(res, 400, { ok: false, code: 'invalid_path' }); return
        }
        if (isSettings && (transfer?.busy || librarySwitching)) {
          return sendJson(res, 409, { ok: false, code: 'transfer_busy' })
        }
        let choice
        if (isSettings) {
          librarySwitching = true
          try { choice = await library.write(input, version) }
          finally { librarySwitching = false }
        } else choice = await library.folders(input)
        ok({ ok: true, ...choice })
        return
      }
      const backend = backendForRequest ? await backendForRequest(selected) : defaultBackend
      if (action === 'snapshot-budget' && (req.method === 'GET' || req.method === 'POST')) {
        const copyForLanguage = copy(lang)
        const get = typeof snapshotBudget?.read === 'function'
        const canWrite = typeof snapshotBudget?.write === 'function'
        if (!get || !canWrite) {
          if (req.method === 'GET') ok({ ok: true, supported: false })
          else sendJson(res, 404, { ok: false, reason: copyForLanguage.budgetLoadError })
          return
        }
        if (req.method === 'GET') {
          try { ok({ ok: true, supported: true, ...await snapshotBudget.read() }) }
          catch { sendJson(res, 503, { ok: false, reason: copyForLanguage.budgetLoadError }) }
          return
        }
        const parsed = await readJsonBody(req)
        if (!parsed.ok) {
          sendJson(res, parsed.status, { ok: false, reason: parsed.reason })
          return
        }
        const { maxContextBytes } = parsed.value
        if (!Object.hasOwn(parsed.value, 'maxContextBytes') || Object.keys(parsed.value).length !== 1 ||
            (maxContextBytes !== null && !Number.isSafeInteger(maxContextBytes))) {
          sendJson(res, 400, { ok: false, reason: copyForLanguage.budgetError })
          return
        }
        try {
          if (maxContextBytes !== null) {
            const { minBytes, maxBytes } = await snapshotBudget.read()
            if (maxContextBytes < minBytes || maxContextBytes > maxBytes) {
              sendJson(res, 400, { ok: false, reason: copyForLanguage.budgetError })
              return
            }
          }
          ok({ ok: true, supported: true, ...await snapshotBudget.write(maxContextBytes) })
        } catch { sendJson(res, 503, { ok: false, reason: copyForLanguage.budgetWriteError }) }
        return
      }
      if ((action === 'injection' || action === 'injection-text') && req.method === 'GET') {
        const info = await injectInfo?.({ force: url.searchParams.get('refresh') === '1', selected })
        const failed = info?.enabled === true && Boolean(info.error)
        const hasText = info?.enabled === true && !failed && typeof info.text === 'string' && info.text !== ''
        const bytes = hasText ? Buffer.byteLength(info.text, 'utf8') : 0
        const omitted = hasText && Number.isSafeInteger(info.omitted) && info.omitted > 0 ? info.omitted : 0
        const labels = words(lang)
        const unavailable = lang === 'en' ? 'Cannot read the injection snapshot' : '读不到注入快照'
        if (action === 'injection-text') {
          if (!hasText) {
            const reason = failed ? unavailable : info?.enabled === true ? labels.injectNever : labels.injectOff
            sendJson(res, failed ? 503 : 404, { ok: false, reason })
            return
          }
          ok({ ok: true, text: info.text, bytes, omitted })
          return
        }
        if (failed) { ok({ note: unavailable, stats: '', hasText: false, bytes, omitted, unavailable: true }); return }
        const en = lang === 'en'
        const note = !info?.enabled ? labels.injectOff : hasText
          ? `${new Intl.NumberFormat(en ? 'en' : 'zh').format(bytes)} ${en ? 'bytes' : '字节'}`
          : en ? 'No memories to preview.' : '没有可预览的记忆。'
        const stats = hasText && info.stats ? labels.injectStats(info.stats.resident, info.stats.index, info.stats.folded) : ''
        const showText = hasText && url.searchParams.get('preview') === '1'
        ok({ note, stats, hasText, bytes, omitted, ...(showText && { text: info.text }) })
        return
      }
      if (action === 'state' && req.method === 'GET') {
        // 兼容已有 state 调用方。新版首页只需要计数，不预取任何记录。
        const summary = url.searchParams.get('summary') === '1'
        const [context, list, vault] = await Promise.all([
          backend.context(),
          summary ? null : backend.list('long_term', { limit: 20, full: false }),
          summary ? Promise.resolve().then(() => backend.vaultList()).catch(() => null) : null,
        ])
        ok({
          planes: context.ok ? context.planes : undefined,
          total: context.ok ? context.total : undefined,
          hasCredentialPlane: context.ok && context.hasCredentialPlane === true,
          statsError: context.ok ? undefined : context.reason,
          vaultCount: vault?.ok && Array.isArray(vault.items) ? vault.items.length : undefined,
          vaultCountError: summary && !(vault?.ok && Array.isArray(vault.items)) ? true : undefined,
          hits: summary ? undefined : list.ok ? (list.items ?? []).map(memoryRow) : [],
          listError: list && !list.ok ? list.reason : undefined,
        })
        return
      }
      if (action === 'attachment-upload' && req.method === 'POST') {
        const id = url.searchParams.get('id')
        const name = url.searchParams.get('name')
        const bytes = Number(req.headers['content-length'])
        if (!validMemoryId(id) || !validAttachmentName(name) || req.headers['content-type'] !== 'application/octet-stream') {
          sendJson(res, 400, { ok: false, reason: 'Invalid attachment upload.' }); return
        }
        if (Number.isFinite(bytes) && bytes > MAX_ATTACHMENT_BYTES) {
          req.resume()
          sendJson(res, 413, { ok: false, reason: 'Attachment exceeds 50 MiB.' }); return
        }
        const tempDir = await mkdtemp(join(dirname(backend.root), '.aurorix-upload-'))
        try {
          const path = join(tempDir, 'upload')
          let size = 0
          await pipeline(req, new Transform({ transform(chunk, encoding, done) {
            size += chunk.length
            if (size > MAX_ATTACHMENT_BYTES) return done(new Error('Attachment exceeds 50 MiB.'))
            done(null, chunk)
          } }), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal: access.signal })
          ok({ ok: true, ...await addAttachment(backend, id, path, name) }); return
        } finally { await rm(tempDir, { recursive: true, force: true }) }
      }
      if (req.method !== 'POST') {
        const allow = ['list', 'delete', 'vault-delete', 'vault-list'].includes(action) ? 'POST' : 'GET, POST'
        res.writeHead(405, { allow, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        res.end('method not allowed')
        return
      }
      const parsed = await readJsonBody(req)
      if (!parsed.ok) {
        sendJson(res, parsed.status, { ok: false, reason: parsed.reason })
        return
      }
      const body = parsed.value

      if (action === 'attachment-list') { ok({ ok: true, ...await listAttachments(backend, body.id) }); return }
      if (action === 'attachment-remove') { ok({ ok: true, ...await removeAttachment(backend, body.id, body.file) }); return }
      if (action === 'attachment-download') {
        const item = await openAttachment(backend, body.id, body.file)
        try {
          res.writeHead(200, {
            'content-type': 'application/octet-stream', 'content-length': item.bytes,
            'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(item.name.split('/').at(-1)).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16)),
          })
          if (item.bytes === 0) res.end()
          else await pipeline(item.handle.createReadStream({autoClose:false,end:item.bytes - 1}), res)
        } finally { await item.handle.close() }
        return
      }
      if (action === 'batch') {
        if (!['read','move','update','delete'].includes(body.action)) {
          sendJson(res, 400, { ok: false, reason: 'Invalid batch operation.' }); return
        }
        if (body.apply === true && (typeof body.plan !== 'string' || Object.keys(body).some(key => !['action','apply','plan'].includes(key)))) {
          sendJson(res, 400, { ok: false, reason: 'Preview the batch before applying it.' }); return
        }
        try { ok({ ok: true, result: await runBatch(backend, body, access.batchScope + ':' + (selected?.libraryVersion ?? 'default'), { signal: access.signal }) }) }
        catch (error) { sendJson(res, 400, { ok: false, reason: String(error.message).slice(0, 300) }) }
        return
      }
      if (action === 'list') {
        const { plane } = body
        const page = pageRequest(body)
        if (!PLANES.includes(plane) || !page || body.full !== undefined && body.full !== false) {
          sendJson(res, 400, { ok: false, reason: '平面或分页参数无效' }); return
        }
        const result = await backend.list(plane, { ...page, full: false })
        if (!result.ok || !Array.isArray(result.items) || !Number.isSafeInteger(result.total) || result.total < 0 ||
            result.items.length > page.limit || result.items.some((row) => row.plane !== plane || !validMemoryId(row.id))) {
          sendJson(res, 502, { ok: false, reason: result.reason || '无法读取平面列表' }); return
        }
        ok({ ok: true, plane, limit: page.limit, offset: result.offset ?? Math.min(page.offset, result.total), total: result.total, items: result.items.map(memoryRow) })
        return
      }
      if (action === 'search') {
        if (body.query !== undefined && typeof body.query !== 'string') {
          sendJson(res, 400, { ok: false, reason: 'query 必须是字符串' })
          return
        }
        const query = String(body.query ?? '').trim()
        if (query.length > 120) {
          sendJson(res, 400, { ok: false, reason: 'query 最长 120 字符' })
          return
        }
        const offset = body.offset ?? 0
        if (!Number.isSafeInteger(offset) || offset < 0) { sendJson(res, 400, { ok: false, reason: 'offset 必须是非负整数' }); return }
        const [context, result] = await Promise.all([
          backend.context(),
          query === '' ? backend.list('long_term', { limit: 20, offset, full: false }) : backend.panelSearch(query, 20, offset),
        ])
        if (!result.ok) {
          sendJson(res, 502, { ok: false, reason: result.reason || '记忆检索失败' })
          return
        }
        ok({
          ok: true,
          planes: context.ok ? context.planes : undefined,
          total: context.ok ? context.total : undefined,
          hasCredentialPlane: context.ok && context.hasCredentialPlane === true,
          statsError: context.ok ? undefined : context.reason,
          searchTotal: result.total ?? result.items.length,
          offset: result.offset ?? 0,
          limit: result.limit ?? 20,
          incomplete: result.vault_available === false || result.vault_skipped > 0,
          hits: (result.items ?? []).map((x) => ({ ...memoryRow(x), kind: x.kind === 'vault' ? 'vault' : 'memory' })),
        })
        return
      }
      if (action === 'vault-list') {
        if (body.query !== undefined && typeof body.query !== 'string') {
          sendJson(res, 400, { ok: false, reason: 'query 必须是字符串' })
          return
        }
        const q = String(body.query ?? '').trim()
        if (q.length > 120) {
          sendJson(res, 400, { ok: false, reason: 'query 最长 120 字符' })
          return
        }
        const page = pageRequest(body)
        if (!page) { sendJson(res, 400, { ok: false, reason: '分页参数无效' }); return }
        const { limit, offset } = page
        const r = q ? await backend.vaultSearch(q, limit, offset, { metadataOnly: true }) : await backend.vaultList()
        if (!r.ok || !Array.isArray(r.items)) { sendJson(res, 502, { ok: false, items: [], code: 'vault_unavailable', reason: '暂时无法读取凭据库' }); return }
        const all = r.items
        const items = (q ? all : all.slice(offset, offset + limit))
          // The vault API returns metadata only. Project an explicit allow-list so an abook shape change
          // can never accidentally make a secret field visible in this list response.
          .map((x) => ({ ident: String(x.ident ?? ''), purpose: String(x.purpose ?? ''), bytes: Number(x.bytes) || 0, when: String(x.when ?? ''), verified: x.verified === true }))
        ok({ ok: true, total: r.total ?? all.length, offset: r.offset ?? offset, limit: r.limit ?? limit, incomplete: r.unreadable > 0, items })
        return
      }
      if (action === 'write') {
        const plane = body.plane === undefined ? 'explicit' : body.plane
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        const text = typeof body.body === 'string' ? body.body : ''
        const readWhen = typeof body.readWhen === 'string' ? body.readWhen.trim() : ''
        if (typeof plane !== 'string' || !PLANES.includes(plane)) { sendJson(res, 400, { ok: false, reason: '平面名无效' }); return }
        if (title === '' || title.length > 160 || text.trim() === '' || text.length > MAX_MEMORY_BODY_CHARS || readWhen.length > 200) {
          sendJson(res, 400, { ok: false, reason: '标题、正文或读时机为空或超过长度限制' }); return
        }
        const r = await backend.write({ plane, title, body: text, readWhen })
        if (!r.ok) { sendJson(res, 502, { ok: false, reason: r.reason }); return }
        const reread = r.record?.id && await backend.read(r.record.id)
        if (!reread?.ok || reread.record.id !== r.record.id || reread.record.status !== 'active' || reread.record.plane !== plane || reread.record.content !== text || Number(reread.record.revision) !== Number(r.record.revision)) {
          sendJson(res, 500, { ok: false, code: 'unknown', reason: '写入后未能核对，请先检索确认，勿重复提交。' }); return
        }
        ok({ ok: true, record: reread.record })
        return
      }
      if (action === 'detail') {
        if (!(body.kind === 'vault' ? validRecordId(body.id) : validMemoryId(body.id))) {
          sendJson(res, 400, { ok: false, reason: '记录标识无效' }); return
        }
        if (body.kind === 'vault') {
          const r = await backend.vaultGet(body.id)
          if (!r.ok) {
            const missing = r.code === 'not_found'
            sendJson(res, missing ? 404 : 502, { ok: false, code: missing ? 'not_found' : 'vault_unavailable', reason: missing ? '凭据不存在' : '暂时无法读取凭据库' })
            return
          }
          ok(vaultDetail(r.record))
          return
        }
        if (body.kind !== undefined && body.kind !== 'memory') { sendJson(res, 400, { ok: false, reason: '详情类型无效' }); return }
        const r = await backend.read(body.id)
        if (!r.ok) { sendJson(res, 404, { ok: false, reason: r.reason }); return }
        const rec = r.record ?? {}
        // 新版删除是永久的，read 直接返回 not_found；只有旧版软删留下的记录还带
        // status=deleted，这里按不存在处理，仅为兼容历史记录，不提供恢复入口。
        if (rec.status === 'deleted') { sendJson(res, 404, { ok: false, reason: '记忆已删除' }); return }
        ok({ ok: true, detail: { kind: 'memory', id: rec.id, title: rec.title, plane: rec.plane, readWhen: displayReadWhen(rec.read_when ?? ''), updated: '', body: rec.content ?? '', revision: rec.revision, blocks: [] }, draft: { title: rec.title, readWhen: displayReadWhen(rec.read_when ?? ''), body: rec.content ?? '' } })
        return
      }
      if (action === 'delete' || action === 'vault-delete') {
        const isVault = action === 'vault-delete'
        const { id, revision, ident, expectedVersion } = body
        if (isVault ? !validRecordId(ident) || typeof expectedVersion !== 'string' || expectedVersion.trim() === ''
          : !validMemoryId(id) || !Number.isSafeInteger(revision) || revision < 1 || (body.plane !== undefined && !PLANES.includes(body.plane))) {
          sendJson(res, 400, { ok: false, reason: '记录标识或版本无效' }); return
        }
        const result = isVault
          ? await backend.vaultDelete({ ident, expectedVersion })
          : await backend.deleteMemory({ id, revision, signal: access.signal, ...(body.plane !== undefined && { plane: body.plane }) })
        sendDeleteResult(res, result, isVault)
        return
      }
      if (action === 'save') {
        const id = typeof body.id === 'string' ? body.id : ''
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        const text = typeof body.body === 'string' ? body.body : ''
        const readWhen = typeof body.readWhen === 'string' ? body.readWhen.trim() : ''
        const revision = body.revision
        if (typeof body.body !== 'string' || text.length > MAX_MEMORY_BODY_CHARS || typeof body.readWhen !== 'string' || !validMemoryId(id) || title === '' || title.length > 160 || readWhen.length > 200 || !Number.isSafeInteger(revision) || revision < 1) {
          sendJson(res, 400, { ok: false, reason: '字段无效或超过长度限制' }); return
        }
        const r = await backend.update({ id, title, body: text, readWhen, revision })
        if (!r.ok) { sendJson(res, 409, { ok: false, code: r.code, reason: r.reason }); return }
        const rec = r.record ?? {}
        ok({ ok: true, detail: { kind: 'memory', id: rec.id, title: rec.title, plane: rec.plane, readWhen: displayReadWhen(rec.read_when ?? ''), updated: '', body: rec.content ?? '', revision: rec.revision, blocks: [] }, draft: { title: rec.title, readWhen: displayReadWhen(rec.read_when ?? ''), body: rec.content ?? '' } })
        return
      }
      if (action === 'vault-save') {
        const ident = typeof body.ident === 'string' ? body.ident.trim() : ''
        const rawPurpose = typeof body.purpose === 'string' ? body.purpose : ''
        const secret = typeof body.body === 'string' ? body.body : ''
        const issue = vaultFormatProblem(rawPurpose, secret)
        if (issue) { sendJson(res, 400, { ok: false, code: 'invalid', reason: words(lang)[issue] }); return }
        const purpose = rawPurpose.trim()
        if (ident === '' || ident.startsWith('-') || /[\x00-\x1f\x7f]/.test(ident) || ident.includes('..') || ident.includes('/') || ident.includes('\\') || ident.length > 160 || purpose === '' || purpose.length > 200 || secret.trim() === '' || Buffer.byteLength(secret, 'utf8') > MAX_VAULT_BODY_BYTES) {
          sendJson(res, 400, { ok: false, reason: '保险箱标识、用途或正文为空或超过长度限制' }); return
        }
        // 旧版表单漏传版本时也只能新建，不能覆盖同名凭据。
        const expectedVersion = body.expectedVersion ?? null
        if (expectedVersion !== null && (typeof expectedVersion !== 'string' || !expectedVersion.trim())) {
          sendJson(res, 400, { ok: false, reason: '凭据版本无效' }); return
        }
        const r = await backend.vaultPut({ ident, purpose, body: secret, expectedVersion })
        if (!r.ok) {
          const conflict = r.code === 'conflict' || r.code === 'not_found'
          sendJson(res, conflict ? 409 : 502, conflict ? { ok: false, code: 'conflict', reason: '凭据已更改' } : { ok: false, reason: '凭据保存失败' })
          return
        }
        // 后端在同一把锁内回读核对后才给出 version，不能再锁外读入其他编辑者的新内容。
        if (!r.version) { sendJson(res, 502, { ok: false, reason: '无法核对写入版本，请重新打开详情。' }); return }
        ok(vaultDetail({ ident, purpose, body: secret, version: r.version }))
        return
      }
      sendJson(res, 404, { ok: false, reason: 'unknown action' })
    } catch (err) {
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      const expected = {invalid:400,not_found:404,conflict:409,unsupported:503,unknown:500}
      if ((action === 'library-settings' || action === 'library-folders') && err?.code) {
        const status = { invalid_path:400, invalid_library:400, unwritable_path:400, settings_locked:503, library_changed:409 }[err.code]
        if (status) { sendJson(res, status, { ok: false, code: err.code }); return }
      }
      if (action.startsWith('attachment-') && Object.hasOwn(expected, err?.code)) {
        sendJson(res, expected[err.code], { ok: false, code: err.code, reason: err.message }); return
      }
      sendJson(res, 500, { ok: false, reason: '无法完成记录操作' })
    }
  }
  handler.close = () => transfer?.close()
  return handler
}
