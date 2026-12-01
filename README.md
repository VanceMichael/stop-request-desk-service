# 环线响应式停靠的协助与接车承诺

## 数据约定

车机以车辆 ID、轮值代号、设备序号标识同一报文，换班后轮值代号变化。时间是司机侧 UTC 当日分钟，入库顺序见 arrival。stop 指行程里的一次到站，platform 才是站台。device 报文包括 bell、approach、actualStop 和 takeoverConfirmed。关站记录以调度员确认的起止为准。

资料为本地合成记录。表与表通过各自辖域的标识关联，缺失值用 JSON `null` 表示。字段字典里的 `int` 表示整数，`text` 表示字符串，`@表名` 表示引用对应表的一条记录。

- `platforms` 包含 `id`, `name`, `access`。
- `trips` 包含 `id`, `run`, `vehicle`, `duty`, `start`。
- `visits` 包含 `id`, `trip`, `platform`, `direction`, `position`, `due`。
- `requests` 包含 `id`, `kind`, `platform`, `visit`, `trip`, `at`, `helper`。
- `closures` 包含 `id`, `platform`, `from`, `to`, `alternative`。
- `cab_messages` 包含 `id`, `trip`, `visit`, `seq`, `arrival`, `occurred`, `kind`, `request`。
- `handover` 包含 `id`, `request`, `first`, `next`, `platform`, `at`, `kind`。
- `wayside_reports` 包含 `id`, `platform`, `visit`, `at`, `kind`。

## 使用资料

使用 Node.js 22.23.4。读取资料及检查关联只用 Node.js 自带模块。

```sh
npm ci --offline --ignore-scripts
npm test
npm run sample
```

`npm run sample -- platforms` 只输出指定表。读取程序输出原始资料，可用于本地重放，记录的出现顺序以各来源说明为准。

## 调度服务

`src/desk.js` 是调度台核心，`src/server.js` 用 Node 自带 `http` 模块暴露接口，站牌、车载设备与调度员共用。

```sh
npm start          # 启动服务（默认 :8080，PORT 可改）
npm run replay     # 用 samples/records.json 重放一次演练并打印审计链
npm test           # 业务规则与重放测试
```

规则要点：

- 候车按「站台 + 方向」指派下一班符合条件的车；`visits.position` 区分同名站的多次经过，车上下客请求绑定具体一次经过。
- 已告知乘客的接车班次不会被悄悄更换；只有关站改派（乘客接受后生效）与换车登记才会变更指派。
- 车载报文以（车辆， 轮值代号， 设备序号）去重，状态迁移只认 `occurred`，与入库顺序 `arrival` 无关；接手前的后车确认不计入新车，补报不改写已办结的停靠。
- 司机确认进站（approach）后候车不能取消停靠承诺，站台临时关闭是唯一例外。
- 越站条件：无停靠义务 + 站台确认无人等候 + 车载面板状态可确认；面板失联时「没收到请求」不等于「无人下车」。
- 换车：`physicalTransfer` 确认前车上乘客仍归原车；候车乘客收到新班次与等待原因。
- 协助任务转替代站必须接应人员与司机双方确认；关站期间未找妥接应的一律交人工，不记成乘客取消或已送达。

接口（JSON）：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | `/admin/platforms` `/admin/trips` `/admin/visits` | 登记基础资料 |
| POST | `/wayside/requests` | 候车请求（站台 + 方向），返回接车班次 |
| POST | `/wayside/requests/:id/cancel` `/accept` | 撤掉未锁定候车 / 接受邻站接车 |
| GET | `/wayside/requests/:id`、`/wayside/platforms/:id?direction&at` | 站牌视图：还能在哪里等、还有没有车来 |
| POST | `/wayside/reports` | 站台回报（empty / passengerWait / assistancePresent） |
| POST | `/cab/messages` | 车载报文（bell / approach / actualStop / passed / takeoverConfirmed） |
| POST | `/cab/panel` | 车载面板状态上报 |
| GET | `/cab/trips/:trip/visits/:visit/obligations?at` | 司机到站前查询停靠义务与可执行动作 |
| POST | `/dispatch/requests` `/closures` `/handovers` | 调度员登记协助任务、关站、换车 |
| GET | `/dispatch/requests/:id` | 凭请求号追溯：分配、改派原因、接管人、实际结果 |
| GET | `/dispatch/visits/:id`、`/dispatch/attention` | 停靠结论与待人工处理队列 |
