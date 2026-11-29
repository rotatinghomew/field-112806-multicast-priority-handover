import test from 'node:test';
import assert from 'node:assert/strict';
import { DrillService } from '../src/service.mjs';

// 搭一个最小演练环境：组 g，审核方 desk，主源 main（两类）、备用源 back（仅水位）。
function baseService() {
  const svc = new DrillService();
  svc.setReviewer({ group: 'g', reviewer: 'desk' });
  svc.addPublisher({ id: 'main', group: 'g', kinds: ['water', 'diagnostic'], station: 'src-1' });
  svc.addPublisher({ id: 'back', group: 'g', kinds: ['water'], station: 'src-2' });
  svc.applySwitch({ id: 'sw0', at: 0, kind: 'live', source: 'main', group: 'g', types: ['water', 'diagnostic'] });
  return svc;
}

const waterMsg = (id, at, source, message, version, seq) =>
  ({ id, at, source, group: 'g', type: 'water', seq, message, version, verified: true });

test('一个订阅同时覆盖两类数据，按资格分发', () => {
  const svc = baseService();
  svc.addMember({ id: 'm1', station: 'duty-1', group: 'g', kinds: ['water'], since: 0, until: null });
  svc.addMember({ id: 'm2', station: 'tech-1', group: 'g', kinds: ['water', 'diagnostic'], since: 0, until: null });
  const alarm = svc.ingest(waterMsg('p1', 1, 'main', 'a-1', 1, 10));
  assert.deepEqual(alarm.recipients, ['duty-1', 'tech-1']);
  const diag = svc.ingest({ id: 'p2', at: 2, source: 'main', group: 'g', type: 'diagnostic', seq: 11, message: 'd-1', version: 1, verified: true });
  // 设备诊断只给有单独资格的维护点。
  assert.deepEqual(diag.recipients, ['tech-1']);
});

test('未认证报文被拒绝', () => {
  const svc = baseService();
  svc.addMember({ id: 'm1', station: 'duty-1', group: 'g', kinds: ['water'], since: 0, until: null });
  const r = svc.ingest({ ...waterMsg('p1', 1, 'main', 'a-1', 1, 10), verified: false });
  assert.equal(r.state, 'rejected');
  assert.equal(r.reason, 'unverified');
  assert.equal(svc.outbox.size, 0);
});

test('源切换按类别核对发布权，且可反复确认', () => {
  const svc = baseService();
  svc.applySwitch({ id: 'sw1', at: 1, kind: 'pending', source: 'back', group: 'g', types: ['water', 'diagnostic'] });
  const first = svc.applySwitch({ id: 'sw2', at: 2, kind: 'live', source: 'back', group: 'g', types: ['water', 'diagnostic'] });
  const byType = Object.fromEntries(first.results.map(r => [r.type, r]));
  assert.equal(byType.water.ok, true);
  assert.equal(byType.diagnostic.ok, false);
  assert.equal(byType.diagnostic.reason, 'publisher-not-entitled');
  // 值班员重复同一确认是空操作。
  const again = svc.applySwitch({ id: 'sw2b', at: 3, kind: 'live', source: 'back', group: 'g', types: ['water'] });
  assert.deepEqual(again.results, [{ type: 'water', ok: true, changed: false }]);
  // 旧源下线后：水位已由备用源接续，设备诊断没有合法来源。
  svc.applySwitch({ id: 'sw3', at: 4, kind: 'withdrawn', source: 'main', group: 'g', types: ['water', 'diagnostic'] });
  const cont = svc.continuity('g');
  // 设备诊断没切过去不影响水位告警的连续性。
  assert.equal(cont.types.water.ok, true);
  assert.deepEqual(cont.types.water.live, ['back']);
  assert.equal(cont.types.diagnostic.ok, false);
  assert.equal(cont.types.diagnostic.state, 'no-source');
  assert.equal(cont.ok, false);
});

test('备用源宣布后旧源报文仍交付，撤回后旧源被拦', () => {
  const svc = baseService();
  svc.addMember({ id: 'm1', station: 'duty-1', group: 'g', kinds: ['water'], since: 0, until: null });
  svc.applySwitch({ id: 'sw1', at: 5, kind: 'pending', source: 'back', group: 'g', types: ['water'] });
  // 宣布备用源后旧源报文继续交付。
  assert.equal(svc.ingest(waterMsg('p1', 6, 'main', 'a-1', 1, 30)).state, 'distributed');
  // 备用源接续播送同一批告警：序号从头开始也按业务标识去重。
  const dup = svc.ingest(waterMsg('p2', 6, 'back', 'a-1', 1, 1));
  assert.equal(dup.duplicate, true);
  assert.equal(svc.outbox.size, 1);
  svc.applySwitch({ id: 'sw2', at: 7, kind: 'live', source: 'back', group: 'g', types: ['water'] });
  svc.applySwitch({ id: 'sw3', at: 8, kind: 'withdrawn', source: 'main', group: 'g', types: ['water'] });
  // 旧源已撤回：其报文缺合法来源而等候。
  const held = svc.ingest(waterMsg('p3', 9, 'main', 'a-2', 1, 31));
  assert.equal(held.state, 'held');
  assert.equal(held.reason, 'awaiting-source');
  // 新源正常交付。
  assert.equal(svc.ingest(waterMsg('p4', 10, 'back', 'a-3', 1, 2)).state, 'distributed');
});

test('退出停发并取消中继记录，重新加入不重放旧告警', () => {
  const svc = baseService();
  svc.addMember({ id: 'm1', station: 's1', group: 'g', kinds: ['water'], since: 0, until: null });
  svc.addMember({ id: 'm2', station: 's2', group: 'g', kinds: ['water'], since: 0, until: null });
  svc.ingest(waterMsg('p1', 1, 'main', 'a-1', 1, 10));
  assert.equal(svc.outbox.size, 2);
  // s1 有效退出：仍停在中继等待发出的记录被取消，s2 不受影响。
  svc.leave({ station: 's1', group: 'g', at: 5 });
  const [e1, e2] = [...svc.outbox.values()];
  assert.equal(e1.status, 'cancelled');
  assert.equal(e1.reason, 'membership-ended');
  assert.equal(e2.status, 'queued');
  // 退出期间的新告警不再发给 s1。
  svc.ingest(waterMsg('p2', 6, 'main', 'a-2', 1, 11));
  assert.deepEqual([...svc.outbox.values()].filter(e => e.message === 'a-2').map(e => e.station), ['s2']);
  // 重新加入：只获得本次订阅生效后首次进入分发的记录。
  svc.addMember({ id: 'm3', station: 's1', group: 'g', kinds: ['water'], since: 8, until: null });
  svc.ingest(waterMsg('p3', 9, 'main', 'a-3', 1, 12));
  const s1Open = [...svc.outbox.values()].filter(e => e.station === 's1' && e.status !== 'cancelled');
  assert.deepEqual(s1Open.map(e => e.message), ['a-3']);
  // 旧告警的重复播送不能让重新加入的订阅重放。
  const dup = svc.ingest(waterMsg('p4', 10, 'main', 'a-1', 1, 13));
  assert.equal(dup.duplicate, true);
  assert.equal([...svc.outbox.values()].filter(e => e.message === 'a-1').length, 2);
});

test('更正需现场批准，只通知仍有资格的旧版本接收点', () => {
  const svc = baseService();
  svc.addMember({ id: 'm1', station: 's1', group: 'g', kinds: ['water'], since: 0, until: null });
  svc.addMember({ id: 'm2', station: 's2', group: 'g', kinds: ['water'], since: 0, until: null });
  svc.ingest(waterMsg('p1', 1, 'main', 'a-1', 1, 10));
  svc.recordOutcome({ id: 'd1', at: 2, station: 's1', message: 'a-1', version: 1, outcome: 'confirmed' });
  // 未批准的更正先等候。
  const held = svc.ingest(waterMsg('p2', 3, 'main', 'a-1', 2, 11));
  assert.equal(held.state, 'held');
  assert.equal(held.reason, 'correction-not-approved');
  // 非指定审核方不能批准。
  assert.equal(svc.approveCorrection({ id: 'c0', at: 4, group: 'g', type: 'water', message: 'a-1', version: 2, approvedBy: 'other' }).ok, false);
  // s2 退出后失去接收更正的资格。
  svc.leave({ station: 's2', group: 'g', at: 5 });
  svc.approveCorrection({ id: 'c1', at: 6, group: 'g', type: 'water', message: 'a-1', version: 2, approvedBy: 'desk' });
  const v2 = [...svc.outbox.values()].filter(e => e.version === 2);
  assert.deepEqual(v2.map(e => e.station), ['s1']);
});

test('状态视图区分真正收到、等候和失去资格', () => {
  const svc = baseService();
  svc.addMember({ id: 'm1', station: 's1', group: 'g', kinds: ['water'], since: 0, until: 4 });
  svc.addMember({ id: 'm2', station: 's2', group: 'g', kinds: ['water'], since: 0, until: null });
  svc.ingest(waterMsg('p1', 1, 'main', 'a-1', 1, 10));
  svc.recordOutcome({ id: 'd1', at: 2, station: 's2', message: 'a-1', version: 1, outcome: 'confirmed' });
  svc._advance(4); // s1 退出，取消其中继记录
  svc.ingest(waterMsg('p2', 5, 'main', 'a-2', 1, 11)); // 只发 s2
  svc.applySwitch({ id: 'sw9', at: 6, kind: 'withdrawn', source: 'main', group: 'g', types: ['water'] });
  svc.ingest(waterMsg('p3', 7, 'main', 'a-3', 1, 12)); // 缺合法来源，等候
  const reports = svc.messageStatus({ group: 'g' });
  const a1 = reports.find(r => r.message === 'a-1');
  const a3 = reports.find(r => r.message === 'a-3');
  assert.equal(a1.message, 'a-1');
  assert.deepEqual(a1.versions[0].stations, {
    s1: { state: 'cancelled', reason: 'membership-ended' },
    s2: { state: 'confirmed', at: 2 },
  });
  assert.equal(a3.versions[0].state, 'held');
  assert.equal(a3.versions[0].stations.s2.state, 'waiting');
  assert.equal(a3.versions[0].stations.s2.reason, 'awaiting-source');
  // s1 已退订，不在等候集合中。
  assert.equal(a3.versions[0].stations.s1, undefined);
});

test('状态可序列化往返，供值班员跨命令反复操作', () => {
  const svc = baseService();
  svc.addMember({ id: 'm1', station: 's1', group: 'g', kinds: ['water'], since: 0, until: null });
  svc.ingest(waterMsg('p1', 1, 'main', 'a-1', 1, 10));
  const restored = DrillService.fromJSON(JSON.parse(JSON.stringify(svc.toJSON())));
  assert.deepEqual(restored.toJSON(), svc.toJSON());
  // 恢复后重复同一接入仍是空操作。
  assert.equal(restored.ingest(waterMsg('p1', 1, 'main', 'a-1', 1, 10)).duplicate, true);
});
