/**
 * 调度服务 HTTP 接口：站牌、车载设备与调度员共用的 Node.js 服务。
 * 只用 Node 自带模块；所有业务规则在 desk.js。
 */
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { DispatchDesk } from './desk.js'

const readBody = async req => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  if (!raw) return {}
  return JSON.parse(raw)
}

export function createApp(desk = new DispatchDesk()) {
  // [method, 路径段模式, handler(body, params, query)]
  const routes = [
    // 基础资料
    ['POST', ['admin', 'platforms'], b => desk.addPlatform(b)],
    ['POST', ['admin', 'trips'], b => desk.addTrip(b)],
    ['POST', ['admin', 'visits'], b => desk.addVisit(b)],
    // 站牌
    ['POST', ['wayside', 'requests'], b => desk.registerWait(b)],
    ['GET', ['wayside', 'requests', ':id'], (_b, p) => wrapNullable(desk.requestView(p.id))],
    ['POST', ['wayside', 'requests', ':id', 'cancel'], (b, p) => desk.cancelWait({ id: p.id, at: b.at })],
    ['POST', ['wayside', 'requests', ':id', 'accept'], (b, p) => desk.acceptDiversion({ id: p.id, at: b.at })],
    ['GET', ['wayside', 'platforms', ':id'], (_b, p, q) => desk.waysideView(p.id, { direction: q.get('direction'), at: num(q.get('at'), 0) })],
    ['POST', ['wayside', 'reports'], b => desk.waysideReport(b)],
    // 车载
    ['POST', ['cab', 'messages'], b => desk.cabMessage(b)],
    ['POST', ['cab', 'panel'], b => desk.panelStatus(b)],
    ['GET', ['cab', 'trips', ':trip', 'visits', ':visit', 'obligations'], (_b, p, q) => desk.obligationsView(p.trip, p.visit, num(q.get('at'), null))],
    // 调度员
    ['POST', ['dispatch', 'requests'], b => desk.importRequest(b)],
    ['POST', ['dispatch', 'closures'], b => desk.registerClosure(b)],
    ['POST', ['dispatch', 'handovers'], b => desk.registerHandover(b)],
    ['GET', ['dispatch', 'requests', ':id'], (_b, p) => wrapNullable(desk.requestAuditView(p.id))],
    ['GET', ['dispatch', 'visits', ':id'], (_b, p) => wrapNullable(desk.visitView(p.id))],
    ['GET', ['dispatch', 'attention'], () => desk.attention()],
    ['GET', ['health'], () => ({ ok: true })],
  ]

  const num = (s, d) => (s == null ? d : Number(s))
  const wrapNullable = v => (v == null ? { ok: false, error: 'notFound' } : { ok: true, ...typeof v === 'object' && !Array.isArray(v) ? v : { value: v } })

  const match = (method, segments) => {
    for (const [m, pattern, handler] of routes) {
      if (m !== method || pattern.length !== segments.length) continue
      const params = {}
      let hit = true
      for (let i = 0; i < pattern.length; i++) {
        if (pattern[i].startsWith(':')) params[pattern[i].slice(1)] = decodeURIComponent(segments[i])
        else if (pattern[i] !== segments[i]) { hit = false; break }
      }
      if (hit) return { handler, params }
    }
    return null
  }

  return createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(body) + '\n')
    }
    try {
      const url = new URL(req.url, 'http://localhost')
      const segments = url.pathname.split('/').filter(Boolean)
      const found = match(req.method, segments)
      if (!found) return send(404, { ok: false, error: 'noRoute' })
      const body = req.method === 'POST' ? await readBody(req) : {}
      const result = found.handler(body, found.params, url.searchParams)
      if (result?.ok === false) {
        const status = String(result.error).startsWith('unknown') || result.error === 'notFound' ? 404 : 409
        return send(status, result)
      }
      return send(200, result)
    } catch (err) {
      return send(400, { ok: false, error: 'badRequest', detail: String(err?.message ?? err) })
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8080)
  createApp().listen(port, () => {
    process.stdout.write(`调度服务已启动：http://localhost:${port}\n`)
  })
}
