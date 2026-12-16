import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { Script } from 'node:vm'
import test from 'node:test'
import { startWebPanel } from '../plugins/codex-aurorix-agentbook/lib/web-server.mjs'
import { backendFor, runtimePaths } from '../plugins/codex-aurorix-agentbook/lib/runtime.mjs'
import { startApplicationPanel } from '../plugins/codex-aurorix-agentbook/lib/lifecycle.mjs'
import { hookResult } from '../plugins/codex-aurorix-agentbook/lib/hook.mjs'
import { addAttachment, checkAttachments } from '../plugins/codex-aurorix-agentbook/lib/attachments.mjs'

async function panel(t, { application = false } = {}) {
  const root = await mkdtemp(join(process.platform === 'android' ? homedir() : tmpdir(), '.aurorix-web-test-'))
  const paths = runtimePaths({ CODEX_HOME: root })
  const backend = backendFor(paths)
  const web = application ? await startApplicationPanel({ paths, port:0 }) : await startWebPanel({ backend, port:0, async injectInfo() {
    return { enabled:true, text:'合成快照', bytes:12 }
  } })
  t.after(async () => {
    await web.close()
    await rm(root, { recursive:true, force:true })
  })
  const request = (name, {method='GET', headers={}, body} = {}) =>
    fetch(web.origin + '/api/' + name, {method,headers:{connection:'close',...headers},body})
  const sameOrigin = (payload, extra) => ({
    'x-aurorix-request':'1', ...(payload !== undefined && {origin:web.origin,'content-type':'application/json'}), ...extra,
  })
  const api = (name, payload, headers) => request(name, {
    ...(payload !== undefined && {method:'POST',body:JSON.stringify(payload)}), headers:sameOrigin(payload, headers),
  })
  async function ok(name, payload, headers) {
    const response = await api(name, payload, headers)
    const data = await response.json()
    assert.equal(response.status, 200, JSON.stringify(data))
    return data
  }
  return { root, paths, backend, web, request, sameOrigin, api, ok }
}

test('budget settings persist and produce the exact UTF-8 full-frame preview', {timeout:60_000}, async t => {
  const { paths, backend, web, request, sameOrigin, api, ok } = await panel(t, { application:true })
  await ok('state?summary=1')
  await writeFile(paths.configFile, JSON.stringify({ includeIndex:true }))
  const saved = await backend.write({ plane:'profile', title:'合成预算记录', body:'雪🌨️\n'.repeat(400) })
  assert.equal(saved.ok, true, saved.reason)
  const defaults = { ok:true, supported:true, maxContextBytes:24000, defaultBytes:24000, minBytes:1024, maxBytes:96000, customized:false }
  assert.deepEqual(await ok('snapshot-budget'), defaults)
  const candidate = { maxContextBytes:1024 }
  assert.equal((await request('snapshot-budget')).status, 403)
  assert.equal((await request('snapshot-budget', {
    method:'POST', body:JSON.stringify(candidate), headers:{ origin:web.origin, 'content-type':'application/json' },
  })).status, 403)
  assert.equal((await request('snapshot-budget', {
    method:'POST', body:JSON.stringify(candidate), headers:sameOrigin(candidate, { origin:'http://example.invalid' }),
  })).status, 403)
  for (const value of [-1, 1023, 96001, 1024.5, '1024', true, [], {}]) {
    assert.equal((await api('snapshot-budget', { maxContextBytes:value })).status, 400, JSON.stringify(value))
  }
  assert.equal((await api('snapshot-budget', { maxContextBytes:1024, unrelated:true })).status, 400)
  assert.equal((await api('snapshot-budget', {})).status, 400)
  assert.deepEqual(await ok('snapshot-budget'), defaults)
  assert.deepEqual(await ok('snapshot-budget', candidate), { ...defaults, ...candidate, customized:true })
  const small = await ok('injection?preview=1&refresh=1')
  assert.equal(small.omitted, 1)
  assert.equal(small.bytes, Buffer.byteLength(small.text))
  assert.ok(small.bytes <= candidate.maxContextBytes)
  assert.match(small.text, /未载请检索/)
  assert.doesNotMatch(small.text, /合成预算记录/)
  const event = { session_id:'budget-web-fixture', hook_event_name:'SessionStart', source:'startup' }
  assert.equal((await hookResult(event, paths)).hookSpecificOutput.additionalContext, small.text)
  assert.deepEqual(await ok('snapshot-budget', { maxContextBytes:96000 }), { ...defaults, maxContextBytes:96000, customized:true })
  assert.deepEqual(await ok('snapshot-budget', { maxContextBytes:null }), defaults)
  const restored = await ok('injection?preview=1')
  assert.equal(restored.omitted, 0)
  assert.match(restored.text, /合成预算记录/)
  assert.ok(restored.bytes > small.bytes && restored.bytes <= defaults.maxContextBytes)
  assert.deepEqual(JSON.parse(await readFile(paths.configFile, 'utf8')), { includeIndex:true })
})

test('loopback panel opens directly at the root and closes the listener', {timeout: 30_000}, async t => {
  const { backend, web, request, sameOrigin } = await panel(t)
  assert.equal(web.url, web.origin)
  assert.match(web.url, /^http:\/\/127\.0\.0\.1:\d+$/)
  const html = await fetch(new URL('/?lang=en', web.origin), {headers:{connection:'close'}})
  assert.equal(html.status, 200)
  assert.equal(html.headers.get('set-cookie'), null)
  assert.equal(html.headers.get('cache-control'), 'no-store')
  assert.match(html.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  const content = await html.text()
  assert.match(content, /Batch maintenance/)
  assert.match(content, /Attachments/)
  new Script(content.match(/<script[^>]*>([\s\S]*)<\/script>/u)[1])
  assert.equal((await fetch(new URL('/aurorix/', web.origin))).status, 404)
  assert.equal((await request('session', {method:'POST',headers:sameOrigin({})})).status, 404)
  assert.equal((await request('state')).status, 403)
  assert.equal((await request('state', {headers:sameOrigin()})).status, 200)
  assert.equal((await request('state', {headers:sameOrigin(undefined, {'sec-fetch-site':'cross-site'})})).status, 403)
  assert.equal((await request('write', {method:'POST',headers:sameOrigin()})).status, 403)

  const port = Number(new URL(web.origin).port)
  await assert.rejects(startWebPanel({backend,port}), {code:'EADDRINUSE'})
  await web.close()
  const successor = await startWebPanel({backend,port})
  try {
    assert.equal((await fetch(successor.origin + '/api/state', {headers:{...sameOrigin(),connection:'close'}})).status, 200)
  } finally {
    await successor.close()
  }
})

test('library picker and hand entry switch the shared library, persist across restart, and reset', {timeout:60_000}, async t => {
  const { root, paths, web, api, ok } = await panel(t, { application:true })
  const defaultRoot = paths.bookRoot
  const initial = await ok('library-settings')
  assert.equal(initial.ok, true)
  assert.equal(initial.path, defaultRoot)
  assert.equal(initial.defaultPath, defaultRoot)
  assert.equal(typeof initial.platform, 'string')
  assert.equal(typeof initial.libraryVersion, 'string')
  const initialHeaders = { 'x-aurorix-library':initial.libraryVersion }

  const defaultRecord = (await ok('write', { title:'Synthetic default library', body:'DEFAULT-LIBRARY-CONTENT' })).record
  const event = { session_id:'library-web-fixture', hook_event_name:'SessionStart', source:'startup' }
  assert.match((await hookResult(event, paths)).hookSpecificOutput.additionalContext, /DEFAULT-LIBRARY-CONTENT/)
  const preview = (await ok('batch', {action:'move',ids:[defaultRecord.id],to_plane:'long_term'})).result
  assert.equal(preview.items[0].result, 'planned')

  const parent = await realpath(root)
  const toOpen = join(parent, '现有记忆库')
  const empty = join(parent, '空目录')
  const unrelated = join(parent, '其他文件')
  await Promise.all([mkdir(toOpen), mkdir(empty), mkdir(unrelated)])
  await writeFile(join(unrelated, 'unrelated.txt'), 'Synthetic unrelated file')
  const preexistingBackend = backendFor({ ...paths, bookRoot:toOpen })
  const existing = await preexistingBackend.write({ plane:'explicit', title:'Synthetic existing library', body:'EXISTING-LIBRARY-CONTENT' })
  assert.equal(existing.ok, true, existing.reason)

  const picked = await ok('library-folders', { path:parent })
  assert.equal(picked.path, parent)
  assert.ok(picked.roots.length > 0)
  assert.ok(picked.folders.some(entry => entry.name === '现有记忆库' && entry.path === toOpen))
  assert.ok(picked.folders.some(entry => entry.name === '空目录' && entry.path === empty))
  assert.ok(picked.folders.some(entry => entry.name === '其他文件' && entry.path === unrelated))

  for (const path of [unrelated, 'relative/path', join(unrelated, 'unrelated.txt')]) {
    const rejected = await api('library-settings', { path })
    assert.equal(rejected.status, 400, await rejected.text())
  }
  assert.equal((await ok('library-settings')).path, defaultRoot)
  assert.equal(await readFile(join(unrelated, 'unrelated.txt'), 'utf8'), 'Synthetic unrelated file')

  const switched = await ok('library-settings', { path:toOpen }, initialHeaders)
  assert.equal(switched.path, toOpen)
  assert.equal(switched.defaultPath, defaultRoot)
  assert.notEqual(switched.libraryVersion, initial.libraryVersion)
  const staleSave = await api('library-settings', { path:null }, initialHeaders)
  assert.equal(staleSave.status, 409)
  assert.equal((await staleSave.json()).code, 'library_changed')
  const staleWrite = await api('write', { title:'Synthetic stale write', body:'Do not save this after switching libraries.' }, initialHeaders)
  assert.equal(staleWrite.status, 409)
  assert.equal((await staleWrite.json()).code, 'library_changed')
  assert.equal((await ok('library-settings', undefined, initialHeaders)).libraryVersion, switched.libraryVersion)
  assert.equal((await ok('state?summary=1')).total, 1)
  assert.equal((await ok('detail', {id:existing.record.id})).detail.body, 'EXISTING-LIBRARY-CONTENT')
  assert.equal((await api('detail', {id:defaultRecord.id})).status, 404)
  assert.equal((await api('batch', {action:'move',apply:true,plan:preview.plan})).status, 400)
  const changed = (await hookResult({ ...event, hook_event_name:'UserPromptSubmit' }, paths)).hookSpecificOutput.additionalContext
  assert.match(changed, /EXISTING-LIBRARY-CONTENT/)
  assert.doesNotMatch(changed, /DEFAULT-LIBRARY-CONTENT/)

  await web.close()
  const restarted = await startApplicationPanel({ paths, port:0 })
  t.after(() => restarted.close())
  async function restartedApi(action, payload) {
    const headers = { 'x-aurorix-request':'1', connection:'close' }
    const options = payload === undefined ? { headers } : {
      method:'POST',
      headers:{ ...headers, origin:restarted.origin, 'content-type':'application/json' },
      body:JSON.stringify(payload),
    }
    const response = await fetch(restarted.origin + '/api/' + action, options)
    const result = await response.json()
    assert.equal(response.status, 200, JSON.stringify(result))
    return result
  }
  assert.equal((await restartedApi('library-settings')).path, toOpen)
  assert.equal((await restartedApi('detail', {id:existing.record.id})).detail.body, 'EXISTING-LIBRARY-CONTENT')
  assert.equal((await restartedApi('library-settings', { path:empty })).path, empty)
  assert.equal((await restartedApi('state?summary=1')).total, 0)
  assert.equal((await restartedApi('library-settings', { path:null })).path, defaultRoot)
  assert.equal((await restartedApi('detail', {id:defaultRecord.id})).detail.body, 'DEFAULT-LIBRARY-CONTENT')
})

test('web UI API round trips Unicode, applies reviewed batches, streams attachments, and separates synthetic vault content', {timeout:60_000}, async t => {
  const {root, backend, api, ok, web, request, sameOrigin} = await panel(t)
  const status = await ok('state?summary=1')
  assert.equal(status.total, 0)
  const text = '第一行\n合成河流 😀\n'
  const record = (await ok('write', {title:'合成河流',body:text})).record
  assert.equal((await backend.read(record.id)).record.content, text)
  assert.equal((await ok('detail', {id:record.id})).detail.body, text)
  const preview = (await ok('batch', {action:'move',ids:[record.id],to_plane:'long_term'})).result
  assert.equal(preview.items[0].result, 'planned')
  assert.equal((await backend.read(record.id)).record.plane, 'explicit')
  assert.equal((await api('batch', {action:'move',apply:true,ids:[record.id],to_plane:'long_term'})).status, 400)
  const apply = (await ok('batch', {action:'move',apply:true,plan:preview.plan})).result
  assert.equal(apply.items[0].result, 'applied')
  assert.equal((await backend.read(record.id)).record.plane, 'long_term')
  assert.equal((await api('batch', {action:'move',apply:true,plan:preview.plan})).status, 400)

  const data = Buffer.from('合成附件 😀\n')
  const original = join(root,'original.txt')
  await writeFile(original,data)
  const copy = await addAttachment(backend, record.id, original, '证据.txt')
  const url = 'attachment-upload?' + new URLSearchParams({id:record.id,name:'新证据.txt'})
  const uploaded = await request(url, {method:'POST',headers:sameOrigin({}, {'content-type':'application/octet-stream'}),body:data})
  assert.equal(uploaded.status,200,await uploaded.clone().text())
  const [first, second] = (await ok('attachment-list',{id:record.id})).items
  assert.ok(first && second)
  const downloaded = await api('attachment-download',{id:record.id,file:copy.name})
  assert.equal(downloaded.status, 200)
  assert.match(downloaded.headers.get('content-disposition'), /attachment; filename\*=UTF-8/)
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()),data)
  await ok('attachment-remove',{id:record.id,file:copy.name})
  const opened = (await ok('detail',{id:record.id})).detail
  await ok('delete',{id:record.id,plane:opened.plane,revision:opened.revision})
  assert.deepEqual(await readFile(original),data)
  assert.equal((await api('detail',{id:record.id})).status,404)
  assert.equal((await api('attachment-list',{id:record.id})).status,404)
  const orphan = join(backend.root, 'planes', 'explicit', 'records', 'test-orphan-refs')
  await mkdir(orphan)
  assert.deepEqual(await checkAttachments(backend), {
    orphans: 1, items: [{ dir: 'planes/explicit/records/test-orphan-refs' }],
  })

  const fixture = 'synthetic-test-value-🎈'
  const secret = (await ok('vault-save',{ident:'test-fixture',purpose:'Synthetic test',body:fixture})).detail
  assert.equal((await ok('detail',{id:secret.id,kind:'vault'})).detail.body,fixture)
  assert.doesNotMatch(JSON.stringify(await ok('vault-list',{query:'test'})),/synthetic-test-value/)
  assert.equal((await ok('injection-text')).text,'合成快照')
  await ok('vault-delete',{ident:secret.id,expectedVersion:secret.version})
  assert.equal((await api('detail',{id:secret.id,kind:'vault'})).status,404)
  assert.ok(web.origin)
})
