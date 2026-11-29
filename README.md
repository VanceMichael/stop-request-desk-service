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
