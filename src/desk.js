/**
 * 响应式停靠调度台。
 *
 * 规则要点（与需求一一对应）：
 * - 站牌候车按「站台 + 行驶方向」指派下一班符合条件的停靠；visits.position 区分同名站的多次经过，
 *   车上下客请求绑定具体一次经过（visit），同名站的第二次停靠不会被当成第一次。
 * - 乘客获告知接车班次后不被悄悄换车：本实现没有任何自动改派已告知班次的路径，
 *   只有调度登记的关站改派（乘客接受后生效）与换车登记才会变更指派。
 * - 车载报文以（车辆, 轮值代号, 设备序号）去重；状态迁移只认报文自带的发生时间 occurred，
 *   与入库/到达顺序无关；先到的后车确认、补发的途中记录都不会被错记。
 * - 司机确认进站（approach）后，普通候车不能取消已下发的停靠承诺；站台临时关闭是唯一例外。
 * - 越站条件：无停靠义务 + 站台确认无人等候 + 车载面板状态可确认，三者缺一不可；
 *   面板失联时「没收到请求」不等于「无人下车」。
 * - 停靠结果以司机回报的 actualStop / passed 为准，先到先定；补报不能把已经错过的停靠改写成按时接到人。
 * - 换车：physicalTransfer 确认前车上乘客仍归原车；候车乘客会收到新班次与等待原因。
 * - 协助任务转替代站必须接应人员与司机双方确认；关站期间未找妥接应的一律交人工，
 *   不得记成乘客取消或已经送达。
 */

// 仍在流转中的请求状态
const ACTIVE = new Set([
  'open', 'locked', 'diversionPending', // 普通候车
  'registered', 'needsArrangement', 'handoverPending', 'transferred', // 随车协助
  'active', // 车上下客
])

const TERMINAL = new Set(['fulfilled', 'missed', 'manual', 'cancelled'])

// 不可越站原因的中文说明（面向司机/调度视图）
const REASON_TEXT = {
  hasObligations: '有停靠义务',
  platformNotConfirmedEmpty: '站台未确认无人等候',
  deviceUnconfirmed: '车载面板状态未确认',
  platformClosed: '站台临时关闭',
}

// 司机视图中各项义务的可执行动作
const OBLIGATION_ACTION = {
  'wait:open': '停靠接客',
  'wait:locked': '停靠接客（承诺已锁定）',
  'wait:diversionPending': '等待乘客接受邻站改派',
  'assist:registered': '停靠协助下车',
  'assist:needsArrangement': '原站台关闭，等待调度安排接应',
  'assist:handoverPending': '等待换乘完成',
  'assist:transferred': '已接手，停靠协助下车',
  'alight:active': '停靠下客',
}

export class DispatchDesk {
  constructor() {
    this.platforms = new Map() // id -> {id, name, access}
    this.trips = new Map() // id -> {id, run, vehicle, duty, start}
    this.vehicleIndex = new Map() // `${vehicle}|${duty}` -> tripId
    this.visits = new Map() // id -> {id, trip, platform, direction, position, due, state, resolution, ...}
    this.requests = new Map() // id -> 请求（候车/协助/下客）
    this.closures = [] // 关站记录（以调度员确认的起止为准）
    this.messages = new Map() // 报文去重键 `${vehicle}|${duty}|${seq}` -> 已受理报文
    this.rejectedMessages = [] // 被拒/重复的报文（留痕）
    this.pendingMessages = [] // 前置条件未满足的报文（如协助尚未登记的接管确认）
    this.panel = new Map() // `${vehicle}|${duty}` -> [{at, connected}]
    this.waysideReports = [] // 站台回报（empty / passengerWait / assistancePresent）
    this.auditLog = new Map() // requestId -> [事件]
    this.counters = new Map()
  }

  // ---------- 基础资料 ----------

  addPlatform({ id, name, access }) {
    if (!id || this.platforms.has(id)) return this.#fail('duplicatePlatform')
    const platform = { id, name: name ?? id, access: access ?? 'none' }
    this.platforms.set(id, platform)
    return this.#ok({ platform })
  }

  addTrip({ id, run, vehicle, duty, start }) {
    if (!id || this.trips.has(id)) return this.#fail('duplicateTrip')
    const trip = { id, run, vehicle, duty, start }
    this.trips.set(id, trip)
    this.vehicleIndex.set(`${vehicle}|${duty}`, id)
    return this.#ok({ trip })
  }

  addVisit({ id, trip, platform, direction, position, due }) {
    if (!id || this.visits.has(id)) return this.#fail('duplicateVisit')
    if (!this.trips.has(trip)) return this.#fail('unknownTrip')
    if (!this.platforms.has(platform)) return this.#fail('unknownPlatform')
    const visit = {
      id, trip, platform, direction, position, due,
      state: 'scheduled', // scheduled -> approaching -> resolved
      approachAt: null,
      decision: null, // 进站窗口的越站判定快照
      resolution: null, // {kind: 'stopped'|'passed', at, by}
      conflicts: [], // 办结后到达的冲突报文（补报留痕）
    }
    this.visits.set(id, visit)
    return this.#ok({ visit: this.#visitBrief(visit) })
  }

  // ---------- 站牌接口 ----------

  // 候车请求：上报站台与行驶方向，指派下一班符合条件的车
  registerWait({ id = null, platform, direction, at }) {
    const p = this.platforms.get(platform)
    if (!p) return this.#fail('unknownPlatform')
    const [visit] = this.#eligibleVisits({ platform, direction, at })
    if (!visit) {
      const closure = this.#closureAt(platform, at)
      if (closure) {
        // 站台关闭：告知还能去哪里等、还有没有车来
        const upcoming = this.#eligibleVisits({ platform: closure.alternative, direction, at }).map(v => this.#visitBrief(v))
        return this.#fail('platformClosed', { alternative: closure.alternative, upcoming })
      }
      return this.#fail('noEligibleVisit')
    }
    const rid = id ?? this.#nextId('W')
    const r = this.#newRequest({ id: rid, kind: 'wait', platform, direction, visit: visit.id, owner: visit.trip, at })
    r.state = visit.state === 'approaching' ? 'locked' : 'open'
    this.#audit(r, at, 'wayside', 'registered', `候车请求，告知接车班次 ${visit.trip}/${visit.id}（${visit.due}）`, { visit: visit.id, trip: visit.trip, due: visit.due })
    return this.#ok({ request: this.requestView(rid), assigned: this.#visitBrief(visit) })
  }

  // 撤掉尚未锁定的普通候车请求；锁定后取消不能抹掉已下发的停靠承诺
  cancelWait({ id, at }) {
    const r = this.requests.get(id)
    if (!r || r.kind !== 'wait') return this.#fail('unknownWaitRequest')
    if (r.state === 'open' || r.state === 'diversionPending') {
      this.#finish(r, 'cancelled', at, {}, '乘客取消候车')
      return this.#ok({ request: this.requestView(id) })
    }
    if (r.state === 'locked') {
      this.#audit(r, at, 'wayside', 'cancelRejected', '司机已确认进站，停靠承诺仍然有效，取消被拒绝')
      return this.#fail('commitmentLocked', { visit: r.visit })
    }
    return this.#fail('notCancellable', { state: r.state })
  }

  // 乘客接受邻站接车（关站改派在乘客接受后才生效）
  acceptDiversion({ id, at }) {
    const r = this.requests.get(id)
    if (!r || r.kind !== 'wait') return this.#fail('unknownRequest')
    if (r.state !== 'diversionPending' || !r.proposal?.visit) return this.#fail('noProposal')
    const v = this.visits.get(r.proposal.visit)
    if (!v || v.resolution || this.#isBlocked(v)) return this.#fail('proposalStale')
    const from = { trip: r.owner, visit: r.visit, platform: r.platform }
    r.platform = r.proposal.platform
    r.visit = v.id
    r.owner = v.trip
    r.state = v.state === 'approaching' ? 'locked' : 'open'
    r.proposal = null
    this.#audit(r, at, 'wayside', 'diversionAccepted', `乘客接受邻站接车：${v.platform} ${v.trip}/${v.id}`, { from, to: { trip: v.trip, visit: v.id } })
    return this.#ok({ request: this.requestView(id) })
  }

  // 站台回报：empty / passengerWait / assistancePresent
  waysideReport({ id = null, platform, visit: visitId, at, kind }) {
    const v = this.visits.get(visitId)
    if (!v || v.platform !== platform) return this.#fail('visitPlatformMismatch')
    const report = { id: id ?? this.#nextId('U'), platform, visit: visitId, at, kind }
    this.waysideReports.push(report)
    if (kind === 'assistancePresent') {
      for (const r of this.requests.values()) {
        if (r.kind === 'assist' && r.visit === visitId && ACTIVE.has(r.state)) {
          this.#audit(r, at, 'wayside', 'assistancePresent', '站台确认接应人员到位')
        }
      }
    }
    return this.#ok({ report })
  }

  // 站牌视图：还能在哪里等、还有没有车来
  waysideView(platformId, { direction = null, at = 0 } = {}) {
    const p = this.platforms.get(platformId)
    if (!p) return this.#fail('unknownPlatform')
    const closure = this.#closureAt(platformId, at)
    const upcoming = this.#eligibleVisits({ platform: platformId, direction, at }).map(v => this.#visitBrief(v))
    const view = {
      platform: p.id, name: p.name, at,
      status: closure ? 'closed' : 'open',
      canWaitHere: !closure,
      vehicleComing: upcoming.length > 0,
      upcoming,
    }
    if (closure) {
      view.closure = { from: closure.from, to: closure.to }
      const alt = this.platforms.get(closure.alternative)
      const altUpcoming = this.#eligibleVisits({ platform: closure.alternative, direction, at }).map(v => this.#visitBrief(v))
      view.alternative = { platform: alt.id, name: alt.name, access: alt.access, vehicleComing: altUpcoming.length > 0, upcoming: altUpcoming }
    }
    return this.#ok(view)
  }

  // ---------- 车载接口 ----------

  // 车载报文：bell / approach / actualStop / passed / takeoverConfirmed
  // 同一报文以（车辆, 轮值代号, 设备序号）标识，重复补发只受理一次
  cabMessage({ vehicle, duty, seq, occurred, kind, visit = null, request = null }) {
    const tripId = this.vehicleIndex.get(`${vehicle}|${duty}`)
    if (!tripId) return this.#fail('unknownVehicle', { vehicle, duty })
    const key = `${vehicle}|${duty}|${seq}`
    if (this.messages.has(key)) {
      const first = this.messages.get(key)
      this.rejectedMessages.push({ key, kind, occurred, reason: 'duplicate', first: first.id })
      return this.#fail('duplicateMessage', { first: first.id })
    }
    const msg = { id: this.#nextId('M'), key, trip: tripId, visit, seq, occurred, kind, request }
    this.messages.set(key, msg)
    return this.#applyMessage(msg)
  }

  // 车载面板状态上报：进站窗口要求设备状态可确认
  panelStatus({ vehicle, duty, at, connected }) {
    const key = `${vehicle}|${duty}`
    if (!this.panel.has(key)) this.panel.set(key, [])
    this.panel.get(key).push({ at, connected: !!connected })
    return this.#ok({})
  }

  // 司机到站前查询：本次经过要履行的停靠义务与可执行动作
  obligationsView(tripId, visitId, at = null) {
    const visit = this.visits.get(visitId)
    if (!visit || visit.trip !== tripId) return this.#fail('visitTripMismatch')
    const when = at ?? visit.due
    const list = []
    for (const r of this.requests.values()) {
      if (r.visit === visitId && r.owner === tripId && ACTIVE.has(r.state)) {
        list.push(this.#obligationItem(r, false))
      } else if (r.pendingHandover && r.pendingHandover.next === tripId && r.pendingHandover.proposedVisit === visitId) {
        // 接车司机也能看到自己还能执行的动作
        list.push(this.#obligationItem(r, true))
      }
    }
    const decision = this.#passDecision(visit, when)
    return this.#ok({
      visit: this.#visitBrief(visit),
      state: visit.state,
      blocked: this.#isBlocked(visit),
      resolution: visit.resolution,
      obligations: list,
      mayPass: decision.mayPass,
      reasons: decision.reasons.map(code => REASON_TEXT[code] ?? code),
      deviceConfirmed: this.#deviceConfirmed(tripId, when),
      emptyConfirmed: this.#emptyConfirmed(visit, when),
      actions: this.#actionsFor(visit, when),
    })
  }

  // ---------- 调度员接口 ----------

  // 登记请求（候车指派结果、随车协助任务、演练资料导入）
  importRequest({ id, kind, platform, visit: visitId, trip = null, at, helper = null }) {
    if (this.requests.has(id)) return this.#fail('duplicateRequest')
    const v = this.visits.get(visitId)
    if (!v) return this.#fail('unknownVisit')
    if (kind === 'assist') {
      const pf = this.platforms.get(platform)
      if (pf?.access === 'none') return this.#fail('platformNotAccessible')
    }
    const r = this.#newRequest({ id, kind, platform, direction: v.direction, visit: visitId, owner: trip ?? v.trip, at, helper })
    r.state = kind === 'wait'
      ? (v.state === 'approaching' ? 'locked' : 'open')
      : kind === 'assist' ? 'registered' : 'active'
    this.#audit(r, at, 'dispatch', 'registered',
      kind === 'assist' ? `协助任务登记：${r.owner}/${visitId}，接应 ${helper}` : `候车登记：${r.owner}/${visitId}`,
      { visit: visitId, trip: r.owner, due: v.due })
    const closure = this.#closureBlocking(v)
    if (closure) {
      if (kind === 'wait') this.#proposeDiversionFor(r, closure, '站台临时关闭', at)
      else if (kind === 'assist') {
        r.state = 'needsArrangement'
        this.#evaluateAssist(r, at)
      }
    }
    this.#replayPendingFor(r)
    return this.#ok({ request: this.requestAuditView(id) })
  }

  // 登记站台临时关闭：受影响候车改提邻站接车（待乘客接受），协助任务转入接应安排
  registerClosure({ id = null, platform, from, to, alternative }) {
    if (!this.platforms.has(platform) || !this.platforms.has(alternative)) return this.#fail('unknownPlatform')
    const closure = { id: id ?? this.#nextId('CL'), platform, from, to, alternative }
    this.closures.push(closure)
    const affected = []
    for (const r of this.requests.values()) {
      if (!ACTIVE.has(r.state)) continue
      const v = this.visits.get(r.visit)
      if (!v || v.platform !== platform || v.due < from || v.due > to) continue
      if (r.kind === 'wait' && (r.state === 'open' || r.state === 'locked')) {
        this.#proposeDiversionFor(r, closure, '站台临时关闭', from)
        affected.push(r.id)
      } else if (r.kind === 'assist') {
        r.state = 'needsArrangement'
        this.#audit(r, from, 'dispatch', 'closureBlocksTarget', `站台关闭 ${from}-${to}，原停靠无法履行`)
        this.#evaluateAssist(r, from)
        affected.push(r.id)
      }
    }
    return this.#ok({ closure, affected })
  }

  // 换车登记：vehicleChanged / physicalTransfer / helperAvailable
  registerHandover({ id = null, request: rid, next, platform, at, kind }) {
    const r = this.requests.get(rid)
    if (!r) return this.#fail('unknownRequest')
    if (!this.trips.has(next)) return this.#fail('unknownTrip')
    const pf = this.platforms.get(platform)
    if (!pf) return this.#fail('unknownPlatform')
    const hid = id ?? this.#nextId('H')

    if (kind === 'vehicleChanged') {
      if (r.kind === 'wait') {
        // 候车乘客：改派新班次并告知等待原因
        if (!['open', 'locked', 'diversionPending'].includes(r.state)) return this.#fail('notReassignable')
        const [proposed] = this.#eligibleVisits({ platform: r.platform, direction: r.direction, at, trip: next })
        if (!proposed) {
          this.#toManual(r, at, '车辆调整后无后续班次')
          return this.#fail('noEligibleVisit')
        }
        const from = { trip: r.owner, visit: r.visit }
        r.visit = proposed.id
        r.owner = next
        r.state = proposed.state === 'approaching' ? 'locked' : 'open'
        r.proposal = null
        r.notice = { at, reason: '车辆调整' }
        this.#audit(r, at, 'dispatch', 'reassigned', `车辆调整：${from.trip}/${from.visit} → ${next}/${proposed.id}，已告知乘客`, { from, to: { trip: next, visit: proposed.id }, reason: '车辆调整' })
        return this.#ok({ request: this.requestAuditView(rid) })
      }
      if (r.kind !== 'assist') return this.#fail('notApplicable')
      if (pf.access === 'none') return this.#fail('platformNotAccessible')
      const [proposed] = this.#eligibleVisits({ platform, trip: next, at })
      r.pendingHandover = { id: hid, first: r.owner, next, platform, at, proposedVisit: proposed?.id ?? null }
      r.state = 'handoverPending'
      this.#audit(r, at, 'dispatch', 'vehicleChanged', `换车登记：${r.pendingHandover.first} → ${next}（${platform}），换乘确认前乘客仍归 ${r.pendingHandover.first}`, { next, proposedVisit: r.pendingHandover.proposedVisit })
      this.#replayPendingFor(r)
      this.#evaluateAssist(r, at)
      return this.#ok({ handover: r.pendingHandover })
    }

    if (kind === 'physicalTransfer') {
      if (r.kind !== 'assist' || !r.pendingHandover) return this.#fail('noPendingHandover')
      const ph = r.pendingHandover
      const pv = ph.proposedVisit ? this.visits.get(ph.proposedVisit) : null
      if (pv?.resolution) return this.#fail('handoverWindowClosed')
      r.owner = ph.next
      if (pv) {
        r.visit = pv.id
        r.platform = ph.platform
      }
      r.handover = { ...ph, transferredAt: at }
      r.pendingHandover = null
      r.state = 'transferred'
      this.#audit(r, at, 'dispatch', 'physicalTransfer', `换乘完成，乘客归 ${ph.next}`, { from: ph.first, to: ph.next })
      this.#evaluateAssist(r, at)
      return this.#ok({ handover: r.handover })
    }

    if (kind === 'helperAvailable') {
      if (r.kind !== 'assist') return this.#fail('notApplicable')
      r.confirmations.helperAt = at
      this.#audit(r, at, 'dispatch', 'helperAvailable', `接应人员确认可用（${platform}）`)
      this.#evaluateAssist(r, at)
      return this.#ok({ confirmations: r.confirmations })
    }

    return this.#fail('unknownHandoverKind')
  }

  // 凭请求号追溯：当时分配给哪次停靠、后来为何改派、谁接过协助、实际结果
  requestAuditView(id) {
    const r = this.requests.get(id)
    if (!r) return null
    return {
      id: r.id, kind: r.kind, state: r.state,
      platform: r.platform, direction: r.direction,
      owner: r.owner, visit: r.visit, helper: r.helper,
      bellAt: r.bellAt,
      proposal: r.proposal, notice: r.notice,
      pendingHandover: r.pendingHandover, handover: r.handover,
      confirmations: r.confirmations, alternativeConfirmed: r.alternativeConfirmed,
      result: r.result,
      audit: this.auditLog.get(id) ?? [],
    }
  }

  visitView(id) {
    const v = this.visits.get(id)
    if (!v) return null
    return {
      ...this.#visitBrief(v),
      state: v.state,
      blocked: this.#isBlocked(v),
      approachAt: v.approachAt,
      decision: v.decision ? { ...v.decision, reasons: v.decision.reasons.map(code => REASON_TEXT[code] ?? code) } : null,
      resolution: v.resolution,
      obligations: this.#requestsOnVisit(id).map(r => r.id),
      conflicts: v.conflicts,
    }
  }

  // 需要调度员关注的事项：人工处理队列 + 越站未履行 + 暂无替代班次
  attention() {
    const manual = []
    const missed = []
    const awaitingDispatch = []
    for (const r of this.requests.values()) {
      if (r.state === 'manual') manual.push(r.id)
      else if (r.state === 'missed') missed.push(r.id)
      else if (r.state === 'diversionPending' && !r.proposal?.visit) awaitingDispatch.push(r.id)
    }
    return { manual, missed, awaitingDispatch }
  }

  // 乘客视角：还能在哪里等、还有没有车来、等待原因
  requestView(id) {
    const r = this.requests.get(id)
    if (!r) return null
    const view = { id: r.id, kind: r.kind, state: r.state }
    if (r.state === 'diversionPending' && r.proposal) {
      view.waitAt = this.#platformBrief(r.proposal.platform)
      view.vehicle = r.proposal.visit ? { trip: r.proposal.trip, visit: r.proposal.visit, due: r.proposal.due } : null
      view.reason = r.proposal.reason
      view.needsAccept = true
    } else if (TERMINAL.has(r.state)) {
      view.result = r.result
    } else {
      const target = this.visits.get(r.visit)
      view.waitAt = this.#platformBrief(r.platform)
      view.vehicle = target ? { trip: r.owner, visit: target.id, due: target.due } : null
      view.reason = r.notice?.reason ?? null
    }
    return view
  }

  // ---------- 报文处理 ----------

  #applyMessage(msg) {
    switch (msg.kind) {
      case 'bell': return this.#applyBell(msg)
      case 'approach': return this.#applyApproach(msg)
      case 'actualStop': return this.#ok(this.#resolveVisit(msg, 'stopped'))
      case 'passed': return this.#ok(this.#resolveVisit(msg, 'passed'))
      case 'takeoverConfirmed': return this.#applyTakeover(msg)
      default: return this.#fail('unknownMessageKind', { kind: msg.kind })
    }
  }

  // 下客按铃：绑定本车某一次经过，同名站的第二次停靠不会被当成第一次
  #applyBell(msg) {
    const visit = this.visits.get(msg.visit)
    if (!visit || visit.trip !== msg.trip) return this.#fail('visitTripMismatch')
    let r = msg.request ? this.requests.get(msg.request) : null
    if (msg.request && !r) {
      // 请求尚未登记（报文先到）：暂存，登记时再挂上
      this.pendingMessages.push(msg)
      return this.#ok({ applied: true, deferred: true })
    }
    if (visit.resolution) {
      // 停靠已办结：补报不改写结果
      if (msg.occurred >= visit.resolution.at) return this.#ok({ applied: true, ignored: 'afterResolution' })
      if (!r) r = this.#createAlight(msg, visit)
      if (r.bellAt == null) {
        r.bellAt = msg.occurred
        this.#audit(r, msg.occurred, 'cab', 'bell', `下客按铃（补报，${visit.id}）`)
      }
      if (ACTIVE.has(r.state)) {
        if (visit.resolution.kind === 'stopped') {
          this.#finish(r, 'fulfilled', visit.resolution.at, { visit: visit.id, trip: msg.trip }, '补报按铃，车辆已实际停靠')
        } else {
          // 按铃发生在越站之前：当时存在但未履行的义务，交人工，不得写成按时接到人
          this.#toManual(r, msg.occurred, '按铃补报到达时车辆已越站')
        }
      }
      return this.#ok({ applied: true, late: true })
    }
    if (!r) r = this.#createAlight(msg, visit)
    if (r.bellAt == null) {
      r.bellAt = msg.occurred
      this.#audit(r, msg.occurred, 'cab', 'bell', `下客按铃（${visit.id}）`)
    }
    return this.#ok({ applied: true })
  }

  // 司机确认进入进站决策窗口：锁定候车承诺，留存越站判定快照
  #applyApproach(msg) {
    const visit = this.visits.get(msg.visit)
    if (!visit || visit.trip !== msg.trip) return this.#fail('visitTripMismatch')
    if (visit.resolution) return this.#ok({ applied: true, ignored: 'visitResolved' })
    if (visit.state === 'approaching') return this.#ok({ applied: true, ignored: 'alreadyApproaching' })
    visit.state = 'approaching'
    visit.approachAt = msg.occurred
    for (const r of this.#requestsOnVisit(visit.id)) {
      if (r.kind === 'wait' && r.state === 'open') {
        r.state = 'locked'
        this.#audit(r, msg.occurred, 'system', 'locked', '司机确认进站，停靠承诺锁定')
      }
    }
    const decision = this.#passDecision(visit, msg.occurred)
    visit.decision = { at: msg.occurred, ...decision }
    return this.#ok({ applied: true, decision: { mayPass: decision.mayPass, reasons: decision.reasons.map(c => REASON_TEXT[c] ?? c), obligations: decision.obligations } })
  }

  // 司机回报实际停靠或越站后，结果才算成立；先到先定，补报不改写
  #resolveVisit(msg, kind) {
    const visit = this.visits.get(msg.visit)
    if (!visit || visit.trip !== msg.trip) return this.#fail('visitTripMismatch')
    if (visit.resolution) {
      visit.conflicts.push({ kind, at: msg.occurred, message: msg.id })
      return { applied: true, ignored: 'alreadyResolved', resolution: visit.resolution }
    }
    visit.resolution = { kind, at: msg.occurred, by: msg.trip }
    visit.state = 'resolved'
    if (kind === 'stopped') this.#fulfillOnStop(visit, msg)
    else this.#failOnPass(visit, msg)
    this.#sweepAssists(msg.occurred)
    return { applied: true, resolution: visit.resolution }
  }

  // 后车司机确认接管：接手前的报文不计入新车
  #applyTakeover(msg) {
    const r = msg.request ? this.requests.get(msg.request) : null
    if (!r) {
      this.pendingMessages.push(msg)
      return this.#ok({ applied: true, deferred: true })
    }
    const ph = r.pendingHandover
    const countable = (ph && ph.next === msg.trip && msg.occurred >= ph.at) || r.owner === msg.trip
    if (!countable) {
      // 可能先于换车登记到达：暂存，登记时再核
      this.pendingMessages.push(msg)
      return this.#ok({ applied: true, deferred: true })
    }
    r.confirmations.driverAt = msg.occurred
    r.confirmations.driverBy = msg.trip
    this.#audit(r, msg.occurred, 'cab', 'takeoverConfirmed', `${msg.trip} 司机确认接管`)
    this.#evaluateAssist(r, msg.occurred)
    return this.#ok({ applied: true, counted: true })
  }

  // ---------- 内部：请求与状态 ----------

  #newRequest({ id, kind, platform, direction, visit, owner, at, helper = null }) {
    const r = {
      id, kind, state: 'open', platform, direction,
      visit, owner, helper,
      registeredAt: at,
      proposal: null, notice: null,
      pendingHandover: null, handover: null,
      confirmations: { driverAt: null, driverBy: null, helperAt: null },
      alternativeConfirmed: false,
      bellAt: null,
      result: null,
    }
    this.requests.set(id, r)
    return r
  }

  #createAlight(msg, visit) {
    const r = this.#newRequest({
      id: this.#nextId('Q'), kind: 'alight',
      platform: visit.platform, direction: visit.direction,
      visit: visit.id, owner: msg.trip, at: msg.occurred,
    })
    r.state = 'active'
    this.#audit(r, msg.occurred, 'cab', 'registered', `车上下客请求（${visit.id}）`)
    return r
  }

  #finish(r, state, at, data, detail) {
    r.state = state
    r.result = { kind: state, at, ...data }
    this.#audit(r, at, 'system', state, detail, data)
    this.#flushPending(r)
  }

  // 交人工处理：不能当成乘客取消或已经送达
  #toManual(r, at, reason) {
    r.state = 'manual'
    r.result = { kind: 'manual', reason, at }
    this.#audit(r, at, 'system', 'escalatedToManual', `${reason}，交人工处理`)
    this.#flushPending(r)
  }

  // 关站时为候车请求提出邻站接车方案（乘客接受后才生效）
  #proposeDiversionFor(r, closure, reason, at) {
    const cur = this.visits.get(r.visit)
    const from = Math.max(at, cur?.due ?? 0)
    const [next] = this.#eligibleVisits({ platform: closure.alternative, direction: r.direction, at: from })
    r.proposal = {
      platform: closure.alternative,
      visit: next?.id ?? null,
      trip: next?.trip ?? null,
      due: next?.due ?? null,
      reason,
    }
    r.state = 'diversionPending'
    r.notice = { at, reason }
    this.#audit(r, at, 'system', 'diversionProposed', next
      ? `${reason}：请改到 ${closure.alternative} 乘 ${next.trip}/${next.id}（${next.due}）`
      : `${reason}：替代站暂无可用班次`, { proposal: r.proposal })
  }

  // 协助任务评估：双方确认到位则替代站安排成立；安排路径全部落空则交人工
  #evaluateAssist(r, at) {
    if (r.kind !== 'assist' || !ACTIVE.has(r.state)) return
    const hasPlan = r.pendingHandover || r.handover || this.#closureBlocking(this.visits.get(r.visit))
    const both = r.confirmations.driverAt != null && r.confirmations.helperAt != null
    if (hasPlan && both && !r.alternativeConfirmed) {
      r.alternativeConfirmed = true
      this.#audit(r, at, 'system', 'alternativeConfirmed', '接应人员与司机均确认可用，替代站安排成立')
    }
    if (r.state === 'needsArrangement' && r.pendingHandover) {
      r.state = 'handoverPending'
      this.#audit(r, at, 'system', 'arrangementFound', '调度已登记换车安排')
    }
    if (r.pendingHandover?.proposedVisit) {
      const pv = this.visits.get(r.pendingHandover.proposedVisit)
      if (pv?.resolution) {
        this.#toManual(r, at, '换乘未完成且替代班次已办结')
        return
      }
    }
    if (r.state !== 'needsArrangement' || r.pendingHandover) return
    const closure = this.#closureBlocking(this.visits.get(r.visit))
    if (!closure) return
    const alt = this.platforms.get(closure.alternative)
    const ownPath = alt && alt.access !== 'none' && this.#eligibleVisits({ platform: closure.alternative, trip: r.owner }).length > 0
    if (!ownPath) this.#toManual(r, at, '关闭期间未找妥接应')
  }

  #sweepAssists(at) {
    for (const r of this.requests.values()) {
      if (r.kind === 'assist' && ACTIVE.has(r.state)) this.#evaluateAssist(r, at)
    }
  }

  // 实际停靠：本次经过上的有效义务记为履行
  #fulfillOnStop(visit, msg) {
    for (const r of this.#requestsOnVisit(visit.id)) {
      if (r.owner !== msg.trip) continue
      if (r.kind === 'wait' && (r.state === 'open' || r.state === 'locked')) {
        this.#finish(r, 'fulfilled', msg.occurred, { visit: visit.id, trip: msg.trip }, '车辆停靠，乘客上车')
      } else if (r.kind === 'alight' && r.state === 'active') {
        this.#finish(r, 'fulfilled', msg.occurred, { visit: visit.id, trip: msg.trip }, '车辆停靠，乘客下车')
      } else if (r.kind === 'assist') {
        this.#finish(r, 'fulfilled', msg.occurred, { visit: visit.id, trip: msg.trip }, '车辆停靠，协助完成')
      }
    }
    if (msg.request) {
      const r = this.requests.get(msg.request)
      if (r && ACTIVE.has(r.state) && (r.visit !== visit.id || r.owner !== msg.trip)) {
        this.#audit(r, msg.occurred, 'cab', 'stopReportedElsewhere', `司机在 ${visit.id} 回报停靠，与该请求当前目标 ${r.visit} 不符，不计为送达`)
      }
    }
  }

  // 越站：普通候车记为未履行；车上人员（下客/协助）仍在车上，交人工或转入接应安排
  #failOnPass(visit, msg) {
    const blocked = this.#isBlocked(visit)
    for (const r of this.#requestsOnVisit(visit.id)) {
      if (r.owner !== msg.trip) continue
      if (r.kind === 'wait') {
        if (r.state === 'diversionPending') continue
        if (blocked) this.#proposeDiversionFor(r, this.#closureBlocking(visit), '站台临时关闭', msg.occurred)
        else this.#finish(r, 'missed', msg.occurred, { visit: visit.id }, '车辆越站，候车承诺未履行')
      } else if (r.kind === 'alight') {
        this.#toManual(r, msg.occurred, blocked ? '站台关闭，乘客未能下车' : '车辆越站，乘客未能下车')
      } else if (r.kind === 'assist') {
        if (blocked) {
          if (r.state !== 'needsArrangement' && r.state !== 'handoverPending') {
            r.state = 'needsArrangement'
            this.#audit(r, msg.occurred, 'system', 'closureBlocksTarget', '车辆越过关闭站台，协助任务转入接应安排')
          }
        } else {
          this.#toManual(r, msg.occurred, '车辆越站未履行协助')
        }
      }
    }
  }

  // 暂存报文在请求登记后重新核定
  #replayPendingFor(r) {
    if (this.pendingMessages.length === 0) return
    const rest = []
    for (const msg of this.pendingMessages) {
      if (msg.request !== r.id) {
        rest.push(msg)
        continue
      }
      if (msg.kind === 'takeoverConfirmed') {
        const ph = r.pendingHandover
        const countable = (ph && ph.next === msg.trip && msg.occurred >= ph.at) || r.owner === msg.trip
        if (countable) {
          r.confirmations.driverAt = msg.occurred
          r.confirmations.driverBy = msg.trip
          this.#audit(r, msg.occurred, 'cab', 'takeoverConfirmed', `${msg.trip} 司机确认接管`)
          this.#evaluateAssist(r, msg.occurred)
        } else {
          this.#audit(r, msg.occurred, 'cab', 'takeoverIgnored', `接手前的报文不计入新车（${msg.trip}）`)
        }
      } else {
        this.#applyMessage(msg)
      }
    }
    this.pendingMessages = rest
  }

  // 请求办结后，仍挂着的暂存报文按无效处理（留痕）
  #flushPending(r) {
    if (this.pendingMessages.length === 0) return
    const rest = []
    for (const msg of this.pendingMessages) {
      if (msg.request === r.id) {
        this.#audit(r, msg.occurred, 'cab', 'messageIgnoredAfterClose', `请求已办结，报文 ${msg.kind} 不再受理`)
      } else {
        rest.push(msg)
      }
    }
    this.pendingMessages = rest
  }

  // ---------- 内部：查询与判定 ----------

  // 下一班符合条件的车：同站台同方向、尚未办结、未被关站阻断，按预计到站排序
  #eligibleVisits({ platform, direction = null, at = 0, trip = null }) {
    const out = []
    for (const v of this.visits.values()) {
      if (v.platform !== platform) continue
      if (direction && v.direction !== direction) continue
      if (trip && v.trip !== trip) continue
      if (v.due < at) continue
      if (v.resolution) continue
      if (this.#isBlocked(v)) continue
      out.push(v)
    }
    out.sort((a, b) => a.due - b.due || a.position - b.position)
    return out
  }

  #requestsOnVisit(visitId) {
    return [...this.requests.values()].filter(r => r.visit === visitId && ACTIVE.has(r.state))
  }

  #closureAt(platform, at) {
    return this.closures.find(c => c.platform === platform && c.from <= at && at <= c.to) ?? null
  }

  #isBlocked(visit) {
    return this.#closureAt(visit.platform, visit.due) != null
  }

  #closureBlocking(visit) {
    if (!visit) return null
    return this.#closureAt(visit.platform, visit.due)
  }

  // 站台确认无人等候：有 empty 回报且其后没有 passengerWait
  #emptyConfirmed(visit, at) {
    let emptyAt = -1
    let waitAt = -1
    for (const r of this.waysideReports) {
      if (r.visit !== visit.id || r.at > at) continue
      if (r.kind === 'empty') emptyAt = Math.max(emptyAt, r.at)
      if (r.kind === 'passengerWait') waitAt = Math.max(waitAt, r.at)
    }
    return emptyAt >= 0 && emptyAt > waitAt
  }

  // 车载面板状态可确认：面板失联时不能把没收到请求当作无人下车
  #deviceConfirmed(tripId, at) {
    const t = this.trips.get(tripId)
    const list = this.panel.get(`${t.vehicle}|${t.duty}`) ?? []
    let latest = null
    for (const e of list) {
      if (e.at <= at && (!latest || e.at > latest.at)) latest = e
    }
    return latest?.connected === true
  }

  // 越站判定：无停靠义务 + 站台确认无人等候 + 车载面板状态可确认
  #passDecision(visit, at) {
    const obligations = this.#requestsOnVisit(visit.id)
    const reasons = []
    if (obligations.length > 0) reasons.push('hasObligations')
    if (!this.#emptyConfirmed(visit, at)) reasons.push('platformNotConfirmedEmpty')
    if (!this.#deviceConfirmed(visit.trip, at)) reasons.push('deviceUnconfirmed')
    if (this.#isBlocked(visit)) reasons.push('platformClosed')
    return { mayPass: reasons.length === 0, reasons, obligations: obligations.map(r => r.id) }
  }

  #actionsFor(visit, at) {
    if (visit.resolution) return ['已办结']
    if (this.#isBlocked(visit)) return ['越站（站台关闭）', '按改派方案交接']
    const d = this.#passDecision(visit, at)
    return d.mayPass ? ['可越站', '停靠'] : ['停靠', `不得越站：${d.reasons.map(c => REASON_TEXT[c] ?? c).join('、')}`]
  }

  #obligationItem(r, incoming) {
    return {
      request: r.id,
      kind: r.kind,
      state: r.state,
      incoming,
      helper: r.helper,
      bell: r.bellAt != null,
      action: incoming ? '确认接管后停靠接人' : (OBLIGATION_ACTION[`${r.kind}:${r.state}`] ?? '停靠'),
    }
  }

  #visitBrief(v) {
    return { id: v.id, trip: v.trip, platform: v.platform, direction: v.direction, position: v.position, due: v.due }
  }

  #platformBrief(id) {
    const p = this.platforms.get(id)
    return p ? { platform: p.id, name: p.name, access: p.access } : { platform: id }
  }

  #audit(r, at, actor, kind, detail, data = null) {
    const entry = { at, actor, kind, detail }
    if (data) entry.data = data
    if (!this.auditLog.has(r.id)) this.auditLog.set(r.id, [])
    this.auditLog.get(r.id).push(entry)
  }

  #nextId(prefix) {
    const n = (this.counters.get(prefix) ?? 0) + 1
    this.counters.set(prefix, n)
    return `${prefix}${n}`
  }

  #ok(data) {
    return { ok: true, ...data }
  }

  #fail(error, data = {}) {
    return { ok: false, error, ...data }
  }
}
