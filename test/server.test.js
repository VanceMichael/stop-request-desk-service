import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createApp } from '../src/server.js'

const records = JSON.parse(await readFile(new URL('../samples/records.json', import.meta.url), 'utf8'))

test('HTTP 接口：站牌、车载与调度员共用同一套服务', async t => {
  const app = createApp()
  await new Promise(resolve => app.listen(0, resolve))
  t.after(() => app.close())
  const base = `http://localhost:${app.address().port}`

  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, body: await res.json() }
  }

  // 登记基础资料
  for (const p of records.platforms) assert.equal((await call('POST', '/admin/platforms', p)).status, 200)
  for (const tr of records.trips) assert.equal((await call('POST', '/admin/trips', tr)).status, 200)
  for (const v of records.visits) assert.equal((await call('POST', '/admin/visits', v)).status, 200)

  // 站牌上报候车：站台 + 方向
  const wait = await call('POST', '/wayside/requests', { platform: 'P1', direction: 'clockwise', at: 500 })
  assert.equal(wait.status, 200)
  assert.equal(wait.body.assigned.id, 'A2')
  const wid = wait.body.request.id

  // 车载确认进站后，撤单被拒绝
  await call('POST', '/cab/messages', { vehicle: 'BUS-A', duty: 12, seq: 1, occurred: 504, kind: 'approach', visit: 'A2' })
  const cancel = await call('POST', `/wayside/requests/${wid}/cancel`, { at: 506 })
  assert.equal(cancel.status, 409)
  assert.equal(cancel.body.error, 'commitmentLocked')

  // 司机查询停靠义务
  const ob = await call('GET', '/cab/trips/T1/visits/A2/obligations?at=505')
  assert.ok(ob.body.obligations.some(o => o.request === wid))

  // 调度员登记关站，乘客收到邻站方案
  await call('POST', '/dispatch/closures', { id: 'CL1', platform: 'P1', from: 507, to: 530, alternative: 'P3' })
  const view = await call('GET', `/wayside/requests/${wid}`)
  assert.equal(view.body.state, 'diversionPending')
  assert.equal(view.body.waitAt.platform, 'P3')

  // 站牌视图：还能在哪里等、还有没有车来
  const sign = await call('GET', '/wayside/platforms/P1?direction=clockwise&at=510')
  assert.equal(sign.body.status, 'closed')
  assert.equal(sign.body.alternative.vehicleComing, true)

  // 调度员凭请求号追溯
  const audit = await call('GET', `/dispatch/requests/${wid}`)
  assert.ok(audit.body.audit.some(a => a.kind === 'cancelRejected'))
  assert.ok(audit.body.audit.some(a => a.kind === 'diversionProposed'))

  // 未知资源
  assert.equal((await call('GET', '/dispatch/requests/NOPE')).status, 404)
})
