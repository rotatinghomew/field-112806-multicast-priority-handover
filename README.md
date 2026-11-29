# 分组广播的接收资格和源切换

组播中继以抽象授权和无负载消息模拟分组广播。上游认证结论是合成输入。

使用 Node.js 22.23.4。运行 `npm test` 检查资料，运行 `npm run data` 查看数据源及记录数。
`npm run data -- members` 只输出这个来源的记录。

## 输入资料

每个来源使用 UTF-8 NDJSON，每行一个对象。id 为源内的记录或业务标识，是否可重复由来源定义决定。多来源记录按各自时间字段解释。

- `data/members.ndjson`。可用字段为 `id station group kinds since until`。kinds 是加入允许的消息类别，权限区间含开始不含截止。
- `data/publishers.ndjson`。可用字段为 `id group kinds station`。源的授权类型以及源站点。
- `data/switches.ndjson`。可用字段为 `id at kind source group types`。kind 为 live、pending、withdrawn。确认针对具体源和消息类别。
- `data/messages.ndjson`。可用字段为 `id at source group type seq message version verified`。seq 是源级序号。message 是同一业务告警号，version 递增可表示新的更正内容。
- `data/delivery.ndjson`。可用字段为 `id at station message version outcome`。outcome 为 confirmed 或 link-down，来自演练接收点。
- `data/corrections.ndjson`。可用字段为 `id at group type message version approvedBy`。approvedBy 为现场审核方。只有学校指定的审核方才可确认该组告警的正式修订。
- `data/groupOwners.ndjson`。可用字段为 `id reviewer`。reviewer 为值守组批准更正的角色。

`src/data.mjs` 提供按来源读取原始对象的入口，`data/format.json` 保存导出字段和引用的对应关系。

## 演练服务

`src/service.mjs` 是本机的授权组播演练服务：接入值守组授权、源的登记和切换确认、
站点订阅以及上游已认证报文标记，全部状态在内存中，可序列化持久化。

- 一个订阅同时覆盖同一组上的水位和设备诊断两类数据，按成员资格分发。
- 源切换按具体源和消息类别确认，确认时核对备用源对该类别的发布权；
  备用源已宣布、旧源报文仍到达时继续交付，撤回后旧源报文因缺合法来源而等候。
- 同一告警按业务标识（message）延续交付，与源级序号位置无关；重复报文被去重，
  不会让已退出或重新加入的订阅重响旧告警。
- 站点有效退出即停发新消息，并取消其仍停在中继等待发出的记录，其他站点不受影响；
  重新加入只获得本次订阅生效后首次进入分发的记录。
- 版本递增的更正必须持有 `groupOwners` 指定审核方的批准，且只通知仍有资格的
  旧版本接收点。
- 连续性按消息类别独立判定：设备诊断未切换不拖累水位告警。

`src/replay.mjs` 把上述资料按时间回放进服务；`src/drill.mjs` 是值班员操作入口，
状态写入 `--state` 指定的文件（默认 `.drill-state.json`），相同参数重复执行是空操作：

```sh
npm run drill -- replay                 # 回放 data/ 资料并输出状态报告
npm run drill -- subscribe --station hill-c --group warning --kinds water --since 0
npm run drill -- confirm --source up-b --group warning --types water --at 13
npm run drill -- status --message high-a
npm run drill -- continuity --group warning
```

状态报告按消息版本列出每个站点的去向：`confirmed` 真正收到、`relay-pending`
仍停在中继、`waiting` 因仍缺合法来源而等候、`cancelled`/`ineligible` 已因退订
等原因失去资格。
