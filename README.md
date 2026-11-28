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
