// 原生面板：选择分层 → 分页列表 → 详情。换页用 refresh，列表内容用数据绑定，
// 让计数、检索和耗时的读库可以独立更新，不为每一行绘制一张卡片。
import { PLANES } from './abook.js'
import { displayReadWhen } from './message-memory.js'
import { isEnglish, planeLabel, words } from './words.js'

const b = (path) => ({ $: `data.${path}` })
const overviewPlaneCount = (state) => PLANES.length + Number(state.hasCredentialPlane === true)
export const PAGE_SIZE = 8
export const PAGE_CHARS = 600

// 宿主的长度上限按 UTF-16 单位计。边界落在代理对中间时，把整个码点留到下一页。
function boundary(s, end) {
  const code = s.charCodeAt(end - 1)
  return code >= 0xd800 && code <= 0xdbff && end < s.length ? end - 1 : end
}

export function clip(text, max) {
  const s = String(text ?? '')
  return s.length <= max ? s : `${prefix(s, max - 1)}…`
}

export const prefix = (s, max) => s.slice(0, boundary(s, max))

// 编辑期间固定页数组。某页加长或缩短，不得移动下一页的编辑边界。
export function splitPages(raw) {
  const source = String(raw ?? '')
  const pages = []
  for (let start = 0; start < source.length;) {
    const end = boundary(source, Math.min(start + PAGE_CHARS, source.length))
    pages.push(source.slice(start, end))
    start = end
  }
  return pages.length ? pages : ['']
}

export const joinPages = (pages) => Array.isArray(pages) ? pages.join('') : ''
export const pageCount = (raw) => splitPages(raw).length
export function pageSlice(raw, index) {
  const source = String(raw ?? '')
  const parts = splitPages(source)
  const page = Math.min(Math.max(0, Math.trunc(Number(index) || 0)), parts.length - 1)
  return { page, pages: parts.length, text: parts[page], total: source.length }
}

const stack = (title, children, modern) => ({
  ...(modern ? { v: 2, style: { gap: 'S', card: 'plain' } } : {}), type: 'stack', title, children,
})
const list = (path) => ({ type: 'list', items: b(path) })
const note = (text) => ({ type: 'text', text, tone: 'muted' })
const actions = (...items) => ({ type: 'actions', items })
const button = (label, action) => ({ label, action, style: 'plain' })
const field = (label, bind, maxLength, options = {}) => ({ type: 'textField', label, bind: `data.${bind}`, maxLength, ...options })
const required = { required: true, minLength: 1 }
const multiline = { multiline: true, maxLines: 6 }
const form = (submit, submitLabel, children) => ({ type: 'form', submit, submitLabel, children })
const fold = (label, ...children) => ({ type: 'collapsible', label, expanded: false, children })
const supportsForms = (caps) => ['textField', 'form'].every((c) => caps.components?.includes(c))

export function memoryView(state, caps = {}) {
  const w = words(caps.locale)
  const modern = supportsForms(caps)
  if (state.detail) return detailView(state, caps, modern)
  if (state.layer) {
    const back = actions(button(w.detailBack, 'layer-back'), button(w.retry, 'reload'))
    if (state.layer === 'credentials') {
      return stack(w.credentialPlane, [back, note(w.vaultHint),
        ...(modern ? [form('vault-filter', w.vaultFilterBtn, [
          field(w.vaultQueryLabel, 'vaultQuery', 120, { placeholder: w.vaultQueryPlaceholder }),
        ])] : []),
        note(b('vaultNote')), list('vaultRows'), list('vaultPages'),
        ...(modern ? [fold(w.vaultSave, note(w.vaultFormat), form('vault-save', w.vaultSave, [
          field(w.vaultIdent, 'vaultDraft.ident', 120, { ...required, placeholder: w.vaultIdentPlaceholder }),
          field(w.vaultPurpose, 'vaultDraft.purpose', 200, { ...required, placeholder: w.vaultPurposePlaceholder }),
          field(w.vaultBody, 'vaultDraft.body', 900, { ...required, ...multiline, placeholder: w.vaultBodyPlaceholder }),
        ]), note(b('vaultDraftNote')))] : []),
      ], modern)
    }
    return stack(planeLabel(state.layer, caps.locale), [back,
      note(b('layerNote')), list('layerRows'), list('layerPages'),
    ], modern)
  }

  const children = [note(b('planeSummary')), list('layers'),
    { type: 'list', items: [{ title: w.credentialPlane, trailing: `${w.credentialStatus}  ›`,
      icon: 'wallet', action: { id: 'open-layer', args: { plane: 'credentials' } } }] },
  ]
  if (modern) {
    children.push(form('recall', w.recallBtn, [field(w.queryLabel, 'query', 120, { placeholder: w.recallPlaceholder })]),
      note(b('resultNote')), list('hits'), list('searchPages'))
    if (caps.components.includes('select')) {
      children.push(fold(w.save, form('save', w.save, [
        { type: 'select', label: w.writePlane, bind: 'data.draft.plane',
          options: PLANES.map((value) => ({ label: planeLabel(value, caps.locale), value })) },
        field(w.writeTitle, 'draft.title', 160, { ...required, placeholder: w.writeTitlePlaceholder }),
        field(w.writeBody, 'draft.body', 900, { ...required, ...multiline, placeholder: w.writeBodyPlaceholder }),
        field(w.writeReadWhen, 'draft.readWhen', 200),
      ]), note(b('draftNote'))))
    }
    children.push(fold(w.injectTitle, note(b('inject.note')), note(b('inject.stats')), note(w.nativeInjectHint),
      actions(button(w.injectDetail, 'inject-detail'))))
  }
  children.push(actions(button(w.retry, 'reload')))
  return stack(w.title, children, modern)
}

// 只有正在编辑的这一页有输入绑定。每次翻页 / 保存 / 重新编辑都会更换绑定根，
// 延迟到达的上页表单或旧订阅数据都不能成为新页的输入。
function editDraft(state) {
  const d = state.detail
  const body = state.detailPages[state.detailPage]
  const draft = { body, append: '' }
  if (d.kind === 'vault') {
    if (d.purpose.length <= 200) draft.purpose = d.purpose
  } else {
    const readWhen = displayReadWhen(d.readWhen)
    if (d.title.length <= 160) draft.title = d.title
    if (readWhen.length <= 200) draft.readWhen = readWhen
  }
  return draft
}

function editView(state, w, modern) {
  const vault = state.detail.kind === 'vault'
  const draft = editDraft(state)
  const page = state.detailPage + 1
  const count = state.detailPages.length
  const kind = vault ? w.detailVaultKind : w.detailMemoryKind
  const label = count > 1 ? `${w.editPageNoteShort(page, count)} · ${kind}` : kind
  const input = (key, title, max, options) => field(title, `${state.editKey}.${key}`, max, { value: draft[key], ...options })
  const fields = [input('body', w.editBody, 900, { ...multiline, maxLines: 8 })]
  // 其他入口可能写入超过原生表单预算的元数据。不能截短后写回覆盖原字段。
  if (vault) {
    if (draft.purpose !== undefined) fields.unshift(input('purpose', w.editPurpose, 200, required))
  } else {
    if (draft.title !== undefined) fields.unshift(input('title', w.editTitle, 160, required))
    if (draft.readWhen !== undefined) fields.push(input('readWhen', w.editReadWhen, 200))
  }
  return stack(w.detailTitle, [
    ...(vault ? [note(w.vaultFormat)] : []),
    ...(fields.length < (vault ? 2 : 3) ? [note(w.metadataPreserved)] : []),
    { ...form('detail-save', page < count ? w.saveNext : w.detailSave, fields), label },
    actions(button(w.detailCancel, 'detail-cancel')),
    fold(w.appendTitle, form('detail-append', w.appendBtn, [input('append', w.appendField, 1200, { ...required, ...multiline })])),
  ], modern)
}

function detailView(state, caps, modern) {
  const w = words(caps.locale)
  const d = state.detail
  const vault = d.kind === 'vault'
  const inject = d.kind === 'inject'
  const writable = !inject && (vault ? d.version : d.revision)
  if (modern && state.detailEditing && writable) return editView(state, w, modern)
  const children = [{ type: 'text', text: clip(d.title || '—', 200),
    ...(modern ? { style: { size: 'subtitle', weight: 'semibold' } } : {}) }]
  const deletion = state.detailDelete
  // 普通记忆不再有确认页：删除键本身就是唯一一次点按。这里的确认只剩凭据。
  const confirming = deletion?.target === d && vault
  if (confirming) {
    children.push({ type: 'callout', text: w.deleteVaultPrompt, tone: 'warn' },
      actions(...[false, true].map((confirmed) => button(confirmed ? w.deleteConfirm : w.deleteCancel,
        { id: 'detail-delete-confirm', args: { token: deletion.token, confirmed } }))))
  } else {
    children.push(actions(button(w.detailBack, 'detail-back'),
      ...(modern && writable ? [button(w.detailEdit, 'detail-edit')] : []),
      button(w.detailCopy, 'detail-copy')))
    if (d.stale) children.push({ type: 'callout', text: w.deleteChanged, tone: 'warn' })
  }
  const shown = pageSlice(d.body, state.detailPage)
  children.push(shown.text ? { type: 'text', text: shown.text } : { type: 'callout', text: w.bodyEmpty, tone: 'warn' })
  if (shown.pages > 1) {
    children.push(note(w.detailPageOf(shown.page + 1, shown.pages, shown.total)))
    if (!confirming) children.push(actions(
      ...(shown.page > 0 ? [button(w.prevPage, 'detail-page-prev')] : []),
      ...(shown.page + 1 < shown.pages ? [button(w.nextPage, 'detail-page-next')] : [])))
  }
  const size = [w.detailBytes, `${Number(d.bytes) || 0} B`]
  const updated = [w.detailUpdated, d.updated || '—']
  const items = inject ? [[w.injectTitle, w.injectOn], size]
    : vault ? [[w.detailPurpose, clip(d.purpose || '—', 160)], size,
        [w.detailVerified, d.verified ? w.detailVerifiedYes : w.detailVerifiedNo], updated]
      : [[w.detailPlane, planeLabel(d.plane, caps.locale)],
          [w.detailReadWhen, clip(displayReadWhen(d.readWhen) || w.detailNoReadWhen, 160)], [w.detailId, d.id], updated]
  children.push({ type: 'keyValue', items })
  if (!confirming && writable) children.push(actions({ ...button(w.deleteLabel, 'detail-delete'), icon: 'delete' }))
  return stack(w.detailTitle, children, modern)
}

function pagination(w, id, offset, count, args = {}) {
  const rows = []
  const row = (title, offset) => ({ title, action: { id, args: { ...args, offset } } })
  if (offset > 0) rows.push(row(w.prevPage, Math.max(0, offset - PAGE_SIZE)))
  if (offset + PAGE_SIZE < count) rows.push(row(w.nextPage, offset + PAGE_SIZE))
  return rows
}

const oneLine = (text, max) => clip(String(text ?? '').replace(/\s+/g, ' ').trim(), max)
function recordRow(item, locale, search = false) {
  const vault = item.kind === 'vault'
  const subtitle = oneLine(item.preview, 70)
  return {
    title: oneLine(item.title, 80) || '—',
    subtitle: search ? [planeLabel(item.plane, locale), subtitle].filter(Boolean).join(' · ') : subtitle,
    trailing: '›', ...(search ? { icon: vault ? 'wallet' : 'document' } : {}),
    action: vault ? { id: 'open-vault', args: { ident: String(item.id) } }
      : { id: 'open-hit', args: { id: String(item.id) } },
  }
}

function layerData(state, caps, w) {
  const vault = state.layer === 'credentials'
  const page = vault ? state.vault : state.browse
  const { items = [], offset = 0, total = 0 } = page ?? {}
  let text = !page?.loaded ? w.loading
    : page.error ? (vault ? w.vaultUnavailable : w.listFailed)
      : items.length ? w.listRange(offset + 1, offset + items.length, total)
        : vault ? (page.query ? w.vaultNoMatch : w.vaultEmpty) : w.planeEmpty
  if (page?.incomplete) text += ` · ${w.vaultPartial}`
  const pages = page?.loaded && !page.error
    ? pagination(w, vault ? 'vault-page' : 'layer-page', offset, total, { plane: state.layer }) : []
  if (!vault) return { layer: state.layer, layerNote: text, layerPages: pages,
    layerRows: items.map((item) => recordRow(item, caps.locale)) }
  return {
    layer: state.layer, vaultQuery: page?.query ?? '', vaultNote: text, vaultPages: pages,
    vaultRows: items.map((item) => ({ title: oneLine(item.ident, 80), subtitle: oneLine(item.purpose || w.none, 70),
      trailing: `${Number(item.bytes) || 0} B  ›`, icon: 'wallet',
      action: { id: 'open-vault', args: { ident: String(item.ident) } } })),
    vaultDraft: { ident: '', purpose: '', body: '' }, vaultDraftNote: state.vaultDraftNote ?? '',
  }
}

// 不把其他页面的草稿、查询、正文或解密后的凭据混进列表及首页数据流。
export function memoryData(state, caps = {}) {
  const w = words(caps.locale)
  if (state.detail) return {
    detailEditing: state.detailEditing === true, detailPage: state.detailPage,
    detailPageCount: state.detailPages?.length ?? pageCount(state.detail.body),
    ...(state.detailEditing ? { [state.editKey]: editDraft(state) } : {}),
  }
  if (state.layer) return layerData(state, caps, w)
  const total = Number(state.total) || 0
  const icons = ['heart', 'flag', 'user', 'pin', 'book', 'clock']
  const layers = PLANES.map((plane, index) => ({
    title: planeLabel(plane, caps.locale), icon: icons[index],
    trailing: `${state.ok ? Number(state.planes?.[plane] ?? 0) : '—'}  ›`,
    action: { id: 'open-layer', args: { plane } },
  }))
  const hits = (state.hits ?? []).map((item) => recordRow(item, caps.locale, true))
  const offset = state.searchOffset ?? 0
  let resultNote = state.searchError ? w.listFailed : !state.query ? '' : state.searching ? w.searching
    : !hits.length ? w.noHit : w.listRange(offset + 1, offset + hits.length, state.searchTotal)
  if (state.searchIncomplete) resultNote += ` · ${w.vaultPartial}`
  return {
    total, planeCount: overviewPlaneCount(state), layers,
    planeSummary: state.ok ? w.memorySummary(total) : state.loadedAt ? w.listFailed : w.loading,
    query: state.query ?? '', hits, resultNote, searchLoose: state.searchLoose === true,
    searchPages: state.query && !state.searching && !state.searchError
      ? pagination(w, 'search-page', offset, state.searchTotal) : [],
    draft: { plane: state.draft?.plane ?? 'explicit', title: '', body: '', readWhen: '' },
    draftNote: state.draftNote ?? '', inject: injectModel(state, caps),
  }
}

// 快照摘要不包含注入全文。显式查看时才走只读详情页。
export function injectModel(state, caps = {}) {
  const w = words(caps.locale)
  const info = state.inject
  if (!info?.enabled) return { on: false, note: w.injectOff, stats: '', tone: 'muted' }
  const bytes = Number(info.bytes) || 0
  const stats = info.stats ? w.nativeInjectStats(info.stats.resident ?? 0, info.stats.index ?? 0) : ''
  if (bytes === 0) return { on: true, note: info.error ? w.stripUnknown : w.injectNever, stats, tone: info.error ? 'warn' : 'muted' }
  const kb = Math.max(1, Math.round(bytes / 1024))
  const age = info.ageSeconds == null ? '' : w.injectAge(Number(info.ageSeconds) || 0)
  const drift = info.changed === true ? w.injectChanged : w.injectSame
  const note = [w.injectOn, `${kb} KB`, age, drift].filter(Boolean).join(' · ')
  return { on: true, kb, note, stats, changed: info.changed === true, tone: info.changed === true ? 'info' : 'muted' }
}

export function stripData(state, locale) {
  const w = words(locale)
  if (state.messageFeedback) {
    const { label, tone } = state.messageFeedback
    return { text: w[label].replace(/[：:]$/, ''), icon: 'book', tone }
  }
  if (state.ok !== true) return { text: w.stripUnknown, icon: 'book', tone: 'warn' }
  return { text: w.stripText(Number(state.total) || 0, overviewPlaneCount(state)), icon: 'book' }
}

export { isEnglish }
