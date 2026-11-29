import test from 'node:test';
import assert from 'node:assert/strict';
import { replayFeeds } from '../src/replay.mjs';
import { listFeeds, readFeed } from '../src/data.mjs';

async function loadScenario() {
  const feeds = Object.fromEntries(
    await Promise.all((await listFeeds()).map(async name => [name, await readFeed(name)]))
  );
  return replayFeeds(feeds);
}

test('回放：同一告警按业务标识跨源延续交付，序号位置无关', async () => {
  const { service } = await loadScenario();
  const entries = [...service.outbox.values()];
  // high-a v1 在 t=8 首次分发给三个当班/维护点。
  const v1 = entries.filter(e => e.message === 'high-a' && e.version === 1);
  assert.deepEqual(v1.map(e => e.station).sort(), ['hill-a', 'hill-b', 'tech-a']);
  // up-b 以 seq=1 重播同一告警被去重，没有新的中继记录。
  const record = service.messages.get(JSON.stringify(['warning', 'water', 'high-a']));
  assert.equal(record.duplicates.length, 1);
  assert.equal(record.duplicates[0].source, 'up-b');
  assert.equal(record.duplicates[0].seq, 1);
  assert.equal(v1.length, 3);
});

test('回放：设备诊断只给有单独资格的维护点', async () => {
  const { service } = await loadScenario();
  const diag = [...service.outbox.values()].filter(e => e.type === 'diagnostic');
  assert.deepEqual(diag.map(e => e.station), ['tech-a']);
});

test('回放：退出取消中继记录，更正只通知仍有资格的接收点', async () => {
  const { service } = await loadScenario();
  const entries = [...service.outbox.values()];
  // hill-a 的权限区间到 14 截止，其 high-a v1 记录被取消。
  const hillA = entries.find(e => e.station === 'hill-a' && e.message === 'high-a' && e.version === 1);
  assert.equal(hillA.status, 'cancelled');
  assert.equal(hillA.reason, 'membership-ended');
  // 批准的更正 high-a v2 只发给仍有效的旧版本接收点。
  const v2 = entries.filter(e => e.message === 'high-a' && e.version === 2);
  assert.deepEqual(v2.map(e => e.station).sort(), ['hill-b', 'tech-a']);
  // hill-b 已确认 v2；tech-a 的 v2 仍停在中继等待发出。
  assert.equal(v2.find(e => e.station === 'hill-b').status, 'confirmed');
  assert.equal(v2.find(e => e.station === 'tech-a').status, 'queued');
});

test('回放：重新加入只获得之后首次分发的记录，旧回报被忽略', async () => {
  const { service } = await loadScenario();
  const entries = [...service.outbox.values()];
  // hill-a 于 22 重新加入，收到 t=24 首次分发的 high-b。
  const hillA = entries.filter(e => e.station === 'hill-a' && e.status !== 'cancelled');
  assert.deepEqual(hillA.map(e => e.message), ['high-b']);
  // t=23 对 high-a v1 的迟到的 link-down 回报没有对应中继记录，被忽略。
  const d5 = service.outcomes.find(o => o.id === 'd5');
  assert.equal(d5.applied, false);
  assert.equal(d5.reason, 'no-open-entry');
});

test('回放：无权类别与撤回后的旧源报文被拦下等候', async () => {
  const { service } = await loadScenario();
  const sensor = service.messages.get(JSON.stringify(['warning', 'diagnostic', 'sensor-d']));
  // up-b 对 diagnostic 无发布权：sensor-d v2 被拒绝。
  assert.equal(sensor.versions.get(2).state, 'rejected');
  assert.equal(sensor.versions.get(2).reason, 'publisher-not-entitled');
  const highA = service.messages.get(JSON.stringify(['warning', 'water', 'high-a']));
  // up-a 撤回后播送的 high-a v3 缺合法来源而等候。
  assert.equal(highA.versions.get(3).state, 'held');
  assert.equal(highA.versions.get(3).reason, 'awaiting-source');
});

test('回放：状态视图给出真正收到、等候和失去资格的去向', async () => {
  const { service } = await loadScenario();
  const [highA] = service.messageStatus({ group: 'warning', message: 'high-a' });
  const [v1, v2, v3] = highA.versions;
  // v1：hill-b、tech-a 真正收到；hill-a 的中继记录已因退订取消。
  assert.equal(v1.stations['hill-b'].state, 'confirmed');
  assert.equal(v1.stations['tech-a'].state, 'confirmed');
  assert.equal(v1.stations['hill-a'].state, 'cancelled');
  // v2：hill-a 因退订失去资格。
  assert.equal(v2.stations['hill-a'].state, 'ineligible');
  assert.equal(v2.stations['hill-a'].reason, 'membership-ended');
  // v3 仍在等候合法来源，三个当前有效成员都在等候队列。
  assert.equal(v3.state, 'held');
  for (const st of ['hill-a', 'hill-b', 'tech-a']) {
    assert.equal(v3.stations[st].state, 'waiting');
    assert.equal(v3.stations[st].reason, 'awaiting-source');
  }
});

test('回放：连续性按类别独立判定，诊断未切换不拖累水位', async () => {
  const { service } = await loadScenario();
  const cont = service.continuity('warning');
  assert.equal(cont.types.water.ok, true);
  assert.deepEqual(cont.types.water.live, ['up-b']);
  assert.equal(cont.types.diagnostic.ok, false);
  assert.equal(cont.types.diagnostic.state, 'no-source');
  assert.equal(cont.ok, false);
});
