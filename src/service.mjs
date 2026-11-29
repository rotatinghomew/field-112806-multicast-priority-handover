// 授权组播演练服务的核心状态机。
//
// 覆盖现场要求：
// - 值守组授权：成员记录携带允许的消息类别和权限区间 [since, until)。
// - 源的登记和切换确认：切换按具体源和消息类别生效，确认前核对发布权。
// - 站点订阅：一个订阅同时覆盖同一组上的水位和设备诊断两类数据。
// - 上游已认证报文标记：verified 不为真的报文直接拒绝。
// - 同一告警按业务标识（message）延续交付，与源级序号 seq 无关。
// - 现场批准的更正只通知仍有资格的旧版本接收点。
// - 退出即停发新消息并取消仍停在中继的待发出记录，不影响其他站点。
// - 重新加入只获得本次订阅生效后首次进入分发的记录，旧告警不重放。
//
// 状态全部在内存中，可用 toJSON/fromJSON 持久化，供值班员反复操作。

const OPEN_STATUSES = new Set(['queued', 'link-down']);

const msgKey = (group, type, message) => JSON.stringify([group, type, message]);
const switchKey = (group, type) => JSON.stringify([group, type]);
const corrKey = (group, type, message, version) => JSON.stringify([group, type, message, version]);

export class DrillService {
  constructor() {
    this.now = null;             // 已处理事件的最大演练时刻
    this.seen = new Set();       // 已应用记录 id，保证操作可反复执行
    this.reviewers = new Map();  // group -> 批准更正的现场审核方
    this.members = new Map();    // id -> 成员/订阅记录
    this.publishers = new Map(); // id -> 已登记源
    this.switchState = new Map();// switchKey(group,type) -> Map(source -> {kind, at, id})
    this.messages = new Map();   // msgKey -> 告警记录（按版本）
    this.outbox = new Map();     // entryId -> 中继待发出/已确认记录
    this.corrections = new Map();// corrKey -> 已批准更正
    this.outcomes = [];          // 接收点回报的处置结果（含被忽略的）
    this.entrySeq = 0;
  }

  // ---- 内部工具 ----

  _advance(at) {
    const t = this.now === null ? at : Math.max(this.now, at);
    this.now = t;
    // 权限区间含开始不含截止：until <= t 的成员视为已退出，
    // 取消其仍停在中继等待发出的记录，其他站点不受影响。
    for (const m of this.members.values()) {
      if (!m.expired && m.until !== null && m.until <= t) {
        m.expired = true;
        for (const e of this.outbox.values()) {
          if (e.membershipId === m.id && OPEN_STATUSES.has(e.status)) {
            e.status = 'cancelled';
            e.closedAt = t;
            e.reason = 'membership-ended';
          }
        }
      }
    }
  }

  _record(group, type, message) {
    const key = msgKey(group, type, message);
    let record = this.messages.get(key);
    if (!record) {
      record = {
        key, group, type, message,
        versions: new Map(),
        latestDistributed: null,
        firstDistributedAt: null,
        duplicates: [],
      };
      this.messages.set(key, record);
    }
    return record;
  }

  _legitimate(source, group, type) {
    const sw = this.switchState.get(switchKey(group, type))?.get(source);
    // 备用源已宣布（pending）但尚未确认时，旧源报文仍然合法；
    // 确认后新旧源并存，直到旧源被撤回，两端短时重复播送去重交付。
    return sw?.kind === 'live' || sw?.kind === 'pending';
  }

  _memberships(station, group) {
    return [...this.members.values()].filter(m => m.station === station && m.group === group);
  }

  _covering(station, group, t) {
    return this._memberships(station, group)
      .find(m => m.since <= t && (m.until === null || m.until > t)) ?? null;
  }

  // ---- 值守组授权与站点订阅 ----

  setReviewer({ group, reviewer }) {
    this.reviewers.set(group, reviewer);
    return { ok: true, group };
  }

  addMember(rec) {
    if (this.seen.has(rec.id)) return { id: rec.id, duplicate: true };
    this.seen.add(rec.id);
    this._advance(rec.since);
    this.members.set(rec.id, {
      id: rec.id,
      station: rec.station,
      group: rec.group,
      kinds: [...rec.kinds],
      since: rec.since,
      until: rec.until ?? null,
      expired: false,
    });
    return { id: rec.id, ok: true };
  }

  leave({ station, group, at }) {
    this._advance(at);
    const closed = [];
    for (const m of this.members.values()) {
      if (m.station === station && m.group === group && !m.expired &&
          m.since <= at && (m.until === null || m.until > at)) {
        m.until = at;
        closed.push(m.id);
      }
    }
    this._advance(at); // 立即触发退出清理
    return { ok: true, closed };
  }

  // ---- 源的登记和切换确认 ----

  addPublisher(rec) {
    if (this.seen.has(rec.id)) return { id: rec.id, duplicate: true };
    this.seen.add(rec.id);
    this.publishers.set(rec.id, {
      id: rec.id,
      group: rec.group,
      kinds: [...rec.kinds],
      station: rec.station,
    });
    return { id: rec.id, ok: true };
  }

  applySwitch(rec) {
    // rec: {id, at, kind: live|pending|withdrawn, source, group, types[]}
    if (this.seen.has(rec.id)) return { id: rec.id, duplicate: true };
    this.seen.add(rec.id);
    this._advance(rec.at);
    const pub = this.publishers.get(rec.source);
    const results = [];
    for (const type of rec.types) {
      if (!pub || pub.group !== rec.group) {
        results.push({ type, ok: false, reason: 'unknown-publisher' });
        continue;
      }
      if (!pub.kinds.includes(type)) {
        // 切换确认时核对备用源对该类别是否有权发布。
        results.push({ type, ok: false, reason: 'publisher-not-entitled' });
        continue;
      }
      const key = switchKey(rec.group, type);
      let bucket = this.switchState.get(key);
      if (!bucket) {
        bucket = new Map();
        this.switchState.set(key, bucket);
      }
      const cur = bucket.get(rec.source);
      if (cur && cur.kind === rec.kind) {
        results.push({ type, ok: true, changed: false }); // 重复确认是空操作
        continue;
      }
      bucket.set(rec.source, { kind: rec.kind, at: rec.at, id: rec.id });
      results.push({ type, ok: true, changed: true });
    }
    this._reevaluate(rec.group);
    return { id: rec.id, ok: results.every(r => r.ok), results };
  }

  // ---- 上游报文接入 ----

  ingest(rec) {
    // rec: {id, at, source, group, type, seq, message, version, verified}
    if (this.seen.has(rec.id)) return { id: rec.id, duplicate: true };
    this._advance(rec.at);
    const record = this._record(rec.group, rec.type, rec.message);
    const existing = record.versions.get(rec.version);
    if (existing && existing.state === 'distributed') {
      // 同一业务标识、同一版本再次到达：两端重复播送，按业务标识去重，
      // 不重新响铃，也不让旧订阅重放。源级序号位置不参与判断。
      this.seen.add(rec.id);
      record.duplicates.push({ id: rec.id, at: rec.at, source: rec.source, seq: rec.seq, version: rec.version });
      return { id: rec.id, duplicate: true };
    }
    this.seen.add(rec.id);
    return this._evaluate(rec, record);
  }

  _evaluate(rec, record) {
    const prior = record.versions.get(rec.version);
    const base = {
      version: rec.version,
      id: rec.id,
      source: rec.source,
      seq: rec.seq,
      at: prior ? prior.at : rec.at, // 首次到达时刻
      state: 'rejected',
      reason: null,
      distributedAt: null,
      correction: false,
    };
    const settle = (state, reason) => {
      record.versions.set(rec.version, { ...base, state, reason });
      return { id: rec.id, ok: state === 'distributed', state, reason };
    };
    if (rec.verified !== true) return settle('rejected', 'unverified');
    const pub = this.publishers.get(rec.source);
    if (!pub || pub.group !== rec.group) return settle('rejected', 'unknown-publisher');
    if (!pub.kinds.includes(rec.type)) return settle('rejected', 'publisher-not-entitled');
    if (!this._legitimate(rec.source, rec.group, rec.type)) {
      // 缺合法来源：保留等候，源状态变化时重新评估。
      return settle('held', 'awaiting-source');
    }
    if (record.latestDistributed !== null && rec.version <= record.latestDistributed) {
      record.duplicates.push({ id: rec.id, at: rec.at, source: rec.source, seq: rec.seq, version: rec.version, stale: true });
      record.versions.set(rec.version, { ...base, state: 'duplicate', reason: 'stale-version' });
      return { id: rec.id, duplicate: true, stale: true };
    }
    let correction = false;
    if (record.latestDistributed !== null) {
      // 版本递增表示更正，必须持有现场指定审核方的批准。
      correction = true;
      const approval = this.corrections.get(corrKey(rec.group, rec.type, rec.message, rec.version));
      if (!approval || approval.approvedBy !== this.reviewers.get(rec.group)) {
        return settle('held', 'correction-not-approved');
      }
    }
    const recipients = this._distribute(record, rec, correction);
    record.versions.set(rec.version, { ...base, state: 'distributed', correction, distributedAt: rec.at });
    record.latestDistributed = rec.version;
    if (record.firstDistributedAt === null) record.firstDistributedAt = rec.at;
    return { id: rec.id, ok: true, state: 'distributed', correction, recipients };
  }

  _distribute(record, rec, correction) {
    let targets;
    if (!correction) {
      // 首次进入分发：当前订阅生效且类别被授权的成员。
      targets = [...this.members.values()].filter(m =>
        m.group === rec.group && !m.expired && m.kinds.includes(rec.type) &&
        m.since <= rec.at && (m.until === null || m.until > rec.at));
    } else {
      // 更正：只通知已收到旧版本且此刻仍拥有接收资格的站点。
      const priorStations = new Set();
      for (const e of this.outbox.values()) {
        if (e.key === record.key && e.version < rec.version && e.status !== 'cancelled') {
          priorStations.add(e.station);
        }
      }
      targets = [...this.members.values()].filter(m =>
        priorStations.has(m.station) &&
        m.group === rec.group && !m.expired && m.kinds.includes(rec.type) &&
        m.since <= rec.at && (m.until === null || m.until > rec.at));
    }
    const byStation = new Map();
    for (const m of targets) if (!byStation.has(m.station)) byStation.set(m.station, m);
    const recipients = [];
    for (const m of byStation.values()) {
      const id = 'e' + String(++this.entrySeq);
      this.outbox.set(id, {
        id,
        key: record.key,
        station: m.station,
        group: rec.group,
        type: rec.type,
        message: rec.message,
        version: rec.version,
        membershipId: m.id,
        enqueuedAt: rec.at,
        status: 'queued',
        outcomeAt: null,
        closedAt: null,
        reason: null,
      });
      recipients.push(m.station);
    }
    return recipients.sort();
  }

  _reevaluate(group) {
    if (this.now === null) return;
    for (const record of this.messages.values()) {
      if (record.group !== group) continue;
      const held = [...record.versions.values()]
        .filter(v => v.state === 'held')
        .sort((a, b) => a.version - b.version);
      for (const v of held) {
        this._evaluate({
          id: v.id, at: this.now, source: v.source, group: record.group, type: record.type,
          seq: v.seq, message: record.message, version: v.version, verified: true,
        }, record);
      }
    }
  }

  // ---- 现场批准的更正 ----

  approveCorrection(rec) {
    // rec: {id, at, group, type, message, version, approvedBy}
    if (this.seen.has(rec.id)) return { id: rec.id, duplicate: true };
    this.seen.add(rec.id);
    this._advance(rec.at);
    const reviewer = this.reviewers.get(rec.group);
    if (reviewer === undefined || rec.approvedBy !== reviewer) {
      return { id: rec.id, ok: false, reason: 'reviewer-not-authorized' };
    }
    this.corrections.set(corrKey(rec.group, rec.type, rec.message, rec.version), {
      approvedBy: rec.approvedBy, at: rec.at, id: rec.id,
    });
    this._reevaluate(rec.group);
    return { id: rec.id, ok: true };
  }

  // ---- 接收点回报 ----

  recordOutcome(rec) {
    // rec: {id, at, station, message, version, outcome: confirmed|link-down}
    if (this.seen.has(rec.id)) return { id: rec.id, duplicate: true };
    this.seen.add(rec.id);
    this._advance(rec.at);
    const entry = [...this.outbox.values()].find(e =>
      e.station === rec.station && e.message === rec.message &&
      e.version === rec.version && OPEN_STATUSES.has(e.status));
    if (!entry) {
      // 没有对应的中继记录（例如退订后或重放产生），忽略但留痕。
      this.outcomes.push({ ...rec, applied: false, reason: 'no-open-entry' });
      return { id: rec.id, ok: false, applied: false, reason: 'no-open-entry' };
    }
    entry.status = rec.outcome;
    entry.outcomeAt = rec.at;
    if (!OPEN_STATUSES.has(rec.outcome)) entry.closedAt = rec.at;
    this.outcomes.push({ ...rec, applied: true, entry: entry.id });
    return { id: rec.id, ok: true, applied: true, entry: entry.id };
  }

  // ---- 值班员视图 ----

  groups() {
    const set = new Set();
    for (const m of this.members.values()) set.add(m.group);
    for (const p of this.publishers.values()) set.add(p.group);
    for (const r of this.messages.values()) set.add(r.group);
    return [...set].sort();
  }

  messageStatus(filter = {}) {
    return [...this.messages.values()]
      .filter(r =>
        (!filter.group || r.group === filter.group) &&
        (!filter.type || r.type === filter.type) &&
        (!filter.message || r.message === filter.message))
      .map(r => this._reportRecord(r));
  }

  _reportRecord(record) {
    const knownStations = [...new Set(
      [...this.members.values()].filter(m => m.group === record.group).map(m => m.station)
    )].sort();
    const versions = [...record.versions.values()]
      .sort((a, b) => a.version - b.version)
      .map(v => ({ ...this._reportVersion(record, v, knownStations) }));
    return {
      group: record.group,
      type: record.type,
      message: record.message,
      firstDistributedAt: record.firstDistributedAt,
      latestDistributed: record.latestDistributed,
      duplicates: record.duplicates,
      versions,
    };
  }

  _reportVersion(record, v, knownStations) {
    const stations = {};
    if (v.state === 'distributed') {
      const withEntry = new Set();
      for (const e of this.outbox.values()) {
        if (e.key !== record.key || e.version !== v.version) continue;
        withEntry.add(e.station);
        if (e.status === 'confirmed') {
          stations[e.station] = { state: 'confirmed', at: e.outcomeAt };
        } else if (e.status === 'cancelled') {
          stations[e.station] = { state: 'cancelled', reason: e.reason };
        } else {
          stations[e.station] = { state: 'relay-pending', detail: e.status };
        }
      }
      for (const st of knownStations) {
        if (!withEntry.has(st)) stations[st] = this._ineligible(record, st, v);
      }
    } else if (v.state === 'held') {
      // 仍在等候：列出此刻仍有资格、一旦放行就会收到的站点。
      const t = this.now ?? v.at;
      for (const st of knownStations) {
        const m = this._covering(st, record.group, t);
        if (m && m.kinds.includes(record.type)) {
          stations[st] = { state: 'waiting', reason: v.reason };
        }
      }
    }
    return {
      version: v.version,
      state: v.state,
      reason: v.reason,
      source: v.source,
      seq: v.seq,
      at: v.at,
      distributedAt: v.distributedAt,
      correction: v.correction,
      stations,
    };
  }

  _ineligible(record, station, v) {
    const atDistribution = this._covering(station, record.group, v.distributedAt);
    if (atDistribution) {
      if (!atDistribution.kinds.includes(record.type)) {
        return { state: 'ineligible', reason: 'type-not-entitled' };
      }
      if (v.correction) return { state: 'ineligible', reason: 'no-prior-delivery' };
      return { state: 'ineligible', reason: 'not-selected' };
    }
    const ended = this._memberships(station, record.group)
      .some(m => m.until !== null && m.until <= v.distributedAt);
    if (ended) {
      // 退订发生在该版本分发之前：已因退订失去资格。
      return { state: 'ineligible', reason: 'membership-ended' };
    }
    const current = this._covering(station, record.group, this.now ?? v.distributedAt);
    if (current && current.since > v.distributedAt) {
      // 退出后重新加入：该告警首次分发早于本次订阅生效。
      return { state: 'ineligible', reason: 'subscribed-after-distribution' };
    }
    return { state: 'ineligible', reason: 'not-subscribed' };
  }

  continuity(group) {
    const types = new Set();
    for (const p of this.publishers.values()) if (p.group === group) p.kinds.forEach(k => types.add(k));
    for (const m of this.members.values()) if (m.group === group) m.kinds.forEach(k => types.add(k));
    for (const r of this.messages.values()) if (r.group === group) types.add(r.type);
    const perType = {};
    let ok = true;
    for (const type of [...types].sort()) {
      const bucket = this.switchState.get(switchKey(group, type)) ?? new Map();
      const live = [];
      const announced = [];
      for (const [source, sw] of bucket) {
        if (sw.kind === 'live') live.push(source);
        else if (sw.kind === 'pending') announced.push(source);
      }
      const heldAwaitingSource = [];
      for (const r of this.messages.values()) {
        if (r.group !== group || r.type !== type) continue;
        for (const v of r.versions.values()) {
          if (v.state === 'held' && v.reason === 'awaiting-source') {
            heldAwaitingSource.push(r.message + '@' + String(v.version));
          }
        }
      }
      // 连续性按类别独立判定：设备诊断未切换不影响水位告警。
      const state = live.length > 0 ? 'ok' : announced.length > 0 ? 'announced' : 'no-source';
      if (state !== 'ok') ok = false;
      perType[type] = { ok: state === 'ok', state, live, announced, heldAwaitingSource };
    }
    return { group, ok, types: perType };
  }

  relayQueue() {
    const byStation = {};
    for (const e of this.outbox.values()) {
      if (!OPEN_STATUSES.has(e.status)) continue;
      (byStation[e.station] ??= []).push({
        message: e.message, version: e.version, type: e.type,
        status: e.status, enqueuedAt: e.enqueuedAt,
      });
    }
    return byStation;
  }

  // ---- 持久化（供值班员跨命令反复操作） ----

  toJSON() {
    return {
      now: this.now,
      seen: [...this.seen],
      reviewers: [...this.reviewers],
      members: [...this.members.values()],
      publishers: [...this.publishers.values()],
      switchState: [...this.switchState].map(([k, bucket]) => [k, [...bucket]]),
      messages: [...this.messages.values()].map(r => ({ ...r, versions: [...r.versions.values()] })),
      outbox: [...this.outbox.values()],
      corrections: [...this.corrections],
      outcomes: this.outcomes,
      entrySeq: this.entrySeq,
    };
  }

  static fromJSON(data) {
    const svc = new DrillService();
    svc.now = data.now;
    svc.seen = new Set(data.seen);
    svc.reviewers = new Map(data.reviewers);
    svc.members = new Map(data.members.map(m => [m.id, m]));
    svc.publishers = new Map(data.publishers.map(p => [p.id, p]));
    svc.switchState = new Map(data.switchState.map(([k, entries]) => [k, new Map(entries)]));
    svc.messages = new Map(data.messages.map(r => [r.key, { ...r, versions: new Map(r.versions.map(v => [v.version, v])) }]));
    svc.outbox = new Map(data.outbox.map(e => [e.id, e]));
    svc.corrections = new Map(data.corrections);
    svc.outcomes = data.outcomes;
    svc.entrySeq = data.entrySeq;
    return svc;
  }
}
