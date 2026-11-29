// 把 data/ 下的演练资料按时间回放进 DrillService。
// 同一时刻的顺序：订阅/审核/源切换先于报文，接收点回报最后。

import { DrillService } from './service.mjs';

export function replayFeeds(feeds) {
  const service = new DrillService();
  for (const g of feeds.groupOwners ?? []) {
    service.setReviewer({ group: g.id, reviewer: g.reviewer });
  }
  for (const p of feeds.publishers ?? []) {
    service.addPublisher(p);
  }
  const events = [];
  const push = (at, rank, op, rec, fn) => events.push({ at, rank, op, id: rec.id, fn: () => fn(rec) });
  for (const m of feeds.members ?? []) push(m.since, 0, 'member', m, r => service.addMember(r));
  for (const c of feeds.corrections ?? []) push(c.at, 1, 'correction', c, r => service.approveCorrection(r));
  for (const s of feeds.switches ?? []) push(s.at, 2, 'switch', s, r => service.applySwitch(r));
  for (const p of feeds.messages ?? []) push(p.at, 3, 'message', p, r => service.ingest(r));
  for (const d of feeds.delivery ?? []) push(d.at, 4, 'delivery', d, r => service.recordOutcome(d));
  events.sort((a, b) => a.at - b.at || a.rank - b.rank);
  const log = events.map(e => ({ at: e.at, op: e.op, id: e.id, result: e.fn() }));
  return { service, log };
}
