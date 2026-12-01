import assert from 'node:assert/strict'
import test from 'node:test'
import { loadRecords, replay } from '../tools/replay-sample.js'

const records = await loadRecords()
const { desk, outcomes } = replay(records)
const outcome = id => outcomes.find(o => o.id === id)

test('重放：全部事件可处理，重复报文被拒', () => {
  const dup = outcome('M4')
  assert.equal(dup.ok, false)
  assert.equal(dup.error, 'duplicateMessage') // 与 M3 同（车辆,轮值,序号）
  assert.equal(desk.rejectedMessages.length, 1)
})

test('重放：R1 候车锁定后撤单被拒，关站后改提邻站接车', () => {
  const view = desk.requestAuditView('R1')
  assert.equal(view.state, 'diversionPending')
  assert.equal(view.proposal.platform, 'P3')
  assert.equal(view.proposal.visit, 'A3') // 替代站下一班 515
  assert.equal(view.proposal.reason, '站台临时关闭')
  const kinds = view.audit.map(a => a.kind)
  assert.ok(kinds.includes('locked')) // 504 进站锁定
  assert.ok(kinds.includes('cancelRejected')) // R4(506) 撤单被拒
  assert.ok(kinds.includes('diversionProposed')) // 507 关站改派
  assert.equal(outcome('R4').ok, false)
  assert.equal(outcome('R4').error, 'commitmentLocked')
})

test('重放：R2 协助经关站、换车、双方确认后在替代站完成', () => {
  const view = desk.requestAuditView('R2')
  assert.equal(view.state, 'fulfilled')
  assert.deepEqual(view.result, { kind: 'fulfilled', at: 527, visit: 'B3', trip: 'T2' })
  assert.equal(view.alternativeConfirmed, true)
  assert.equal(view.confirmations.driverBy, 'T2')
  const kinds = view.audit.map(a => a.kind)
  for (const k of ['registered', 'bell', 'closureBlocksTarget', 'vehicleChanged', 'takeoverConfirmed', 'physicalTransfer', 'helperAvailable', 'alternativeConfirmed', 'assistancePresent', 'fulfilled']) {
    assert.ok(kinds.includes(k), `审计缺少 ${k}`)
  }
  // 后车确认 M2 按 occurred 计入，与入库顺序 arrival=2 无关
  assert.equal(outcome('M2').res.counted, true)
})

test('重放：R3 在关站期间登记，直接得到邻站方案', () => {
  const view = desk.requestAuditView('R3')
  assert.equal(view.state, 'diversionPending')
  assert.equal(view.proposal.visit, 'B3')
})

test('重放：停靠结论以司机回报为准，先到先定', () => {
  assert.deepEqual(desk.visitView('A2').resolution, { kind: 'passed', at: 509, by: 'T1' })
  assert.deepEqual(desk.visitView('B3').resolution, { kind: 'stopped', at: 527, by: 'T2' })
  assert.equal(desk.visitView('A1').resolution, null) // 未回报，不成立
})

test('重放：没有事项被错记为取消或送达，人工队列为空', () => {
  const att = desk.attention()
  assert.deepEqual(att.manual, [])
  assert.deepEqual(att.missed, [])
  assert.deepEqual(att.awaitingDispatch, [])
})

test('重放：站牌只看得到还能在哪里等、还有没有车来', () => {
  const sign = desk.waysideView('P1', { direction: 'clockwise', at: 510 })
  assert.equal(sign.status, 'closed')
  assert.equal(sign.canWaitHere, false)
  assert.equal(sign.alternative.platform, 'P3')
  assert.ok(sign.alternative.upcoming.some(v => v.id === 'A3'))
  const r1 = desk.requestView('R1')
  assert.equal(r1.waitAt.platform, 'P3')
  assert.equal(r1.reason, '站台临时关闭')
})
