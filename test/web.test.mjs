import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { Script } from 'node:vm'
import test from 'node:test'
import { startWebPanel } from '../plugins/codex-aurorix-agentbook/lib/web-server.mjs'
import { backendFor, runtimePaths } from '../plugins/codex-aurorix-agentbook/lib/runtime.mjs'
import { addAttachment, checkAttachments } from '../plugins/codex-aurorix-agentbook/lib/attachments.mjs'

async function panel(t) {
  const root = await mkdtemp(join(process.platform === 'android' ? homedir() : tmpdir(), '.aurorix-web-test-'))
  const paths = runtimePaths({ CODEX_HOME: root })
  const backend = backendFor(paths)
  const web = await startWebPanel({ backend, port:0, async injectInfo() {
    return { enabled:true, text:'合成快照', bytes:12 }
  } })
  t.after(async () => {
    await web.close()
    await rm(root, { recursive:true, force:true })
  })
  const request = (name, {method='GET', headers={}, body} = {}) =>
    fetch(web.origin + '/aurorix/api/' + name, {method,headers:{connection:'close',...headers},body})
  async function exchange(open = web.issueOpenUrl(), origin = web.origin) {
    const ticket = new URLSearchParams(new URL(open).hash.slice(1)).get('open')
    return request('session', {method:'POST',headers:{origin,'x-aurorix-ticket':ticket}})
  }
  const token = (await (await exchange()).json()).token
  assert.ok(token)
  const auth = (payload, extra) => ({
    authorization:'Bearer ' + token, ...(payload !== undefined && {origin:web.origin,'content-type':'application/json'}), ...extra,
  })
  const api = (name, payload) => request(name, {
    ...(payload !== undefined && {method:'POST',body:JSON.stringify(payload)}), headers:auth(payload),
  })
  async function ok(name, payload) {
    const response = await api(name, payload)
    const data = await response.json()
    assert.equal(response.status, 200, JSON.stringify(data))
    return data
  }
  return { root, backend, web, request, exchange, auth, api, ok }
}

test('loopback panel requires an expiring one-use ticket and closes the listener', {timeout: 30_000}, async t => {
  const { backend, web, request, exchange, auth } = await panel(t)
  const open = web.issueOpenUrl()
  assert.match(open, /^http:\/\/127\.0\.0\.1:\d+\/aurorix\/#open=[a-f0-9]{64}$/)
  const html = await fetch(new URL('/aurorix/?lang=en', web.origin), {headers:{connection:'close'}})
  assert.equal(html.headers.get('cache-control'), 'no-store')
  assert.match(html.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  const content = await html.text()
  assert.match(content, /Batch maintenance/)
  assert.match(content, /Attachments/)
  new Script(content.match(/<script[^>]*>([\s\S]*)<\/script>/u)[1])
  assert.equal((await request('state')).status, 401)
  assert.equal((await exchange(open, 'https://example.invalid')).status, 403)
  assert.equal((await exchange(open)).status, 200)
  assert.equal((await exchange(open)).status, 401)
  assert.equal((await request('state', {headers:auth(undefined, {'sec-fetch-site':'cross-site'})})).status, 403)
  assert.equal((await request('write', {method:'POST',headers:auth(undefined)})).status, 403)

  const port = Number(new URL(web.origin).port)
  await assert.rejects(startWebPanel({backend,port}), {code:'EADDRINUSE'})
  await web.close()
  const successor = await startWebPanel({backend,port})
  try {
    assert.equal((await fetch(successor.origin + '/aurorix/api/state', {headers:{...auth(),connection:'close'}})).status, 401)
  } finally {
    await successor.close()
  }
})

test('web UI API round trips Unicode, applies reviewed batches, streams attachments, and separates synthetic vault content', {timeout:60_000}, async t => {
  const {root, backend, api, ok, web, request, auth} = await panel(t)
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
  const uploaded = await request(url, {method:'POST',headers:auth({}, {'content-type':'application/octet-stream'}),body:data})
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
