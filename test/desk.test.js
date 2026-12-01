import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { DispatchDesk } from '../src/desk.js'

const records = JSON.parse(await readFile(new URL('../samples/records.json', import.meta.url), 'utf8'))

// 用样本里的站台/班次/停靠做拓扑（P1 槐桥、P3 堤边路有无障碍坡道，P2 无；
// T1 顺时针两次经过 P1：A1@485、A2@508，再 A3@P3 515；T2：B1/B2/B3；T3 逆时针 C1）
const baseDesk = () => {
  const desk = new DispatchDesk()
  for (const p of records.platforms) desk.addPlatform(p)
  for (const t of records.trips) desk.addTrip(t)
  for (const v of records.visits) desk.addVisit(v)
  return desk
}

const cab = (desk, tripId, msg) => {
  const t = desk.trips.get(tripId)
  return desk.cabMessage({ vehicle: t.vehicle, duty: t.duty, ...msg })
}

test('同名站点两次经过按 position 区分，下客请求不会记错到另一次', () => {
  const desk = baseDesk()
  const early = desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 480 })
  assert.equal(early.assigned.id, 'A1') // 485 那趟
  const later = desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 496 })
  assert.equal(later.assigned.id, 'A2') // A1(485)、B1(494) 已过，取第二次经过的 A2(508)

  const bell = cab(desk, 'T1', { seq: 1, occurred: 503, kind: 'bell', visit: 'A2' })
  assert.equal(bell.ok, true)
  const a2 = desk.obligationsView('T1', 'A2', 504)
  assert.ok(a2.obligations.some(o => o.kind === 'alight'))
  const a1 = desk.obligationsView('T1', 'A1', 484)
  assert.equal(a1.obligations.filter(o => o.kind === 'alight').length, 0) // A1 不受 A2 按铃影响
  assert.ok(a1.obligations.some(o => o.request === early.request.id)) // A1 上只有自己的候车
})

test('候车按站台+方向指派下一班符合条件的车', () => {
  const desk = baseDesk()
  const ccw = desk.registerWait({ platform: 'P1', direction: 'counterclockwise', at: 488 })
  assert.equal(ccw.assigned.id, 'C1') // 逆时针只匹配 C1
  const cw = desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 488 })
  assert.equal(cw.assigned.id, 'B1') // A1(485) 已过，取 B1(494)
  const after = desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 496 })
  assert.equal(after.assigned.id, 'A2') // B1 也过点后取 A2(508)
})

test('乘客获告知接车班次后，不因后车预计先到而悄悄换车', () => {
  const desk = baseDesk()
  const res = desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 490 })
  const id = res.request.id
  assert.equal(res.assigned.id, 'B1')
  // 后来出现一班预计更早的车
  desk.addTrip({ id: 'T9', run: '环线顺时', vehicle: 'BUS-Z', duty: 1, start: 480 })
  desk.addVisit({ id: 'Z1', trip: 'T9', platform: 'P1', direction: 'clockwise', position: 2, due: 491 })
  const view = desk.requestView(id)
  assert.equal(view.vehicle.visit, 'B1') // 仍是原班次
  assert.equal(view.vehicle.trip, 'T2')
})

test('锁定前可撤单；进站窗口锁定后取消被拒绝且承诺保留', () => {
  const desk = baseDesk()
  const ok = desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 490 })
  const cancelled = desk.cancelWait({ id: ok.request.id, at: 491 })
  assert.equal(cancelled.ok, true)
  assert.equal(desk.requestView(ok.request.id).state, 'cancelled')

  const res = desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 500 })
  const id = res.request.id
  cab(desk, 'T1', { seq: 1, occurred: 504, kind: 'approach', visit: 'A2' })
  const rejected = desk.cancelWait({ id, at: 506 })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error, 'commitmentLocked')
  const obligations = desk.obligationsView('T1', 'A2', 506)
  assert.ok(obligations.obligations.some(o => o.request === id)) // 承诺仍在
  assert.deepEqual(desk.visitView('A2').decision.obligations, [id]) // 进站快照留痕
  assert.ok(desk.requestAuditView(id).audit.some(a => a.kind === 'cancelRejected'))
})

test('协助任务没有按铃也出现在司机的停靠义务里', () => {
  const desk = baseDesk()
  desk.importRequest({ id: 'R2', kind: 'assist', platform: 'P1', visit: 'A2', trip: 'T1', at: 486, helper: 'H-1' })
  const view = desk.obligationsView('T1', 'A2', 500)
  const item = view.obligations.find(o => o.request === 'R2')
  assert.ok(item)
  assert.equal(item.kind, 'assist')
  assert.equal(item.bell, false)
  assert.equal(item.helper, 'H-1')
  assert.equal(view.mayPass, false)
})

test('越站条件：无义务 + 站台确认无人 + 面板状态可确认，三者缺一不可', () => {
  // 全齐：可越站
  let desk = baseDesk()
  desk.waysideReport({ platform: 'P1', visit: 'A1', at: 483, kind: 'empty' })
  desk.panelStatus({ vehicle: 'BUS-A', duty: 12, at: 481, connected: true })
  assert.equal(desk.obligationsView('T1', 'A1', 484).mayPass, true)

  // 面板失联：没收到请求不等于无人下车
  desk = baseDesk()
  desk.waysideReport({ platform: 'P1', visit: 'A1', at: 483, kind: 'empty' })
  desk.panelStatus({ vehicle: 'BUS-A', duty: 12, at: 481, connected: false })
  let view = desk.obligationsView('T1', 'A1', 484)
  assert.equal(view.mayPass, false)
  assert.ok(view.reasons.includes('车载面板状态未确认'))

  // 站台未确认无人
  desk = baseDesk()
  desk.panelStatus({ vehicle: 'BUS-A', duty: 12, at: 481, connected: true })
  view = desk.obligationsView('T1', 'A1', 484)
  assert.equal(view.mayPass, false)
  assert.ok(view.reasons.includes('站台未确认无人等候'))

  // empty 之后又有 passengerWait
  desk.waysideReport({ platform: 'P1', visit: 'A1', at: 483, kind: 'empty' })
  desk.waysideReport({ platform: 'P1', visit: 'A1', at: 484, kind: 'passengerWait' })
  assert.equal(desk.obligationsView('T1', 'A1', 485).mayPass, false)

  // 有停靠义务
  desk = baseDesk()
  desk.waysideReport({ platform: 'P1', visit: 'A1', at: 483, kind: 'empty' })
  desk.panelStatus({ vehicle: 'BUS-A', duty: 12, at: 481, connected: true })
  desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 480 })
  view = desk.obligationsView('T1', 'A1', 484)
  assert.equal(view.mayPass, false)
  assert.ok(view.reasons.includes('有停靠义务'))
})

test('进站窗口的判定快照随 approach 留存', () => {
  const desk = baseDesk()
  desk.waysideReport({ platform: 'P1', visit: 'A1', at: 483, kind: 'empty' })
  // 面板状态未知时确认进站：不得判为可越站
  const res = cab(desk, 'T1', { seq: 1, occurred: 484, kind: 'approach', visit: 'A1' })
  assert.equal(res.decision.mayPass, false)
  assert.ok(res.decision.reasons.includes('车载面板状态未确认'))
})

test('关站：候车改提邻站接车，乘客接受后生效并告知原因', () => {
  const desk = baseDesk()
  const res = desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 500 })
  const id = res.request.id
  desk.registerClosure({ id: 'CL1', platform: 'P1', from: 507, to: 530, alternative: 'P3' })

  let view = desk.requestView(id)
  assert.equal(view.state, 'diversionPending')
  assert.equal(view.waitAt.platform, 'P3')
  assert.equal(view.vehicle.visit, 'A3') // 替代站下一班
  assert.equal(view.reason, '站台临时关闭')
  assert.equal(view.needsAccept, true)

  const accepted = desk.acceptDiversion({ id, at: 508 })
  assert.equal(accepted.ok, true)
  view = desk.requestView(id)
  assert.equal(view.state, 'open')
  assert.equal(view.vehicle.trip, 'T1')
  assert.equal(view.vehicle.visit, 'A3')

  // 站牌视图：P1 关闭期间不能等，替代站还有车来
  const sign = desk.waysideView('P1', { direction: 'clockwise', at: 510 })
  assert.equal(sign.status, 'closed')
  assert.equal(sign.canWaitHere, false)
  assert.equal(sign.alternative.platform, 'P3')
  assert.equal(sign.alternative.vehicleComing, true)
})

test('关站期间在关站站台新登记候车，直接给出邻站方案', () => {
  const desk = baseDesk()
  desk.registerClosure({ id: 'CL1', platform: 'P1', from: 507, to: 530, alternative: 'P3' })
  const res = desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 510 })
  assert.equal(res.ok, false)
  assert.equal(res.error, 'platformClosed')
  assert.equal(res.alternative, 'P3')
  assert.ok(res.upcoming.some(v => v.id === 'A3'))
})

test('关站期间未找妥接应的协助任务交人工，不算取消也不算送达', () => {
  const desk = baseDesk()
  desk.importRequest({ id: 'R2', kind: 'assist', platform: 'P1', visit: 'A2', trip: 'T1', at: 486, helper: 'H-1' })
  desk.registerClosure({ id: 'CL1', platform: 'P1', from: 507, to: 530, alternative: 'P3' })
  assert.equal(desk.requestAuditView('R2').state, 'needsArrangement')

  cab(desk, 'T1', { seq: 1, occurred: 509, kind: 'passed', visit: 'A2' }) // 原车越过关闭站台
  assert.equal(desk.requestAuditView('R2').state, 'needsArrangement') // 本车还有 A3 可安排，暂不交人工

  cab(desk, 'T1', { seq: 2, occurred: 516, kind: 'passed', visit: 'A3' }) // 本车替代站班次也过了
  const view = desk.requestAuditView('R2')
  assert.equal(view.state, 'manual')
  assert.equal(view.result.reason, '关闭期间未找妥接应')
  assert.notEqual(view.state, 'cancelled')
  assert.notEqual(view.state, 'fulfilled')
  assert.ok(desk.attention().manual.includes('R2'))
})

test('换车：换乘确认前乘客仍归原车，双方确认后替代站安排成立，实际停靠后办结', () => {
  const desk = baseDesk()
  desk.importRequest({ id: 'R2', kind: 'assist', platform: 'P1', visit: 'A2', trip: 'T1', at: 486, helper: 'H-1' })
  desk.registerClosure({ id: 'CL1', platform: 'P1', from: 507, to: 530, alternative: 'P3' })
  cab(desk, 'T1', { seq: 1, occurred: 509, kind: 'passed', visit: 'A2' })

  // 接手前的后车确认（occurred 早于换车登记）不计入新车
  cab(desk, 'T2', { seq: 9, occurred: 505, kind: 'takeoverConfirmed', visit: 'B3', request: 'R2' })
  desk.registerHandover({ id: 'H1', request: 'R2', next: 'T2', platform: 'P3', at: 511, kind: 'vehicleChanged' })
  let view = desk.requestAuditView('R2')
  assert.equal(view.confirmations.driverAt, null)
  assert.ok(view.audit.some(a => a.kind === 'takeoverIgnored'))

  // 换车登记后：原司机与接车司机都能看到自己还能执行的动作
  const t1 = desk.obligationsView('T1', 'A2', 512)
  assert.ok(t1.obligations.some(o => o.request === 'R2' && o.action.includes('换乘')))
  const t2 = desk.obligationsView('T2', 'B3', 512)
  assert.ok(t2.obligations.some(o => o.request === 'R2' && o.incoming && o.action.includes('接管')))

  // 有效的后车确认（occurred 晚于换车登记）
  const counted = cab(desk, 'T2', { seq: 11, occurred: 513, kind: 'takeoverConfirmed', visit: 'B3', request: 'R2' })
  assert.equal(counted.counted, true)

  // physicalTransfer 前乘客仍归原车
  view = desk.requestAuditView('R2')
  assert.equal(view.owner, 'T1')
  assert.equal(view.state, 'handoverPending')

  desk.registerHandover({ id: 'H2', request: 'R2', next: 'T2', platform: 'P3', at: 516, kind: 'physicalTransfer' })
  view = desk.requestAuditView('R2')
  assert.equal(view.owner, 'T2') // 换乘确认后才归新车
  assert.equal(view.visit, 'B3')
  assert.equal(view.alternativeConfirmed, false) // 接应人员尚未确认

  desk.registerHandover({ id: 'H3', request: 'R2', next: 'T2', platform: 'P3', at: 518, kind: 'helperAvailable' })
  view = desk.requestAuditView('R2')
  assert.equal(view.alternativeConfirmed, true) // 接应人员 + 司机双方确认

  cab(desk, 'T2', { seq: 12, occurred: 527, kind: 'actualStop', visit: 'B3', request: 'R2' })
  view = desk.requestAuditView('R2')
  assert.equal(view.state, 'fulfilled')
  assert.deepEqual(view.result, { kind: 'fulfilled', at: 527, visit: 'B3', trip: 'T2' })

  // 审计链：分配给哪次停靠 → 为何改派 → 谁接过协助 → 实际结果
  const kinds = view.audit.map(a => a.kind)
  for (const k of ['registered', 'closureBlocksTarget', 'vehicleChanged', 'takeoverConfirmed', 'physicalTransfer', 'helperAvailable', 'alternativeConfirmed', 'fulfilled']) {
    assert.ok(kinds.includes(k), `审计缺少 ${k}`)
  }
})

test('候车乘客遇车辆调整：收到新班次及等待原因', () => {
  const desk = baseDesk()
  const res = desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 496 })
  const id = res.request.id
  assert.equal(res.assigned.id, 'A2') // 原指派 T1/A2
  desk.registerHandover({ id: 'H1', request: id, next: 'T2', platform: 'P1', at: 505, kind: 'vehicleChanged' })
  const view = desk.requestView(id)
  assert.equal(view.vehicle.trip, 'T2')
  assert.equal(view.vehicle.visit, 'B2')
  assert.equal(view.reason, '车辆调整')
})

test('重复报文按（车辆,轮值,序号）去重，补报不改写已办结的停靠', () => {
  const desk = baseDesk()
  const first = cab(desk, 'T1', { seq: 65, occurred: 503, kind: 'bell', visit: 'A2' })
  assert.equal(first.ok, true)
  const dup = cab(desk, 'T1', { seq: 65, occurred: 503, kind: 'bell', visit: 'A2' })
  assert.equal(dup.ok, false)
  assert.equal(dup.error, 'duplicateMessage')
  assert.equal(desk.obligationsView('T1', 'A2', 504).obligations.filter(o => o.kind === 'alight').length, 1)

  // 越站先办结，晚到的 actualStop（发生时间更早也没用）不改写
  cab(desk, 'T1', { seq: 67, occurred: 509, kind: 'passed', visit: 'A2' })
  const late = cab(desk, 'T1', { seq: 68, occurred: 508, kind: 'actualStop', visit: 'A2' })
  assert.equal(late.ignored, 'alreadyResolved')
  assert.equal(desk.visitView('A2').resolution.kind, 'passed')
  assert.equal(desk.visitView('A2').conflicts.length, 1)
})

test('补报不能把已经错过的停靠写成按时接到人', () => {
  const desk = baseDesk()
  const res = desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 500 })
  cab(desk, 'T1', { seq: 1, occurred: 504, kind: 'approach', visit: 'A2' })
  cab(desk, 'T1', { seq: 2, occurred: 509, kind: 'passed', visit: 'A2' }) // 无关站，承诺未履行
  assert.equal(desk.requestView(res.request.id).state, 'missed')

  // 晚到的 actualStop（补报）不改写
  cab(desk, 'T1', { seq: 3, occurred: 508, kind: 'actualStop', visit: 'A2' })
  assert.equal(desk.requestView(res.request.id).state, 'missed')

  // 晚到的按铃（发生在越站前）：记为未履行的义务，交人工，不算接到人
  const lateBell = cab(desk, 'T1', { seq: 4, occurred: 505, kind: 'bell', visit: 'A2' })
  assert.equal(lateBell.late, true)
  const manual = desk.attention().manual
  assert.equal(manual.length, 1)
  const view = desk.requestAuditView(manual[0])
  assert.equal(view.state, 'manual')
  assert.ok(view.audit.some(a => a.kind === 'bell'))
})

test('先到的后车确认在换车登记后重新核定', () => {
  const desk = baseDesk()
  desk.importRequest({ id: 'R2', kind: 'assist', platform: 'P1', visit: 'A2', trip: 'T1', at: 486, helper: 'H-1' })
  // 后车确认先于换车登记到达（到达顺序乱）
  const early = cab(desk, 'T2', { seq: 11, occurred: 513, kind: 'takeoverConfirmed', visit: 'B3', request: 'R2' })
  assert.equal(early.deferred, true)
  desk.registerHandover({ id: 'H1', request: 'R2', next: 'T2', platform: 'P3', at: 511, kind: 'vehicleChanged' })
  const view = desk.requestAuditView('R2')
  assert.equal(view.confirmations.driverAt, 513) // occurred 晚于登记，补核后计入
  assert.equal(view.confirmations.driverBy, 'T2')
})

test('协助只能转到无障碍站台', () => {
  const desk = baseDesk()
  desk.importRequest({ id: 'R2', kind: 'assist', platform: 'P1', visit: 'A2', trip: 'T1', at: 486, helper: 'H-1' })
  const res = desk.registerHandover({ id: 'H1', request: 'R2', next: 'T2', platform: 'P2', at: 500, kind: 'vehicleChanged' })
  assert.equal(res.ok, false)
  assert.equal(res.error, 'platformNotAccessible') // P2 access=none
})

test('撤单与改派中的请求可以被乘客取消', () => {
  const desk = baseDesk()
  const res = desk.registerWait({ platform: 'P1', direction: 'clockwise', at: 500 })
  desk.registerClosure({ id: 'CL1', platform: 'P1', from: 507, to: 530, alternative: 'P3' })
  assert.equal(desk.requestView(res.request.id).state, 'diversionPending')
  const cancelled = desk.cancelWait({ id: res.request.id, at: 508 })
  assert.equal(cancelled.ok, true)
  assert.equal(desk.requestView(res.request.id).state, 'cancelled')
})
