/**
 * 用 samples/records.json 重放一次演练：
 * 全部事件按业务发生时间（车载报文按 occurred，与入库顺序 arrival 无关）送入调度台，
 * 打印每个请求的结局、每次停靠的结论与审计链。
 *
 *   node tools/replay-sample.js            重放并打印报告
 *   node tools/replay-sample.js --json     只输出 JSON 结果
 */
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { DispatchDesk } from '../src/desk.js'

export async function loadRecords(path = new URL('../samples/records.json', import.meta.url)) {
  return JSON.parse(await readFile(path, 'utf8'))
}

export function replay(records) {
  const desk = new DispatchDesk()
  for (const p of records.platforms) desk.addPlatform(p)
  for (const t of records.trips) desk.addTrip(t)
  for (const v of records.visits) desk.addVisit(v)

  // 汇总各来源事件；同一时刻按 请求→关站→换车→站台回报→车载报文 的次序处理
  const events = []
  for (const r of records.requests) events.push({ at: r.at, rank: 0, kind: 'request', body: r })
  for (const c of records.closures) events.push({ at: c.from, rank: 1, kind: 'closure', body: c })
  for (const h of records.handover) events.push({ at: h.at, rank: 2, kind: 'handover', body: h })
  for (const u of records.wayside_reports) events.push({ at: u.at, rank: 3, kind: 'wayside', body: u })
  for (const m of records.cab_messages) events.push({ at: m.occurred, rank: 4, kind: 'cab', body: m })
  events.sort((a, b) => a.at - b.at || a.rank - b.rank)

  const outcomes = []
  for (const e of events) {
    const b = e.body
    let what
    let res
    if (e.kind === 'request') {
      if (b.kind === 'cancelWait') {
        // 站牌撤单记录指向同站台同一次经过的候车请求
        const target = [...desk.requests.values()].find(q =>
          q.kind === 'wait' && q.platform === b.platform && q.visit === b.visit &&
          ['open', 'locked', 'diversionPending'].includes(q.state))
        what = `撤单（目标 ${target?.id ?? '无'}）`
        res = target ? desk.cancelWait({ id: target.id, at: b.at }) : { ok: false, error: 'noTarget' }
      } else {
        what = b.kind === 'assist' ? '登记协助' : '登记候车'
        res = desk.importRequest({ ...b })
      }
    } else if (e.kind === 'closure') {
      what = `关站 ${b.platform} ${b.from}-${b.to}`
      res = desk.registerClosure({ ...b })
    } else if (e.kind === 'handover') {
      what = `换车:${b.kind}`
      res = desk.registerHandover({ id: b.id, request: b.request, next: b.next, platform: b.platform, at: b.at, kind: b.kind })
    } else if (e.kind === 'wayside') {
      what = `站台回报:${b.kind}`
      res = desk.waysideReport({ ...b })
    } else {
      const trip = desk.trips.get(b.trip)
      what = `车载:${b.kind}`
      res = desk.cabMessage({ vehicle: trip.vehicle, duty: trip.duty, seq: b.seq, occurred: b.occurred, kind: b.kind, visit: b.visit, request: b.request })
    }
    outcomes.push({ id: b.id, at: e.at, what, ok: res.ok, error: res.error ?? null, res })
  }
  return { desk, outcomes }
}

const STATE_TEXT = {
  open: '候车中', locked: '已锁定', diversionPending: '待乘客接受邻站改派', cancelled: '已取消',
  registered: '协助已登记', needsArrangement: '待安排接应', handoverPending: '换乘中',
  transferred: '已归新车', active: '待下车',
  fulfilled: '已履行', missed: '未履行', manual: '交人工',
}

export function report(records, { desk, outcomes }) {
  const lines = []
  lines.push('=== 重放 samples/records.json ===')
  lines.push(`事件 ${outcomes.length} 条（车载报文按 occurred 处理，与入库顺序 arrival 无关）`)
  lines.push('')
  lines.push('--- 事件处理 ---')
  for (const o of outcomes) {
    lines.push(`${String(o.at).padStart(4)}  ${o.id.padEnd(4)} ${o.what.padEnd(12)} ${o.ok ? '受理' : '拒绝：' + o.error}`)
  }
  lines.push('')
  lines.push('--- 请求结局 ---')
  for (const r of records.requests) {
    if (r.kind === 'cancelWait') continue
    const view = desk.requestAuditView(r.id)
    lines.push(`${view.id} ${view.kind} → ${STATE_TEXT[view.state] ?? view.state}`)
    if (view.result) lines.push(`     结果：${JSON.stringify(view.result)}`)
    if (view.proposal) lines.push(`     改派方案：${JSON.stringify(view.proposal)}`)
    for (const a of view.audit) lines.push(`     ${String(a.at).padStart(4)} [${a.actor}] ${a.kind}：${a.detail}`)
  }
  lines.push('')
  lines.push('--- 停靠结论 ---')
  for (const v of records.visits) {
    const view = desk.visitView(v.id)
    const res = view.resolution ? `${view.resolution.kind}@${view.resolution.at}` : '未办结'
    lines.push(`${v.id} ${v.trip}@${v.platform} due ${v.due} → ${res}${view.blocked ? '（关站阻断）' : ''}${view.conflicts.length ? `，冲突补报 ${view.conflicts.length} 条` : ''}`)
  }
  lines.push('')
  const att = desk.attention()
  lines.push(`--- 调度关注 ---  人工：${att.manual.join(',') || '无'}；未履行：${att.missed.join(',') || '无'}；待安排：${att.awaitingDispatch.join(',') || '无'}`)
  if (desk.rejectedMessages.length) {
    lines.push(`--- 被拒报文 ---  ${desk.rejectedMessages.map(m => `${m.reason}(${m.key})`).join('；')}`)
  }
  return lines.join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const records = await loadRecords()
  const result = replay(records)
  if (process.argv.includes('--json')) {
    const { desk } = result
    const requests = {}
    for (const r of records.requests) {
      if (r.kind === 'cancelWait') continue
      requests[r.id] = desk.requestAuditView(r.id)
    }
    process.stdout.write(JSON.stringify({ requests, attention: desk.attention() }, null, 2) + '\n')
  } else {
    process.stdout.write(report(records, result) + '\n')
  }
}
