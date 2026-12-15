import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { createWebHandler } from './web.js'

const LOOPBACK = '127.0.0.1'
const PREFIX = '/aurorix'
const ticketLifetime = 2 * 60_000
const sessionLifetime = 8 * 60 * 60_000
const secretPattern = /^[a-f0-9]{64}$/

function issue(store, lifetime, limit) {
  const now = Date.now()
  for (const [key, time] of store) {
    if (time <= now || store.size >= limit) store.delete(key)
  }
  const token = randomBytes(32).toString('hex')
  store.set(hash(token), now + lifetime)
  return token
}

const hash = token => createHash('sha256').update(token).digest('hex')

function lookup(store, token, consume = false) {
  if (typeof token !== 'string' || !secretPattern.test(token)) return
  const key = hash(token)
  const time = store.get(key)
  if (time === undefined) return
  if (consume || time <= Date.now()) store.delete(key)
  if (time > Date.now()) return key
}

function reply(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  })
  response.end(JSON.stringify(data))
}

export async function startWebPanel({ backend, injectInfo, snapshotBudget, port = 5210 } = {}) {
  if (!backend) throw new TypeError('A web panel backend is required')
  let origin
  let closing
  const tickets = new Map()
  const sessions = new Map()
  const panel = createWebHandler({ backend, injectInfo, snapshotBudget })
  const sockets = new Set()
  const server = createServer({
    headersTimeout: 8_000,
    requestTimeout: 45_000,
    keepAliveTimeout: 3_000,
    maxHeaderSize: 8_192,
  }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    try {
      if (closing) return reply(res, 503, { ok: false, reason: 'Panel is closing.' })
      if (req.socket.remoteAddress !== LOOPBACK || req.headers.host !== new URL(origin).host)
        return reply(res, 403, { ok: false, reason: 'Invalid host.' })
      if (!req.url?.startsWith('/') || req.url.startsWith('//'))
        return reply(res, 400, { ok: false, reason: 'Invalid request target.' })
      const requestUrl = new URL(req.url, origin)
      if (requestUrl.origin !== origin) return reply(res, 400, { ok: false, reason: 'Invalid request target.' })
      const path = requestUrl.pathname
      const isPage = path === PREFIX || path === PREFIX + '/' || path === '/'
      if (req.headers.origin !== undefined && req.headers.origin !== origin)
        return reply(res, 403, { ok: false, reason: 'Invalid request origin.' })
      if (!isPage && req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')
        return reply(res, 403, { ok: false, reason: 'Invalid request origin.' })
      if (path === '/') {
        if (req.method !== 'GET') return reply(res, 405, { ok: false })
        res.writeHead(308, { location: PREFIX + '/' })
        return res.end()
      }
      if (isPage) {
        if (req.method !== 'GET') return reply(res, 405, { ok: false })
        return await panel(req, res)
      }
      if (!path.startsWith(PREFIX + '/api/'))
        return reply(res, 404, { ok: false, reason: 'Not found.' })
      if (req.method === 'POST' && req.headers.origin !== origin)
        return reply(res, 403, { ok: false, reason: 'Same-origin POST required.' })
      if (path === PREFIX + '/api/session') {
        if (req.method !== 'POST') return reply(res, 405, { ok: false })
        if (!lookup(tickets, req.headers['x-aurorix-ticket'], true))
          return reply(res, 401, { ok: false, reason: 'Open the panel again using agentbook open.' })
        return reply(res, 200, { ok: true, token: issue(sessions, sessionLifetime, 64) })
      }
      const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
      const sessionKey = lookup(sessions, token)
      if (!sessionKey)
        return reply(res, 401, { ok: false, reason: 'Open the panel again using agentbook open.' })
      const abort = new AbortController()
      res.once('close', () => { if (!res.writableFinished) abort.abort() })
      return await panel(req, res, { sessionKey, signal: abort.signal })
    } catch {
      if (res.destroyed) return
      if (res.headersSent) res.destroy()
      else reply(res, 500, { ok: false, reason: 'Cannot complete this request.' })
    }
  })

  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: LOOPBACK, port, exclusive: true }, () => {
      server.off('error', reject)
      origin = 'http://' + LOOPBACK + ':' + server.address().port
      resolve()
    })
  })

  return {
    origin,
    server,
    issueOpenUrl() {
      if (closing) throw new Error('Panel is closing')
      return origin + PREFIX + '/#open=' + issue(tickets, ticketLifetime, 64)
    },
    close() {
      if (!closing) {
        tickets.clear()
        sessions.clear()
        closing = new Promise((resolve) => {
          const timer = setTimeout(() => { for (const socket of sockets) socket.destroy() }, 2_000)
          timer.unref()
          server.close(() => { clearTimeout(timer); resolve() })
          server.closeIdleConnections()
        })
      }
      return closing
    },
  }
}
