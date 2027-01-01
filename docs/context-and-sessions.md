# 上下文与会话

[源码文档](README.md)

这一页面向改动代码的读者：token 估算与预算数学、压缩的分组不变量、JSONL 持久化与恢复修复。配置字段的默认值见 [使用参考](../USAGE.md)。

## 输入预算

[`estimator.ts`](../packages/core/src/context/estimator.ts) 提供不依赖厂商 tokenizer 的字符启发式估算：CJK 每字符 1.1 token，其余每 3.6 字符 1 token（单一的「字符数 ÷ 4」会把中文低估 3–4 倍）。每条消息固定开销 4，assistant 的每个工具调用再加 8 加上参数文本；启发式中 continuation 只计未标 `stale` 的载荷（已 `stale` 的签名/thinking 在适配器 wire 投影时会被剥离，不再发送）。**默认输入预算优先使用适配器的 `estimateInputTokens()`**（`useProviderEstimate` 缺省或为 `true`，传 `false` 才强制用启发式）：Anthropic、Responses、Chat 三个适配器都按真实 wire 投影只统计符合重放条件的 continuation（不重复计算 `text`/`tool_use`）并额外计入工具结果图片的几何 token。Anthropic 与 Responses 的滚动 `historyAnchor` 哈希在 `stream` 与 `estimateInputTokens` 中都对图片 `data`/`image_url` 归一化为固定标记后再推进（纯文本项哈希不变），估算模式使用同构空图片块而不读磁盘附件，因此图片工具结果之后 assistant 的 thinking/reasoning 在锚点匹配时照常计入估算。`TUI /status`、手动 `/compact` 预检、主循环压缩和切模型预算因此共用同一套 wire 估算口径。

端点返回的输入用量会逐轮校准基线估算（基线取未乘校准系数的 `estimateInputTokens` 或启发式估值）：观测比值 = 实际输入 token（含 cache 桶）÷ 未校准基线，限制在 `[0.5, 1.5]`，首个样本直接采用，之后按 `0.7 × 旧 + 0.3 × 新` 加权，样本最多 50 个。请求展示/预算用的估算再乘同一个校准系数。Desktop（`Chat.calibrationState`）与 TUI（ref）在同一会话内跨多次 `runAgent`（含 Continue）保留该系数，模型 ID 变化时自动重置；headless 单次运行内使用局部校准。

[`window.ts`](../packages/core/src/context/window.ts) 用**有序正则表**推断模型窗口，首个命中即生效；全部不命中按 200,000 tokens 并标记 `assumed`（`/status` 会显示 `(assumed)`）。这张表是启发式而非承诺：高估可以靠端点拒绝后的重试存活，低估只会让压缩更早发生。

[`contextInputBudget()`](../packages/core/src/context/budget.ts) 的确切公式：

```
heuristic = min(reserveOutputTokens, floor(window * 0.25))
budget    = max(1, window - max(heuristic, maxOutputTokens ?? 0))
limit     = floor(budget * 0.92)
```

输出预留默认 16,384，但最多占总窗口的 25%；`context.maxOutputTokens` 与预留取较大者作为扣除项；结果至少 1 token。两个分母不要混淆：`/status` 的占用百分比以**总窗口**为分母，压缩阈值与 `limit` 以**可用输入预算**为分母。

`context.maxOutputTokens` 的来源在 [`host/src/config.ts`](../packages/host/src/config.ts) 的 `selectModelTier` 中解析：实验分支（`experimental = configured || selected !== null` 为真，含配置了档位后的分支与 `tierFallback`）取 `base.maxOutputTokens` 保持不变；**非实验非档位 `anthropic-messages`**（`experimental === false`，即未配置 `modelTiers`/`defaultTier` 且 `tier` 为 `null`，`createProvider` 不传 `modelOptions`，线上 `max_tokens` 取构造器 `maxTokens`）在预算侧把 `context.maxOutputTokens` 设为 **`min(wire max_tokens, floor(window × 0.25))`**（由 `nonTierBudgetMaxOutput(window) = min(tiers?.fallback.maxOutputTokens ?? config.maxOutputTokens, floor(window*0.25))` 给出；wire `max_tokens` 默认 **64,000**，或用户显式顶层 `maxOutputTokens`，wire 与 `modelSelection.maxOutputTokens` 本身不变）。`snapshotOnly` 在 `base.maxOutputTokens` 缺省时对 Anthropic 也回退到这个 25% 封顶预算值（显式 `base.maxOutputTokens` 仍优先），非 Anthropic 的 `context.maxOutputTokens` 缺省回退仍为 `undefined`。

为什么只做这层 **host 非档位预算专用 25% 封顶**而不改 core `contextInputBudget`：core 公式只对 `heuristic` 做 `floor(window × 0.25)` 封顶，`max(heuristic, maxOutputTokens)` 不给 `maxOutputTokens` 封顶。若把原始 64,000 直接塞进非档位 `context.maxOutputTokens` 而不封顶，`32,768` 等小窗口的 `budget` 会被 `Math.max(1, ...)` 夹成 **1**、`inputLimit` 变 **0**，导致丢组砍空、`needsResumeBudgetCheck` 恒真以及 `compactForModel`（`requireFit`）必抛 `limit 0`；反之若在 core 全局给 `maxOutputTokens` 加 25% 封顶，又会误改实验/档位分支（例如 128,000 窗口、`maxOutputTokens: 64,000` 的档位 `inputLimit` 会从 58,880 错升到 88,320，而 wire 仍发 64,000）。因此只在 host 非档位预算字段做 25% **软封顶**（不调用 `validateWindow` 对小窗口抛错阻断加载）。非实验非档位 Anthropic 的扣除项为 `max(min(reserveOutputTokens, floor(window*0.25)), min(max_tokens, floor(window*0.25)))`（显式 `context.reserveOutputTokens` 的 25% 内启发式值更大时仍优先）。具体数值（默认 `reserveOutputTokens` 除注明外）：

- `window: 200,000`：预算 `maxOutputTokens = min(64,000, 50,000) = 50,000`，扣除 `max(16,384, 50,000) = 50,000` → `budget = 150,000`、`inputLimit`（及主循环硬限 token 值）`floor(150,000 × 0.92)` = **`138,000`**（旧行为只扣 16,384 得 168,926）；wire `max_tokens` 仍发 64,000。
- `window: 1,048,576`（25% 封顶 262,144 > 64,000）：完整扣 64,000 → `budget = 984,576`、`inputLimit` = **`905,809`**。
- 小窗口不塌缩：`window: 32,768` → cap 8,192、`budget` 24,576、`inputLimit` **`22,609`**（与未改前 `origin/main` 公式完全一致，`needsResumeBudgetCheck` 对旧快照不误报）；`window: 65,536` → cap 16,384、`budget` 49,152、`inputLimit` **`45,219`**；`window: 42,460` 且显式 `reserveOutputTokens: 8,192` → cap 10,615、`budget` 31,845、`inputLimit` **`29,297`**。

非档位 `openai-chat` 的 `context.maxOutputTokens` 仍保持 `undefined`（`provider.ts` 用它门控非档位 `modelOptions`，若填值会在线上多发送 `max_completion_tokens`），非档位 `openai-responses` 预算语义本次也不改——**该对齐只改预算预留，不改变任何协议的 wire 请求体**。

## 压缩

[`prepareContext()`](../packages/core/src/context/budget.ts) 在副本上尝试压缩，只有至少一步确实让估算变小才提交；先便宜后昂贵，逐级降级：

| 阈值（占可用预算） | 动作 |
| --- | --- |
| `pruneAt`（默认 65%） | 把较早的工具输出原位替换为存根。`keepRecent` 依次取 `[keepRecentToolResults, 4, 2]`，某一档没有可剪结果（`pruned === 0`）时**继续降档**而不是 `break`；只 stub 长于 1,000 字符的结果，stub 不省则跳过。相邻 prune 动作合并为一条记录 |
| `summarizeAt`（默认 80%） | 在 `summarizer !== null` 且摘要熔断未暂停时分块摘要较早的完整消息组。保留量为 `max(1024, 目标 − 1200)`，目标是可用预算的 45%；前缀不足 2,400 token 时跳过。摘要异常、超时、空文本、半截输出或「不回本」都**不阻塞请求**，也不在此区间触发丢组 |
| `hardLimit`（默认 92%，或 `force`） | 先把末尾一组非 tool 消息之后的未决工具结果按 `minChars: 0` 尝试 stub（`reclaimed <= 0` 的仍跳过），仍超再从最旧的完整组开始删除：普通模式降到 `summarizeLimit`（默认 80%）即停，`force` 模式降到 `targetAfterSummary`（默认 45% 的目标预算）才停；若本步删了组但估算没变小则只回滚本步，保留前面已成功的 prune/摘要 |

不变量：

- 开头的连续 system 块永不压缩；最新一组即使超预算也保留。
- [`groupMessages()`](../packages/core/src/context/groups.ts) 把 assistant 工具调用与其全部结果视为原子组，压缩只能发生在组边界，工具结果只 stub 不删除——协议要求每个调用都有结果。显式 Skill 通知与其附带的用户请求也成一组。
- **没有 active-tool-round 前缀锁**：`Provider` 不提供 `protectedToolHistoryLength()`，压缩从不因处于工具轮而冻结 `latest` 之前的全部历史，也不因本地估算超过 `hardLimit` 在主循环里抛错拒发。前缀编辑后受影响的 thinking 由适配器在 **wire 投影**时剥掉（`stale` 或 `historyAnchor` 不匹配），`tool_use` 与 `tool_result` 配对保持不变。
- 摘要替换成一条带固定前缀的 user 消息，预算 1,200 token，分块 token 上限默认取 `min(60_000, max(8_000, 可用预算 × 0.5))`；`chunkMessages` 按**渲染后文本**（`renderMessage` 截断后、不含 continuation）估算分块，不再按含 continuation 的原始全文切块。当指定了独立 `summarizer`（辅助任务槽位）且其目标模型 `contextWindow` 小于当前主窗口时，`chunkTokens` 上限改按目标模型窗口输入预算（`targetBudget × 0.8`，上下限保护）收窄。**多块摘要合并（fold）不经 `renderMessage` 的 1,200 字符截断**：直接拼接完整 `PART i` partial，输入超过 `chunkTokens` 预算时按预算分批折叠直到剩 1 份（任何 partial 都不会被截掉后半段或丢失），保证 fold 请求大小有界。摘要必须收到 `done` 且 `finishReason` 不是 `length` / `max_tokens` / `model_context_window_exceeded` / `content_filter` / `refusal` / `pause_turn`，且文本非空才算成功；流未发 `done` 即结束视为失败。用户取消（abort）不被摘要 `catch` 吞掉，直接向上传播。摘要成功提交时，各分块与最终合并请求的 usage 会汇总到该 `summarize` 动作并携带实际摘要 `model`；失败或回滚的摘要不报告 usage。
- **摘要熔断**：`runAgentLoop` 每次运行维护一个 `summaryCircuit`（`failures` / `paused`）。每次摘要抛错、空文本或「不回本」计 1 次失败，成功提交摘要则清零；连续累计达 **3** 次后 `paused = true`，本次运行后续 `prepareContext` 调用跳过模型摘要，但**本地 prune、超 hard limit 的组丢弃和正常主请求照常执行**。传入 `summarizer: null` 时同样跳过模型摘要，只做本地剪枝与超 hard limit 的本地兜底。
- 删除的组会留下一条占位 user 消息，提示模型重新读文件或重跑命令。
- 最新的权限模式通知必须存活：被摘要或删除带走时原样重挂，保证模式始终对模型可见。
- 有动作时调用 [`invalidatePrefixContinuations()`](../packages/core/src/provider/continuation.ts)，把依赖被编辑前缀的非 `message` 续传标记为 `stale`（payload 保留用于可见块投影，适配器过滤其 thinking），见 [模型协议与档位](providers.md)。
- **`requireFit` 显式预算收敛**：只有显式传 `requireFit: true`（如切模型/恢复会话预算预检 `compactForModel()`）时，最终估算仍高于 `hardLimit` 才抛 `Context exceeds the configured limit (...)`，且不改动调用方的原始 `messages`。默认 `requireFit` 为 false 时，即使压缩后仍高于内部 `hardLimit` 也提交已取得的缩减并返回动作，把请求交给模型端点裁决。

端点返回上下文/窗口溢出错误（HTTP 413、`code: "context_length_exceeded"`、`prompt is too long`、明确的 context length/window `exceeded`/`reached` 或 `maximum context length/window`、`model_context_window_exceeded` 等；`429`、`code: "rate_limit_exceeded"`/`insufficient_quota`/`too_many_requests`、`per min`/`TPM`/`RPM`/每分钟每天速率限制与配额错误被明确排除；裸 `exceeds the maximum`、单独的 `context window` 字样或文档 URL 不判为溢出）时，[`runAgent()`](../packages/core/src/agent.ts) 在**可安全重试流**（未输出回答正文，且 `retryAfterReasoning` 允许）的前提下，在**候选副本**上以 `budgetOverride = floor(estimated / 2)`（`estimated` 为本次被拒请求的校准后估算）强制压缩，且**仅当压缩返回了动作并且压缩后的估算严格小于被拒时的估算**才提交回原历史、发出 `context-compacted` 事件并重发；每个模型轮次最多强制压缩重试一次。若不满足重试条件，原历史完全不变并抛出**原始 provider 错误**；重发后仍失败则抛出该次请求的 provider 错误（绝不替换为本地预算拒发错误），会话保持可回放，用户下一轮仍可继续发送或切换模型。

**每次提交的压缩只产生一个 `context-compacted` 聚合事件**：一次 `prepareContext` 即使返回多个 `ContextAction`（如 `prune` + `summarize` 或 `prune` + `truncate`），`runAgent`（常规循环压缩与溢出强制重试压缩两处）和 TUI 手动 `/compact` 都通过 `contextCompactedEvent(actions)` 只构造并发出 **1 个**事件；`prepareContext` 返回空动作或 `requireFit` 抛错不提交时不发事件。不同压缩阶段（例如常规循环压缩后紧接端点溢出触发的强制重试压缩）仍是独立阶段，各自发出自己的聚合事件、写自己的 checkpoint。事件形状向后兼容：保留 `action`、`before`、`after`、`model`、`usage`、`cost` 顶层字段并新增可选 `actions: ContextAction[]`（`runAgent` 与手动 `/compact` 始终写入完整已提交动作列表）——`before`/`after` 是本轮首动作前与末动作后的估算，`action` 在本轮有 `summarize` 时取 `"summarize"`、否则取最后一个提交动作，`model`/`usage`/`cost` 取自本轮唯一的摘要动作。自动压缩的 UI 提示随聚合事件每轮最多一次；TUI 手动 `/compact` 保留逐动作 `notice` 提示，但也只写一份 checkpoint。Desktop IPC 的 `context-compacted`（`action`/`before`/`after`）与 TUI/renderer 标签字段均不变。

## 持久化与恢复

[`session.ts`](../packages/core/src/session.ts) 把会话追加到 `~/.cooper/projects/<工作区标识>/sessions/<id>.jsonl`。工作区标识由路径规范化后派生（win32 先转小写），文件以 `0600` 创建；恢复时校验会话归属，跨工作区拒绝。

| 记录 | 作用 |
| --- | --- |
| `session` | 头部：版本、id、绝对工作区路径、初始模型、创建时间 |
| `message` | 用户、assistant、工具消息与宿主运行时通知；工具消息附带展示元数据与图片引用（v3） |
| `checkpoint` | 压缩或模型切换后的有效历史快照（不含 system）；`modelSelection` 中 `tier` 恒写 `null`，非空档位标签（`fast`/`pro`、旧档名或未来标签）写在可选 `tierId` 中（`tier: null` 省略 `tierId`） |
| `model-selection` | 生效的模型选择（同样以 `tier: null` + `tierId` 落盘，兼容旧二进制读取器） |
| `run-start` / `run-end` | durable（v2/v3）运行生命周期记录；`run-end` 含 `status`、`reason`、可选 `phase`、`source`（`observed`/`recovered`）及可选 `errorDetail`（脱敏单行错误摘要） |

写入规则：

- system 消息**从不存储**——恢复时按当前工作区重新生成，存下来的必然过期。
- 事件只有 `assistant-done`、`tool-end`、`context-compacted` 三类落盘（其中 `context-compacted` 落盘为 `checkpoint` 快照行）；文本增量和实时推理增量不单独落盘。完整 assistant 回合在 `assistant-done` 时把该次成功 attempt 的展示推理作为 `Message.displayReasoning` 字段随 assistant 消息写入（每次 attempt 起点清空缓冲，失败重试的半截思考不落盘）；checkpoint 直接保存消息对象数组，因此保留的尾部 assistant 消息自动带上 `displayReasoning`，被摘要/截断移除的消息连同其展示推理离开有效历史（原始 JSONL 行仍在 checkpoint 之前的审计段保留）。`displayReasoning` 只用于界面回放，适配器显式构造 wire 字段、绝不把它发给模型或计入 wire token。用户消息与模式通知由宿主在对应时机单独追加：Desktop 把尚未落盘的模式通知按追加顺序排在队列里，在持锁写入器完成 `recover()` 之后、本次用户或恢复消息之前逐条 `appendMessage` 写入，并从持久化消息序列重建非 system 上下文，绝不移动已落盘通知的位置；Desktop 也在每次 `send`/`continueTurn` 时写入当前 `modelSelection`（配置档位时）。权限模式没有可恢复的记录：会话只保存模型可见的 `<cooper-runtime>` 通知文本，加载时不据此选择模式；旧版的 `policy` 记录被忽略。**checkpoint 在每次提交的压缩之后写入一次**：`SessionWriter.recordEvent` 每收到一个 `context-compacted` 只调用一次 `appendCheckpoint`，因此同一轮 `prepareContext` 的多动作只写一份最终全量快照 checkpoint（`checkpoint.action` 仍是合法 `SessionAction`：`prune`/`summarize`/`truncate`），不再写多份内容完全相同的快照；模型切换改写历史时写 `model-switch` checkpoint。
- 加载从**最后一个 checkpoint** 起算，其后的消息再逐条回放；更早的记录只作审计。
- `loadSession` **不按 `prune`/`summarize`/`truncate` 动作重放压缩**，而是直接把最近 checkpoint 的完整 `messages` 数组作为有效历史起点——这正是合并事件后 resume 历史与实时压缩后发给模型的非 system 历史仍逐条相等的原因。运行指标同理按轮次合并：`RunMetricsCollector` 每收到一个 `context-compacted` 将 `compactions` 加 1（一轮一次，不再按动作数重复计数），`compactionDetails` 项与 `context.compacted` 记录保留 `action`/`before`/`after`/`saved`（净缩减 `before - after`）并附可选 `actions`（本轮步骤类型列表），摘要 `usage`/`tokens` 只计一次且不会丢失。详见 [运行指标](run-metrics.md)。
- 写入失败只报告一次 `session not saved`，不中断对话；例外是模型切换的 checkpoint 写失败会中止该次切换。
- **`run-end` 的可选 `errorDetail`（本地与运行异常落盘排障）**：`lifecycleRecordSchema` 的 `run-end` 分支声明 `errorDetail: z.string().optional()`，不新增记录类型、也不追加额外的 `run-end` 行（只在宿主原本就要写的那一条 `run-end` 上附加字段，`observe()` 终态唯一性不变）。Core `runAgent` 本身不写 JSONL，`run-end` 由宿主通过 `SessionWriter.endRun(status, reason, phase?, errorDetail?)` 写入：
  - **生成与脱敏规则**（`formatRunErrorDetail(error, apiKey)`，core `session-run.ts` 导出）：取 `error instanceof Error ? error.message : String(error)`；若 `apiKey` 非空，先把所有 `apiKey` 出现处替换为 `[redacted]`（先于截断执行，避免截断把密钥切断成半段明文）；再把连续 `\r`/`\n` 折叠为单个空格并 `trim` 成单行；最后按 Unicode code point 截断到最多 **`RUN_ERROR_DETAIL_MAX_CHARS = 500`** 个字符（不拆代理对）。`endRun` 落盘前也调用该函数做一次规范化，空串则不写字段。
  - **写入点与不变契约**：`status`、`reason`、`phase` 枚举值与判定规则完全不变（本地非 HTTP 异常在 `phase: "model"` 下仍记 `reason: "provider-error"`，只是现在附带 `errorDetail`）。Desktop 在 `apps/desktop/src/runtime.ts` 运行 `catch` 的 `failed` 分支传 `formatRunErrorDetail(error, chat.config.apiKey)`（因此 Desktop 无需 `MetricsLedger` 也能把错误正文写进会话 `.jsonl`）；TUI（`app.tsx`）与 headless（`headless.ts`）在各自 `catch` 中调用 `CliSessionRun.finish(true, error, config.apiKey)`，由 `finish` 传给 `endRun`。`stopped`、`limit-reached` 以及 `SessionWriter.recover()` 补写的 `interrupted`（`source: "recovered"`）`run-end` 不写 `errorDetail`；调用方未传 `errorDetail` 时行形状与旧版完全一致。
  - **兼容与模型隔离**：`run-end` 在 `admit()` 中只进入 `observe()` 更新 `runs[].end`，从不进入 `entries`/`LoadedSession.messages`，也不进 wire 请求。不含 `errorDetail` 的旧 `run-end` 行照常通过 `z.string().optional()` 解析；`run-end` 使用非 strict `z.object`，旧版本 Cooper 读取带 `errorDetail` 的行会自动剥离未知字段并通过 schema 校验，不会增加 `skippedRecords` 或触发证据降级（不会把工具恢复从 `not-started` 降级为 `unconfirmed`）。
- **会话版本 3**：新会话（CLI TUI/headless 与 Desktop）写 `version: 3`，语义与 v2 的持久运行日志一致，并允许工具消息带 `images` 引用。v1/v2 会话仍可读；v2 及更早的文件里出现 `images` 字段视为非法消息并计数，旧版 Cooper 遇到 version 3 会以「Unsupported session version」拒绝整个会话，而不是静默丢图。
- **图片附件**：工具消息只保存附件引用（id、媒体类型、字节数、宽高、名称）。master 按 SHA-256 存在 `~/.cooper/attachments/`，不可变、去重、不自动回收；上下文淘汰和压缩不会删除 master。图片估算按文件头宽高计入（每像素 1/750，下限 256、上限 8192 tokens），不按 base64 长度；`pruneToolOutputs` 把图片块替换为固定占位，`summarizeMessages` 只渲染 `[image: …]` 占位并保留纯文本检查点。恢复后生成请求时重新校验 master 摘要/格式/尺寸，缺失或不符明确报错。

恢复规则（完整决策与外部项目证据见 [前缀截断与合成补齐](../.agents/notes/implemented/simplification/2026-12-28-prefix-truncate-and-synthetic-tool-results.md)，硬规则 16）：

- **`loadSession()` 纯只读**，绝不改会话文件。按原始字节切 `\n` 行扫描：`session` 头之前的杂行忽略；**缺头部或版本不符是硬错误**（版本更新单独报 `Unsupported session version`），绝不静默恢复垃圾。
- **JSON 解析失败的行截断可读前缀（`integrity.cutTail`）**：header 找到后遇到第一条 `JSON.parse` 失败的行即停止扫描，记录字节起点 `startByte` 与原始文件大小 `fileBytes`（末尾无换行的残片记 `kind: "torn-tail"`，有换行的坏行记 `kind: "corrupt-line"`），坏点之后的记录不进入本次加载。**最后一行没有 `\n` 但 JSON 完整且通过校验时会正常保留**，下次追加由 writer 自动补换行。
- **完整 JSON 但 schema/接纳失败的记录跳过该条、继续读后面**（`skippedRecords` 计数，`cutTail` 不设）：包括未知 `type`、重复 `requestId`、非法 `meta`/lifecycle 行；旧 `policy` 行和重复 `session` 头按原样忽略不计数。`skippedRecords` 和 `cutTail` 都会触发证据降级：缺失结果的工具不能乐观判为未执行。
- [`repairEntries()`](../packages/core/src/session.ts) **不再删除不完整工具组**：所有完整落盘的 assistant `toolCalls` 都保留，按调用顺序补齐真实结果或合成的 `isError: true` 工具结果；只剔除找不到对应调用的孤儿工具结果。合成文案分两档：有明确证据未派发写「未执行，需要时再重试」（`ui.recovery = "not-started"`），已派发无结果或证据不足写「结果无法确认，不要假定成功或失败，先检查外部状态再决定重试」（`outcome-unknown` 或 `unconfirmed`）。`synthesizedIndices` 标记本次内存合成的行，桌面端在实时运行期间隐藏仍在执行/等待审批的临时占位行。
- 工具轮次在进程内怎样退出都不留半截工具组：[`runAgent()`](../packages/core/src/agent.ts) 为未作答的调用补写「未执行」结果，进程内历史始终可回放。被中断的运行发出 `tool-end` 事件（`recovery: "not-started"`）落盘；其他失败只补进程内历史，磁盘上的补齐交给会话写前恢复（见 [未答完的工具组](../.agents/notes/implemented/bug-fix/2026-12-22-close-interrupted-tool-group.md)）。
- 恢复视图过滤运行时通知与续传数据；摘要替换或组丢弃留下的占位 user 消息不当作真实用户发言展示——TUI 显示为截断的信息提示，Desktop 显示为可折叠的上下文提示卡片；实时压缩发生时 TUI 与 Desktop 都会插入压缩动作与 token 估算变化的提示。进程内授权只存在于运行中。历史展示推理只从 `Message.displayReasoning` 恢复：Desktop 投影为折叠的 `Think` 预览行（点击看全文，不读 continuation），TUI 在 `showReasoning: false` 时显示单行预览、为 `true` 时显示完整推理行。
- `--resume` 不恢复权限模式：一律从 `--mode`、`config.json` 的 `mode` 或默认 `ask` 开始；Auto 也不会隐式恢复，需要显式选择。
- 恢复后若档位变化导致预算不足：无头模式报告原因并以退出码 1 结束（不发请求、不改会话文件），TUI 与 Desktop 弹确认（Desktop 为主进程原生对话框）、用户确认且 `compactForModel` 压缩并写入带 `modelSelection` 的 `model-switch` checkpoint 成功后才提交切换；取消则留在原对话。Desktop 切换档位或经模型设置改模型超预算时也走同一确认压缩流程，配置写盘成功而会话 checkpoint 失败时当前对话保留旧模型并报明原因。
- **写前恢复只发生在 `SessionWriter.recover()`**：宿主取得写入权（v2/v3 为 SQLite 独占写锁）准备追加新回合或 Continue 时才调用；纯查看不写任何字节。没有 `cutTail`、没有待写补齐且没有未闭合 run 时 `recover()` 严格无操作。否则顺序固定为：校验当前文件大小仍等于 `cutTail.fileBytes` → 排他创建 `${file}.bak` 一次性备份原始字节（已存在不覆盖）→ `ftruncate` 物理截到 `startByte` 并 `fsync` → 写 `action: "recovery"` 的 checkpoint 固定配齐后的消息与平行 `ui` → 为未闭合 run 追加 `run-end`（`interrupted`、`source: "recovered"`）并清空 writer 的 `activeRun`。再次加载时合成结果与终态都已在日志里，`recover()` 幂等无写入。
- **三端共用同一动作规则，不强制只读核对回合**：CLI 的 `prepareCliSession(writer)` 要求写入权、调用 `recover()` 后返回干净视图和非阻塞 `notice`。TUI（`--resume`、`/resume`、每次提交前）和 headless（`--resume` 入口与 `runHeadless` 内部兜底）都走这一条路径；不再存在 `review`/`reviewed`/`blocked` 状态、`reviewOnly`/`reviewConfirmed`/`recoveryReadOnly` 运行，也不暂扣用户输入。合成结果里的警告文案加上当前权限模式的 `decide()`/审批作为副作用防线，headless 同样带合成结果正常续跑。界面恢复横幅/提示来自 Core 统一的 `formatSessionRecoveryNotice()`（Desktop 显示在独立的 `#recovery-banner`，TUI 显示为 info notice），不永久封禁会话；写锁被其他进程占用时桌面端只读打开并显示 `in-use`。旧日志中遗留的 `reviewOnly` 等字段只作兼容解析，不驱动行为。

### 会话标题 sidecar（`<id>.title.json`）

交互式 TUI 与 Desktop 支持实验性的首条消息模型标题和用户改名（顶层 `autoTitle` 默认 `true`，设为 `false` 关闭自动标题，重载后对新触发判断生效；headless `-p` 从不生成），决策与取舍见 [Experimental first-prompt session titles](../.agents/notes/implemented/feature/2026-12-31-experimental-session-title.md)。标题**从不写入会话 `.jsonl`**，而是存在同目录同 stem 的 `<id>.title.json`：

```json
{ "version": 1, "title": "修复登录页重定向", "source": "model", "updatedAt": "...", "model": "...", "usage": { ... }, "cost": { ... } }
```

- `source` 为 `"model"`、`"user"` 或 `"fallback"`；`model` 记录生成模型 ID；可选 `usage`/`cost` 记录该次标题模型调用的用量和费用（标题在 run 外异步执行，不进入任何 run 的 `requestDetails` 或 `run.finished.tokens`）。
- **为什么不用 `.jsonl` 记录或升 header version**：未知 `type` 记录会被 `admit()` 跳过并置 `evidenceDowngraded`，导致中断恢复本可判 `not-started` 的工具组降级为 `unconfirmed`；多版本安装与 `rollback` 下旧二进制无法安全忽略新记录类型。sidecar 不是 `.jsonl`，`listSessions` 与 `loadSession()` 完全忽略它：`.jsonl` 字节、`skippedRecords`、`evidenceDowngraded` 和 `not-started` 恢复证据零变化，`loadSession()` 依旧纯只读，也不争抢 `SessionWriter` 的排他写锁。
- 写入（core `writeSessionTitle`）：写前确认 `<id>.jsonl` 仍存在；非 `user` 写入遇到已有 `model`/`user` 标题不覆盖；写同目录随机 `.tmp`（`0600`、`fsync`）后再次复查 `.jsonl` 存在与当前 `source`（防止用户改名被迟到模型响应覆盖），再 `rename` 原子替换。读取（`readSessionTitle`）遇到不存在、半写或损坏 JSON 一律视为无标题并静默回退 `preview`，绝不抛错阻断会话列表。
- `SessionSummary` 同时包含 `preview`（首条非 runtime 用户消息截断，原字段不变）和 `title`（有效标题：sidecar 有效标题优先，缺失时回退 `preview`）。TUI `/sessions`、CLI `--sessions` 与 Desktop `sessions` 列表及窗口标题栏都展示 `title`；过滤无用户消息会话仍看 `preview !== "(no messages)"`。Desktop 收到 `session-title` 事件时原地更新标题栏与对应侧栏项；TUI 在仍处于该会话时追加一条 info 通知。
- 调度与兜底：首条非 runtime 非空用户消息落盘后立即后台调度（输入取首条用户消息前 4,000 字符），每条会话每个进程最多尝试一次（进程内 `scheduledTitleIds` 去重 + 已有 `model`/`user` sidecar 跳过）。模型、effort 与输出预算来自 `auxiliary.tasks.title` 槽位；请求超时 60 秒，失败/超时/空结果/不完整无正文一律保留 `preview` 不换模型重试，也不在后续用户消息上自动重试。退出进程/窗口时 abort 在途任务，未落盘则下次自然显示 `preview`。
- `/rename <title>`（TUI 与 Desktop 共用 `@cooper/host/commands` 注册）：同样的单行规范化与 120 UTF-8 字节上限，写 `source: "user"` 永久钉住标题并中止该会话在途自动标题；空标题报用法错误，无已落盘 `.jsonl`（`--no-session` 或尚未发首条消息的新会话）报不可用且不创建孤儿 sidecar。手动删掉 `.jsonl` 留下的孤儿 `.title.json` 不会出现在 `listSessions` 中。

相关测试：[估算](../packages/core/test/estimator.test.ts)、[分组](../packages/core/test/groups.test.ts)、[压缩与预算](../packages/core/test/context.test.ts)、[摘要分块与合并](../packages/core/test/summarize.test.ts)、[会话与恢复](../packages/core/test/session.test.ts)、[完整性截断与恢复](../packages/core/test/session-integrity.test.ts)、[会话标题 sidecar](../packages/core/test/session-title.test.ts)、[辅助模型路由与标题生成](../apps/cli/test/auxiliary-routing.test.ts)、[图片附件与工具图片](../packages/core/test/images.test.ts)、[恢复视图](../apps/cli/test/session-view.test.ts)、[启动模式](../apps/cli/test/args.test.ts)、[无头存档往返](../apps/cli/test/headless.test.ts)。
