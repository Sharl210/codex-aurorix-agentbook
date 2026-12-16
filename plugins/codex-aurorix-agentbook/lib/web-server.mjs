import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createWebHandler } from './web.js'

const LOOPBACK = '127.0.0.1'

function reply(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  })
  response.end(JSON.stringify(data))
}

export async function startWebPanel({ backend, backendForRequest, injectInfo, snapshotBudget, library, transferPaths, port = 5210 } = {}) {
  if (!backend && !backendForRequest) throw new TypeError('A web panel backend is required')
  let origin
  let closing
  const batchScope = randomUUID()
  const panel = createWebHandler({ backend, backendForRequest, injectInfo, snapshotBudget, library, transferPaths })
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
      const isPage = path === '/'
      if (req.headers.origin !== undefined && req.headers.origin !== origin)
        return reply(res, 403, { ok: false, reason: 'Invalid request origin.' })
      if (!isPage && req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')
        return reply(res, 403, { ok: false, reason: 'Invalid request origin.' })
      if (isPage) {
        if (req.method !== 'GET') return reply(res, 405, { ok: false })
        return await panel(req, res)
      }
      if (!path.startsWith('/api/'))
        return reply(res, 404, { ok: false, reason: 'Not found.' })
      if (req.method !== 'GET' && req.method !== 'POST') return reply(res, 405, { ok: false })
      // A non-secret header prevents cross-origin browser requests from using
      // an HTML form, image or no-CORS fetch to call the local API.
      // A native download navigation cannot provide custom headers. Its
      // one-time ticket is created by a same-origin POST.
      const download = path === '/api/transfer-download' && req.method === 'GET'
      if (!download && req.headers['x-aurorix-request'] !== '1')
        return reply(res, 403, { ok: false, reason: 'Same-origin API request required.' })
      if (req.method === 'POST' && req.headers.origin !== origin)
        return reply(res, 403, { ok: false, reason: 'Same-origin POST required.' })
      const abort = new AbortController()
      res.once('close', () => { if (!res.writableFinished) abort.abort() })
      return await panel(req, res, { batchScope, signal: abort.signal })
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
    url: origin,
    close() {
      if (!closing) {
        const stopServer = new Promise((resolve) => {
          const timer = setTimeout(() => { for (const socket of sockets) socket.destroy() }, 2_000)
          timer.unref()
          server.close(() => { clearTimeout(timer); resolve() })
          server.closeIdleConnections()
        })
        closing = Promise.all([stopServer, panel.close()])
      }
      return closing
    },
  }
}
