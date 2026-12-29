# Agent Note: 运行观测数据的持久化与成本口径

Status: implemented

## Problem

一次 run 的 token 用量、缓存命中、时延、工具与审批计数，是 Cooper 能直接观测到的全部事实。在本决策落地前，这些事实只活在 `RunMetricsCollector` 的内存里：headless 仅在显式传 `--metrics-out` 时才创建 `MetricsLedger`，TUI 的 `/metrics` 只读 `lastMetrics.current`，进程退出后一切消失。交互式使用因此没有可回看的成本与行为数据，也无法把它和 session 关联起来。现有账本契约见 [run-metrics.md](../../../../docs/run-metrics.md)。

金额是另一个问题。模型单价由服务方、转售网关或自定义平台决定，单位可能是 USD、credits，或者根本不公开；同一个模型在不同端点也可能不同价。Cooper 按价格表计算，只会得到一个看起来精确、实际不可维护的数字，而且它无法覆盖用户真正在用的自定义平台。

考试机需要登记 run 数据，但考试机可以跟着本仓库改动。它需要的是稳定的接口或可预期的行为，不需要 Cooper 为它改变运行时形状。Cooper 应该先把自己能确定的事实保存好，再由消费方解释。

## Decision

### 1. 只记录观测，不推导价格

账本只保存三类事实：

- provider 报告的 token 分桶（未命中输入、缓存读、缓存写、输出、reasoning）；
- Cooper 自己测量的时间（请求、首 token、工具、审批等待、reviewer、墙钟）；
- 计数与结果（turn、attempt、request、tool、approval、reviewer、compaction）。

不保存单价、不计算金额、不做币种换算。缺失的 usage 保持缺失，不补 0；`cacheHitRate` 这类纯算术派生值可以保留，因为它的输入是同一份观测。

如果 provider 自己返回了计费金额，把它当作**另一个观测**原样登记：金额、单位、来源字段。Cooper 不解释、不换算、不跨单位求和。没有返回就什么都不写。

### 2. 默认落点：session 旁边的 per-session 账本

Cooper 的持久单位是 session。默认 sink 放在 session 的同级目录，而不是塞进 session 文件：

```text
~/.cooper/projects/<workspace-key>/
  sessions/<session-id>.jsonl     # 对话与恢复语义，不变
  metrics/<session-id>.jsonl      # 该 session 的 run 账本
```

- **格式不变**：直接复用 `--metrics-out` 的 JSONL 与记录序列（`run.started` … `run.finished`），同一个 `RUN_METRICS_SCHEMA_VERSION`。不定义第二套“会话内摘要”schema。
- **写入方式**：`sessionMetricsFile()`（`packages/core/src/session.ts`）从 session 路径推导账本路径。v2（durable）session 的 run 在创建 `RunMetricsCollector` 时同时以 append 打开这个文件；`emit` 把同一条记录写给默认 sink，以及可选的 `--metrics-out`。默认 sink 以 `a` 打开；`--metrics-out` 保持一次性文件语义（truncate）。headless 里若 `--metrics-out` 恰好指向默认 sink 路径，只开一次，以显式路径语义为准，避免自我截断。
- **读取方式**：`/metrics` 优先用当前进程的内存 summary；没有时读该 session 的账本（`readLastRunSummary()`），显示最后一条 `run.finished`，并标注 “From disk: last run of this session”。被强杀的 run 可能没有终态记录；读取端不补终态。
- **共享同一把写入权**：账本由持有 session 的进程写。v2 session 已经要求独占写入者，所以不需要为账本再引入一把跨进程锁。`--no-session`、v1 session 没有默认 sink。

放在 `metrics/` 而不是 `sessions/`，是因为 `listSessions()` 会把 `sessions/` 下所有 `.jsonl` 当成 session；账本不是对话，不应出现在会话列表里。

Desktop 目前没有 `RunMetricsCollector`，不在这条决策里；它将来接入时复用同一路径约定，不另起一套存储。

### 3. 导出仍是显式接口

`--metrics-out <file>` 语义、字段、`schemaVersion` 都不变。它现在是默认 sink 之外的一个额外路径，而不是唯一的持久化。

`--output-format json` / `stream-json` 不变。不新增 `runs.jsonl`、不新增全局 metrics 目录、不新增后台守护进程。`--no-session` 的 run 仍然只有内存和显式导出；这是有意的，不是遗漏。

### 4. 成本只做透传

在 provider 边界增加可选观测 `ProviderCost`（`packages/core/src/provider/types.ts`）：

```ts
export type ProviderCost = {
  amount: number;
  /** provider 自己声明的单位；字段没写就是 null。 */
  unit: string | null;
  /** 线上来源，例如 "usage.cost"。 */
  source: string;
};
```

`ProviderEvent.done` 携带 `cost?: ProviderCost`；`request.completed`、`reviewer.completed`、`context.compacted` 的明细携带同一个对象。第一版只读 OpenAI 兼容适配器响应体里的 `usage.cost`；不为拿成本修改请求参数，也不为响应头改造适配器。`run.finished` **不**生成跨请求的金额合计；消费方要合计，只能对单位相同、且每个请求都有报告的值求和，并显式标注 `partial`。

`/metrics` 的人读输出只在“单位唯一且所有模型调用都报告了成本”时显示合计，否则显示 `provider reported on N/M calls (unit: …)`，避免把不完整的数据伪装成总价。

### 5. 考试机不进入运行时

考试机使用两个公开行为之一：

- `cooper -p ... --output-format json`：stdout 的最后一条 `run.finished`；
- `cooper -p ... --metrics-out run.jsonl`：完整 JSONL。

默认账本 `metrics/<session-id>.jsonl` 与 `--metrics-out` 使用同一份 schema，所以考试机也可以直接读它；但它的位置和生命周期属于 Cooper 的 session 目录约定，考试机若要读，应把它当成“已知行为”，并接受 session 目录结构随版本演进。

考试机所需的额外转换、聚合、上报留在考试机仓库。Cooper 不新增 exam 参数、不为某个考试定制字段、不承诺跨 session 的全局查询。

### 6. 兼容、隐私与失败语义

- **session 不变**：不新增 session 记录类型、不改 `run-end`、不动 checkpoint。旧 session 原样加载；旧版本的 Cooper 根本不看 `metrics/`，也不会因此把新 session 标成 damaged。
- **隐私**：账本不含提示词、回答、工具输入输出、文件内容、密钥、审批 grant；审批只留结果计数。`workspace` 绝对路径已经存在于账本，沿用原有边界。
- **默认 sink 失败**：只报告一次并停用该 sink，不把已经成功的 run 改成 failed，也不静默吞掉。`--metrics-out` 打开失败仍以退出码 1 结束，同时在 `json` / `stream-json` 的 stdout 输出 `run.finished`（文件本身无法写入）；其他启动阶段校验失败（Skill 解析、权限规则、恢复预算）先完成账本初始化并写出 `run.started` 与 `run.finished`（`status: "failed"`，`answer: ""`），不发模型请求。
- **部分写入**：进程被强杀时账本可能停在最后一条已写记录，没有 `run.finished`；消费方必须把缺失终态当成不完整 run，不能当成成功。
- **`--no-session`**：没有默认落点，保持现状。
- **v1 session**：不创建账本；不迁移。

### 7. 生命周期

- 账本与 session 同生共死是目标，但当前没有“删除 session”的命令；如果以后新增，必须同时删除 `metrics/<session-id>.jsonl`，否则会留下孤儿。
- 复制、备份、分享单个 `.jsonl` 会话文件时，账本不会自动跟随。这是有意的取舍：metrics 是辅助观测，不是对话的一部分；需要完整数据的场景用 `--metrics-out` 或显式打包 `metrics/`。
- 保留期与体积：按 session 自然分片，一个 session 的账本随其 run 数增长。暂不自动轮转；如果实测不可接受，再引入按 session 的保留策略。

## Alternatives considered

### 方案 A：保持现状（内存 + 显式 `--metrics-out`）

**优点**：零持久化成本、隐私默认关闭、不需要改 session、与 OTel 式遥测的 opt-in 一致；导出接口已经存在。

**缺点**：TUI 的 `/metrics` 在重启后永远为空；交互式使用无法做成本回看；数据只存在于调用方记得传参数的路径。

**为什么没选**：Cooper 需要“自己记得”，而不是把记忆责任交给每个调用方；但这是最保守的方案，如果近期只关心考试导出，可以继续用它。

**何时翻案**：如果 TUI 历史不是产品需求，且所有消费者都愿意显式传 `--metrics-out`。

### 方案 B：默认全局 `runs.jsonl`

**优点**：一个文件，`tail` / `jq` 即可分析；不依赖 session；TUI、Desktop、headless 一致；不需要改 session schema；`--no-session` 也能落盘。

**缺点**：第二份真相；多进程追加需要锁或原子追加，session 的独占写入者不再覆盖它；保留期、轮转、隐私、备份规则要重复一遍；session 删除或复制不带账本；run 与 session 只靠 ID 关联；无限增长。

**为什么没选**：per-session 账本已经利用 session 的独占写入者，不需要为全局文件再造一套锁和保留规则；而且它天然按 session 分片，删除和归档的边界更清楚。

**何时翻案**：如果跨 session 的全局分析成为一等需求，或 metrics 必须比 session 活得更久；那时更适合离线 ETL 或专用存储，而不是运行时默认写全局文件。

### 方案 C：写进 session 的 `run-end`

**优点**：只有一个文件；metrics 与 run 终态原子地在一起；不需要额外的目录和生命周期管理。

**缺点**：会撞上现有的恢复逻辑。加载时，最终 assistant 记录会先被推导成一条 `observed` 的 `run-end`；如果后面再出现显式 `run-end`，`observe()` 会因为“已有终态”返回 false，`skipped` 加一，整个 session 被标成 `damaged`。旧读取器无法修改，所以新 session 在旧版本上会被当成损坏。要修只能改加载器并处理 observed→explicit 的覆盖，同时补一整套恢复测试；更重的版本还要提升 session 版本，让旧客户端直接拒绝。

**为什么没选**：为了把 metrics 放进对话文件而改动恢复语义，风险和收益不成比例；账本只是辅助观测，不应该有资格让 session 变成 damaged。

**何时翻案**：如果将来因为别的原因把 session 升到 v3，并愿意重做恢复路径，可以把 metrics 折进终态记录，消除旁路文件。

### 方案 D：每条 assistant 消息记 usage（参照实现的做法）

**优点**：每条请求的原始事实，粒度最细；不需要在 run 结束写额外记录；恢复后可按消息重建；与 Claude Code 的 transcript 形状一致。

**缺点**：要改消息或 meta schema；`checkpoint` 只存 `messages` / `ui`，压缩后有效历史里会丢失 usage，除非同时扩展 checkpoint；reviewer 与 compaction 调用不是消息；每条记录变大；旧读取器需要忽略新字段。

**为什么没选**：per-session 账本已经保留逐请求、逐工具的完整记录，且不需要动 checkpoint；把 usage 挂到消息上反而会把“对话”和“观测”绑在一起。

**何时翻案**：如果要做逐请求的压缩前后分析，或需要跨 run 的请求级查询，并且愿意扩展 checkpoint，message meta 是更贴近参照实现的形状。

### 方案 E：SQLite 或数据库

**优点**：可查询、可索引、可聚合、便于保留期与仪表盘；跨 session 分析容易。

**缺点**：新依赖、迁移、跨进程锁、打包与备份；对当前的体量和 append-only 语义是过度设计；与 session 的 JSONL 模型分叉。

**为什么没选**：当前只需要“写下并读回最近一次”，JSONL + session 已足够；等到需要跨 session 查询时再引入。

**何时翻案**：当 run 数据成为一等分析数据集，或需要并发写入与复杂查询。

### 方案 F：Cooper 按价格表计算成本

**优点**：一个可以直接展示的金额；不依赖 provider 返回；跨 provider 可比较。

**缺点**：单价未知且会变；自定义平台、转售、BYOK、credits、缓存折扣、阶梯价都会让表失真；维护成本高；错误的金额比没有金额更糟。

**为什么没选**：用户明确不需要，且它违反“只记录事实”的原则；计费是服务方的职责。

**何时翻案**：只在独立的、用户自填价格的离线工具里考虑，不进入运行时，也不作为账本字段。

### 方案 G：考试机定义格式，Cooper 适配

**优点**：考试机拿到完全贴合的形状。

**缺点**：Cooper 的运行时和 schema 被外部消费者绑定；考试机一改，Cooper 就要跟着改；多个消费者时无法同时满足。

**为什么没选**：考试机已经愿意跟着仓库改；Cooper 提供通用导出和文档化行为，转换留在考试机。

**何时翻案**：如果出现正式的、多方的外部契约，先定义版本化的公共 API，而不是把内部形状直接暴露。

## Consequences

**买到了**：

- 有 v2 session 的 TUI / headless run 结束后，`metrics/<session-id>.jsonl` 存在，最后一条是 `run.finished`；不传 `--metrics-out` 也有。
- 重启并 resume 该 session 后，`/metrics` 能显示最近一次 run 的 tokens、时延与计数，并标注来源是磁盘。
- 同一次 run 的默认账本与显式 `--metrics-out` 文件内容一致（`headless.test.ts` 固定）。
- `listSessions()` 不会把 `metrics/<session-id>.jsonl` 当成 session（`session.test.ts`）。
- session 文件格式不变；旧 session 加载不变；旧版本 Cooper 不会因为账本把新 session 标成 damaged。
- 账本与导出都不含提示词、回答、工具输入输出、密钥、grant。
- `--no-session` 不产生账本；`/metrics` 仍然是内存态。
- 默认 sink 写失败只告警，不改变 run 结果；`--metrics-out` 失败仍退出 1。
- 不为成本修改 provider 请求；没有返回成本时字段缺失；OpenRouter 类 fixture 只记录 `amount` / `unit` / `source`，不求和。

**付出了**：

- **两个文件的生命周期**：session 与账本可能不一致，尤其是手动删除、复制、备份。当前没有删除命令，但未来必须有成对清理；否则会留下孤儿文件。
- **默认 sink 的写入失败**：磁盘满、权限、并发删除都可能发生。失败只告警意味着用户可能不知道数据没落盘；需要在 `/status` 或一次性的 stderr 提示里明确说明，而不是只写一行日志。
- **体积**：账本是完整 JSONL，包含逐请求、逐工具明细；长 session 会持续增长。按 session 分片缓解了全局膨胀，但没有自动轮转；如果实测不可接受，需要保留策略。
- **部分写入**：强杀会留下没有 `run.finished` 的账本；`/metrics` 和考试机都必须把它当成不完整 run，不能补 0 或猜一个终态。
- **成本字段的虚假确定性**：`cost` 可能是 credits、USD 或未知单位，且只覆盖部分请求。任何合计都可能误导；透传 + 来源/单位 + partial 标注是底线。
- **本方案可能错**：它把账本放在 session 旁边，优先级是“不碰对话与恢复”。如果未来需要跨 session 分析、`--no-session` 也要持久化、或考试机要求稳定 API，这个分层需要重做；届时优先考虑离线 ETL 或专用存储，而不是把更多职责塞进 session。

## Deferred

- OpenRouter 的 `usage.cost` 在流式最终 chunk 里是否总是存在，单位 credits 是否稳定；是否需要记录 `cost_details` / `is_byok`。
- LiteLLM 的响应头 `x-litellm-response-cost` 在流式下是否可用；当前适配器不读响应头。
- 其他自定义平台（OneAPI、New API、内部网关）的字段与单位。
- 是否需要在 `requestDetails` 之外保留 provider 的原始 usage 对象（可能帮助发现未知字段），还是只记录已确认字段。

## Testing

- `packages/core/test/metrics.test.ts`：cost 进入 `request.completed` / `reviewer.completed` / `context.compacted` 与 summary；缺失时不伪造。
- `packages/core/test/openai-compatible.test.ts`：响应体 `usage.cost` 规范化为 `ProviderCost`。
- `apps/cli/test/metrics-ledger.test.ts`：append/truncate 语义与 `readLastRunSummary`。
- `apps/cli/test/headless.test.ts`：默认 sink 与 `--metrics-out` 的组合、写失败不改 run 结果。
- `apps/cli/test/commands.test.ts`：`/metrics` 合计 vs 覆盖率展示。
- `packages/core/test/session.test.ts`：`sessionMetricsFile()` 路径推导。
