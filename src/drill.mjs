#!/usr/bin/env node
// 值班员操作入口：本机授权组播演练服务。
//
// 用法：node src/drill.mjs <命令> [参数]
//   replay [--data 目录]                      回放演练资料并输出状态报告
//   subscribe --station S --group G --kinds water,diagnostic --since N [--until N] [--id ID]
//   leave --station S --group G --at N
//   register --source P --group G --kinds water,diagnostic [--station S]
//   reviewer --group G --by R
//   announce|confirm|withdraw --source P --group G --types water,diagnostic --at N [--id ID]
//   ingest --source P --group G --type T --seq N --message M --version N --at N [--id ID] [--unverified]
//   approve --group G --type T --message M --version N --by R --at N [--id ID]
//   outcome --station S --message M --version N --result confirmed|link-down --at N [--id ID]
//   status [--group G] [--type T] [--message M]
//   continuity [--group G]
//   reset
//
// 有状态命令把服务状态写入 --state 指定的文件（默认 .drill-state.json），
// 相同参数重复执行是空操作，可安全反复使用。

import { readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { DrillService } from './service.mjs';
import { replayFeeds } from './replay.mjs';
import { listFeeds, readFeed } from './data.mjs';

const [command, ...rest] = process.argv.slice(2);
const stringOpts = [
  'state', 'station', 'group', 'kinds', 'since', 'until', 'id', 'source',
  'types', 'at', 'seq', 'message', 'version', 'by', 'result', 'data', 'type',
];
const { values } = parseArgs({
  args: rest,
  allowPositionals: true,
  options: {
    ...Object.fromEntries(stringOpts.map(name => [name, { type: 'string' }])),
    unverified: { type: 'boolean', default: false },
  },
});

const statePath = values.state ?? '.drill-state.json';
const num = (name, required = true) => {
  const raw = values[name];
  if (raw === undefined) {
    if (required) throw new Error(`缺少参数 --${name}`);
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`--${name} 不是有效数字`);
  return n;
};
const str = (name, required = true) => {
  const raw = values[name];
  if (raw === undefined || raw === true) {
    if (required) throw new Error(`缺少参数 --${name}`);
    return undefined;
  }
  return String(raw);
};
const list = name => String(values[name]).split(',').map(s => s.trim()).filter(Boolean);

async function loadService() {
  try {
    return DrillService.fromJSON(JSON.parse(await readFile(statePath, 'utf8')));
  } catch {
    return new DrillService();
  }
}

async function saveService(svc) {
  await writeFile(statePath, JSON.stringify(svc.toJSON(), null, 2));
}

async function readFeedsFrom(dir) {
  const feeds = {};
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.ndjson')) continue;
    const lines = (await readFile(new URL(name, dir.endsWith('/') ? dir : dir + '/', 'file://'), 'utf8'))
      .trimEnd().split('\n').filter(Boolean);
    feeds[name.slice(0, -7)] = lines.map(line => JSON.parse(line));
  }
  return feeds;
}

function report(svc, filter = {}) {
  const groups = filter.group ? [filter.group] : svc.groups();
  return {
    continuity: Object.fromEntries(groups.map(g => [g, svc.continuity(g)])),
    messages: svc.messageStatus(filter),
    relay: svc.relayQueue(),
  };
}

let output;
switch (command) {
  case 'replay': {
    const feeds = values.data ? await readFeedsFrom(String(values.data)) : Object.fromEntries(
      await Promise.all((await listFeeds()).map(async name => [name, await readFeed(name)]))
    );
    const { service, log } = replayFeeds(feeds);
    output = { timeline: log, ...report(service) };
    break;
  }
  case 'subscribe': {
    const svc = await loadService();
    const station = str('station');
    const group = str('group');
    const since = num('since');
    const rec = {
      id: str('id', false) ?? `sub:${station}:${group}:${since}`,
      station, group, kinds: list('kinds'), since,
      until: values.until === undefined ? null : num('until'),
    };
    output = svc.addMember(rec);
    await saveService(svc);
    break;
  }
  case 'leave': {
    const svc = await loadService();
    output = svc.leave({ station: str('station'), group: str('group'), at: num('at') });
    await saveService(svc);
    break;
  }
  case 'register': {
    const svc = await loadService();
    const source = str('source');
    const rec = {
      id: str('id', false) ?? source,
      group: str('group'), kinds: list('kinds'), station: str('station', false) ?? source,
    };
    output = svc.addPublisher(rec);
    await saveService(svc);
    break;
  }
  case 'reviewer': {
    const svc = await loadService();
    output = svc.setReviewer({ group: str('group'), reviewer: str('by') });
    await saveService(svc);
    break;
  }
  case 'announce':
  case 'confirm':
  case 'withdraw': {
    const svc = await loadService();
    const kind = { announce: 'pending', confirm: 'live', withdraw: 'withdrawn' }[command];
    const source = str('source');
    const group = str('group');
    const types = list('types');
    const rec = {
      id: str('id', false) ?? `sw:${kind}:${source}:${group}:${types.join(',')}`,
      at: num('at'), kind, source, group, types,
    };
    output = svc.applySwitch(rec);
    await saveService(svc);
    break;
  }
  case 'ingest': {
    const svc = await loadService();
    const source = str('source');
    const group = str('group');
    const type = str('type');
    const message = str('message');
    const version = num('version');
    const rec = {
      id: str('id', false) ?? `msg:${source}:${group}:${type}:${message}:${version}`,
      at: num('at'), source, group, type, message, version,
      seq: num('seq'), verified: !values.unverified,
    };
    output = svc.ingest(rec);
    await saveService(svc);
    break;
  }
  case 'approve': {
    const svc = await loadService();
    const group = str('group');
    const type = str('type');
    const message = str('message');
    const version = num('version');
    const rec = {
      id: str('id', false) ?? `ap:${group}:${type}:${message}:${version}`,
      at: num('at'), group, type, message, version, approvedBy: str('by'),
    };
    output = svc.approveCorrection(rec);
    await saveService(svc);
    break;
  }
  case 'outcome': {
    const svc = await loadService();
    const station = str('station');
    const message = str('message');
    const version = num('version');
    const result = str('result');
    if (!['confirmed', 'link-down'].includes(result)) throw new Error('--result 只能是 confirmed 或 link-down');
    const rec = {
      id: str('id', false) ?? `oc:${station}:${message}:${version}:${num('at')}`,
      at: num('at'), station, message, version, outcome: result,
    };
    output = svc.recordOutcome(rec);
    await saveService(svc);
    break;
  }
  case 'status': {
    const svc = await loadService();
    output = report(svc, {
      group: str('group', false),
      type: str('type', false),
      message: str('message', false),
    });
    break;
  }
  case 'continuity': {
    const svc = await loadService();
    const group = str('group', false);
    output = group ? svc.continuity(group) : Object.fromEntries(svc.groups().map(g => [g, svc.continuity(g)]));
    break;
  }
  case 'reset': {
    await rm(statePath, { force: true });
    output = { ok: true, state: statePath };
    break;
  }
  default:
    console.error('未知命令：' + (command ?? '(空)') + '。可用命令见文件头注释。');
    process.exitCode = 1;
}

if (output !== undefined) console.log(JSON.stringify(output, null, 2));
