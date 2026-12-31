# Agent Note: Context Compaction Livelock and Wire-Aligned Budget Fix

Status: implemented

## Problem

内部版 `0.2.1-alpha.1+internal.20261231.1`（构建 `20261231.1`，`build.json` 记录 `commit = 43e1097`、`dirty = true`）的桌面会话 `~/.cooper-internal/projects/d-projects-cooper-0d4ba1d8/sessions/20261230-210304-58b95b.jsonl`（模型 `k3.2-flash`、`anthropic-messages`、端点 `https://api.kimi.com/coding/`、`context.window = 1,048,576`、无模型档位）在两次 `Continue` 时分别在 **38 ms** 和 **39 ms** 内以 `status = "failed"`、`reason = "provider-error"`、`phase = "model"` 结束，没有产生新 assistant 消息或 checkpoint。本地用真实 `loadSession` 与 `prepareContext` 离线重放在约 32 ms 内复现出本地抛错：

```text
Context exceeds the configured limit (994824 estimated tokens, limit 949616).
The active tool round requires its original history.
```

根因是四个机制咬合成了没有出口的本地死锁，外加两个独立的摘要实现缺陷：

1. **启发式估算把不再上 wire 的续传块与重复的可见块算了两遍**：`estimateMessageTokens` 对任何 `continuation` 都把整份 `JSON.stringify(continuation.payload)` 加到 `content` 与 `toolCalls` 之上。04:36 压缩 checkpoint 中保留的 97 条 `continuation` 已全部 `stale: true`（适配器在线上会把它们的 `thinking` 剥掉，永不发送），却仍被计入约 32.8 万估算 token；`payload.content` 里的 `text` 和 `tool_use.input` 又与 `message.content` / `toolCalls` 重复计入。用落盘 `historyAnchor` 链（83 条非 stale continuation 两两链 82/82 匹配，证明线上确实重放 thinking）锚定真实 wire 后，按同一 `estimateTextTokens` 口径估算真实 wire 约为 **597,998** tokens（占 1M 窗口约 57%），而 `prepareContext` 在 `ratio = 1` 下算出 **994,824**。
2. **非档位模式弃用适配器的 wire 估算**：Desktop、TUI、headless 都把 `useProviderEstimate` 设为 `Boolean(modelSelection?.tier)`，普通单模型（`tier: null`）永远用上面的启发式；而恢复/切档预检 `modelBudget` 却优先用 `estimateInputTokens`，口径分裂。
3. **`protectedToolHistoryLength` 把“保护开放工具轮”放大成锁死全部前缀**：`AnthropicProvider.protectedToolHistoryLength` 不核对 `historyAnchor` 是否等于当前请求滚动哈希，遇到非 assistant 消息一律跳过（跨过了真实 user 消息和 `runtime: "recovery"` 通知），返回 `latest + 1`（现场为 951/969）。`budget.ts` 令 `canEditPrefix = false` 后禁用第 1、2、3 步全部剪枝、摘要和丢组，只允许 stub `latest + 1` 之后的尾部工具结果——现场那批结果是 42–56 字符的 `edit` 成功回执，套存根模板反而更长（`reclaimed <= 0`），全部跳过。`calibration` 又是 `runAgentLoop` 局部变量，每次 `Continue` 新建 `runAgent` 都重置为 `ratio = 1`，而 turn 1 的 `compact()` 在联网前、`try` 之外执行，本地抛错根本进不了 `isContextLengthError` 重试。端点真报 context overflow 时也只用 `estimated / 2` 折半预算，不检查压缩后是否真的变小。
4. **摘要器自身存在数据丢失与残缺接受**：多 chunk 合并时把全部 partial 拼进一条 `user` 消息再交给 `renderMessage`，被 `MAX_MESSAGE_CHARS = 1_200` 截断，导致 fold 模型只收到 PART 1 的前约 1,200 字符，PART 2..N 全部静默丢失；`chunkMessages` 按含 continuation 的原始全文切块而 `renderMessage` 只发截断文本，切出远多于实际需要的块；`summarizeChunk` 不检查是否收到 `done`、不检查 `finishReason`，半截摘要会被当成功替换前缀。

## Decision

核心原则改为：**主动压缩由真实 wire 估算引导；模型摘要失败与本地估算都不阻塞发送；只有端点真实反馈的上下文溢出才触发有界、要求严格缩减的强制压缩重试；任何压缩都不拆散工具调用与结果配对。**

本 Note 的取代与归属边界（已做 owner 清扫）：

- **部分取代** [`2026-11-12-reasoning-continuation-replay.md`](../architecture/2026-11-12-reasoning-continuation-replay.md)：只取代其中「`protectedToolHistoryLength` 保护活跃签名工具轮前缀、压缩延后到工具轮结束并在超限时本地报错」和「把 continuation payload 全额计入 `estimateMessageTokens`」两点；该 Note 的 continuation 归属（protocol + endpoint + model）、`messageAnchor`/`historyAnchor` 校验、`displayReasoning` 与协议续传分离（硬规则 15/16）仍然有效并继续由它所有。
- **部分取代** [`2026-12-31-auxiliary-task-model-routing.md`](../architecture/2026-12-31-auxiliary-task-model-routing.md)：只把 `summary` 失败/超时的本地兜底从「本地丢组截断」改为「跳过本次模型摘要 + 本地无模型剪枝 + 摘要熔断，低于硬限不丢组」，以及 `summarizer: null` 对应「跳过模型摘要走本地剪枝/硬限内本地兜底」；该 Note 的任务槽位解析、参数隔离、缓存与账本归属决策保持不变。
- 同步改写 [`AGENTS.md`](../../../../AGENTS.md) 硬规则 **12**（保留编号 12），删除旧版「摘要不可用时本地截断丢组兜底」「active tool round 超硬限本地报错拒发」，显式写入本决策。其他硬规则编号不变。

具体机制：

### 输入预算与校准（`estimator.ts`、各适配器、`agent.ts`）

- `prepareContext()` 与 `runAgent` 的 `model-attempt` 估算默认使用 `provider.estimateInputTokens`（`useProviderEstimate !== false` 时优先；传 `false` 强制核心启发式）。`context.enabled = false`（`context.compact: false`）在正常循环下直接返回 `[]`、不压缩也不抛错（与 `useProviderEstimate` 取值无关）；关闭自动压缩时的硬预算收敛只由 `requireFit: true` 触发，不再借用 `useProviderEstimate` 兼任切换检查标记。
- 三个内置适配器的 `estimateInputTokens` 都在不含 base64 的 wire 形状上补加 `estimateMessageImageTokens(request.messages)`，修掉 Anthropic / Responses 漏算图片几何 token 的问题。Anthropic 与 Responses 的滚动 `historyAnchor` 在两种模式下都对图片 `data`/`image_url` 归一化为固定标记后再哈希（纯文本消息哈希不变），估算模式生成同构空图片块而不读磁盘附件、不注入 `"not sent"` 占位文字——修掉了初版用字符串占位推进哈希导致**图片工具结果之后所有 thinking/reasoning 在估算里被误判 anchor 失配剥除**的低估问题（PR #83 评审发现）。存量带图会话升级后首轮旧锚点若失配，按既有安全分支剥除 thinking 重放，随后新产生的锚点即与新规则一致。
- 核心启发式兜底跳过 `continuation.stale === true` 的载荷。`invalidatePrefixContinuations()` 仍保留 payload 供 `toAnthropicMessages` 投影可见块、只剥 thinking；持久化 `Message.continuation` 的规则不变。
- `runAgent` 把**未校准基线估算**（`baseEstimated`：`estimateInputTokens` 或不含校准的启发式）传给 `updateCalibration`，修掉把已乘 `ratio` 的 `estimated` 再次当分母导致收敛到 `√R` 的错误；`updateCalibration` 的加权公式本身不变。
- `RunAgentOptions.calibrationState` 允许宿主在同一会话内跨 `runAgent` 共享校准结果；当 `model` 与 holder 中记录的不同时自动重置为 `INITIAL_CALIBRATION`。Desktop 挂在 `Chat.calibrationState` 上，TUI 用 ref 持有。

### `prepareContext()` 状态机（`budget.ts`）

- 从 `Provider` 接口和 `AnthropicProvider` 中**删除 `protectedToolHistoryLength`**，删除 `canEditPrefix` 门控与前缀锁分支。
- **第 1 步（`pruneAt`）**：`keepRecent` 依次取 `[keepRecentToolResults, 4, 2]`；某一档 `pruned === 0` 改为 `continue` 继续降档，不再 `break` 卡死。相邻多次 `prune` 动作合并成一条 `ContextAction`（`before` 取首次、`after` 取末次），减少无意义重复动作。
- **第 2 步（`summarizeAt`）**：仅在 `summarizer !== null` 且未熔断时执行；失败/空文本/半截摘要或 `after >= before`「不回本」都还原前缀并计一次熔断失败（包括替换后 `estimate()` 自身抛错时也显式回滚已插入的 replacement，不把未记账摘要混进后续提交），**不触发丢组**。成功提交摘要后熔断计数清零。用户 `signal` 中止时在 `catch` 内先 `throwIfAborted()`，不被吞掉。`summaryCircuit`（默认由 `runAgentLoop` 每次运行持有一个实例）在连续 3 次失败后 `paused = true`，本次运行后续调用跳过模型摘要但照常本地剪枝和发请求。
- **硬限预剪与第 3 步组丢弃（`force || current > hardLimit`）**：先在 `current > hardLimit` 时对最后一个非 tool 消息之后的工具结果尝试 `minChars: 0` 的 stub（`pruneToolOutputs` 自身仍保证 `reclaimed > 0` 才替换）。组丢弃仍在组边界进行并保留最新组；**普通模式目标为 `min(hardLimit, summarizeLimit)`（默认约 80%）而不是 45%**，只有 `force: true`（手动 `/compact` 或 overflow 强制压缩）才用 `targetAfterSummary`（默认 45%）。本步「删了但没变小」只回滚本步快照，不撤销第 1、2 步已取得的缩减。
- **默认不本地拒发（`requireFit` 默认 `false`）**：最终估算即使仍高于 `hardLimit`，只要产生了至少一个缩减动作就提交这些改进并返回动作，`runAgent` 照常向端点发请求。最新用户消息文本不被原地截断，最新组与最新权限模式通知保留；提交时照常调用 `invalidatePrefixContinuations()` 标记非 `message` 续传为 `stale`。
- **`requireFit: true` 用于显式预算收敛**：`compactForModel()`（切模型/恢复会话超预算确认压缩）传 `requireFit: true`，仍超限时抛 `Context exceeds the configured limit (...)` 且不改动原始历史。

### 真实端点溢出恢复与错误识别（`agent.ts`）

- `isContextLengthError` 覆盖 HTTP `413`、`code: "context_length_exceeded"`、`payload too large`、`request entity too large`、明确的 context length/window `exceeded`/`reached`、`maximum context length/window`、输入过长与 `model_context_window_exceeded` 等；正向匹配刻意收窄为明确超限短语，不再匹配裸 `exceeds the maximum`（避免 `max_tokens exceeds the maximum allowed value` 参数 400 触发破坏性砍历史写 checkpoint）或单独 `context window` / `context-windows` URL。排除项先查 `status === 429` 与 `code`/`error.code` 的 `rate_limit_exceeded` / `insufficient_quota` / `too_many_requests`（覆盖 Responses SSE `response.failed` 无 HTTP `status` 的情况），再查限流文案（含 `per min`、`per sec`、`TPM`/`RPM`、按天/小时限制与 `insufficient_quota`）。
- 捕获到上下文溢出且流可安全重试（未输出正文，`canRetryStream` 成立）时：在**候选副本**（浅拷贝 Message 并克隆其 `continuation`，避免 `invalidatePrefixContinuations` 原地改共享对象）上以 `budgetOverride = floor(estimated / 2)` 调 `prepareContext`；**仅当 `actions.length > 0` 且压缩后的同口径估算 `afterEstimated < estimated` 才提交回 `messages`、发出 `context-compacted` 事件并重发**（`retried` 保证每轮最多一次）。不满足条件时原历史完全不变并抛原始 `error`；若重发后再次失败，抛出该次请求的 provider 错误，绝不抛本地压缩/预算拒发错误，会话不被锁死。

### 摘要请求自身完整性（`summarize.ts`）

- `chunkMessages` 改为按 `renderMessage` 实际输出的渲染文本用 `estimateTextTokens` 估算组大小，切块仍只在 `groupMessages()` 边界。
- 抽出 `summarizeTranscript`（直接拼 `<transcript>`，不经过逐消息 `renderMessage` 截断）。多块结果的 fold 由 `foldPartials` 把完整 partial 直接组成 `PART i:\n...` 批次发送，单批估算输入预算取 `max(2_000, chunkTokens ?? 60_000)`；单批 partial 过大导致预算切分无法减少批数时退化为两两配对，保证每轮批数严格下降、任意 partial 都完整到达 fold 模型。
- `summarizeTranscript` 必须收到 `done` 事件，且 `finishReason` 不属于 `length` / `max_tokens` / `model_context_window_exceeded` / `content_filter` / `refusal` / `pause_turn`（Anthropic 拒答与暂停回合不作为有效摘要），且文本非空；流无 `done` 结束同样抛错。失败仍由 `prepareContext` 的非阻塞回退接管。

## Alternatives considered

本节的替代方案均在本次调查中实际对照代码或外部一手源码评估过，未虚构辩论。

**保留 Rule 12 原框架，只修估算和 `useProviderEstimate` 开关。** 评估后否决：这能解决本次 99.5 万假超限（真实 wire 约 60 万），但只要真实 wire 接近窗口硬限且又处于被标为 protected 的工具循环，旧「active tool round 超 hardLimit 本地抛错且不改历史」仍会造成永久 Continue 死锁；且旧「摘要失败本地丢组」一旦触发会一路删到 45% 目标，信息损失过重。因此连规则一起显式修改。

**保留 `protectedToolHistoryLength`，只补 `state.historyAnchor === 当前 historyHash` 校验。** 评估后否决：现场这 83 条非 stale continuation 的 `historyAnchor` 链本身就是完好（82/82 匹配）的，加上该校验后它照样返回 `latest + 1 = 951` 锁死前缀。而且 Anthropic 官方 [Prefix checks on thinking blocks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)（2026-12-31 查阅）写明 prefix check 只运行在 Claude Fable 5.1/5.2、Mythos 5.1/5.2、Opus 5.5、Sonnet 5.5、Haiku 5.5 上（Claude Opus 5 等其他模型不运行），失配也可由 `prefix_mismatch_behavior: "drop_block"` 由 API 丢弃块继续；同次查阅的 [Change tools or instructions](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/change-tools-or-instructions) 明确指引「自行摘要或裁剪旧轮后去掉被保留轮次的 thinking，或发送 `drop_block`」，以及「thinking 可去掉最老、最新或全部，唯独不能留中间空洞」。官方从未要求为保护 thinking 而锁死会话。Kimi 官方 [Messages API](https://platform.kimi.com/docs/api/messages) 与[思考模型指南](https://platform.kimi.com/docs/guide/use-thinking-models)（2026-12-31 查阅）只要求 thinking（含 signature）原样回传以维持 Preserved Thinking，未声明此类全前缀字节哈希绑定；我们未对 Kimi 端点做改前缀重放活体实验，但由于 Cooper 的 wire 投影在 `stale`/失配时本来就会剥除 thinking（不发送可疑签名块），因此无论端点是否校验签名，放弃前缀锁在发送侧都是安全的。

**把本地兜底改成摘要失败后做更细粒度的本地组截断（仍落在 80%–92% 区间）。** 否决：那正是旧 Rule 12 把「截断」当无害兜底的做法。参考 DSH（`deepseek-ai/deepseek-harness` commit `a27af8b2726eccfcbdbffc1c79b5100248bb81bc`）`packages/compaction/compaction-basic/src/index.ts`（本次直接打开的源码）：其 `pre-step` 压力压缩失败仅记警告后 `next()` 继续本轮，并配 `maxPressureFailures`（默认 3）熔断暂停自动压力压缩；只有 `request-finish` 收到端点 `CONTEXT_WINDOW_EXCEEDED` 时才先做无模型 `toolResultPruner.pruneSession`、以 `surface.replaceGeneration` 是否变化作为可重试依据（`packages/compaction/compaction-basic/src/region.ts` 的 `maxSummaryOmissions` 省略逻辑也只省略「给摘要模型的输入」而不从 surface 丢弃未摘要覆盖节点）。这证明了「日常压力失败不删历史、超限恢复先无模型缩减且要求有实际变化」比 45% 丢组更稳。代价：压力压缩失败后可能多发一次被服务端拒绝的请求，但换来会话不死锁、不误删。

**完全照搬外部某一家的摘要失败策略。** 对照后未整家照搬，因各家有明显自身代价（均基于直接打开的源码）：
- OpenCode（`anomalyco/opencode` commit `297d9085528df3bc308ac8ab2a33799e37336ab7`）：`packages/core/src/session/compaction.ts` 把摘要多级降采样只作用于摘要请求输入、不删持久历史（值得借鉴的思路）；但其 `packages/core/src/session/runner/llm.ts` 在 auto compact 失败时直接抛 `StepFailedError` 结束 turn，下次发送仍会撞 auto compact，有卡在阈值的循环风险，故不采用其失败即终止本轮做法。
- Cline（`cline/cline` commit `9989d14323e87ca176c90916100e9437751b9129`）：`sdk/packages/core/src/extensions/context/compaction.ts` 在 overflow 时走无模型 `basic` 本地折叠（保留 typed user、tool-id 闭包删除）并要求重发序列化结果严格变小（`sdk/packages/agents/src/agent-runtime.ts` 的 `JSON.stringify` 长度检查），其「本地尽力压完仍发送、由服务端裁决」与我们的默认非拒发一致；但 `budget-projection/project.ts` 的 `dropThinkingBlocks` 会无差别删掉包括尾部在内的 thinking 且未见 thinking 签名 400 自愈，且 agentic 空摘要时不回退 basic，故只借鉴「严格缩减后才重试」，不照搬其删光 thinking 的 `basic` 折叠。
- OpenAI Codex（`openai/codex` commit `cfbdbdcc4a6308425c91e70d30fca332f1bdd530`）：`codex-rs/core/src/compact.rs` 在摘要器自身输入 `ContextWindowExceeded` 时用 `history.remove_first_item()` 从头删 item 重试（其 `context_manager/history.rs` 的 `remove_first_item` 会成对删除对应 call/output），并用 `context_manager/normalize.rs` 在每次发模型前补齐缺失 output（合成 `"aborted"`、UUIDv5 稳定 ID）和清除孤儿 output；压缩替换产物 `build_compacted_history` 不保留旧 reasoning，`session/compaction_replacement.rs` 拼接 suffix 时也过滤 `Reasoning`。Codex 的「合成 output 保配对 + 压缩产物不带旧签名 thinking 链」解释了为什么外部产品不需要前缀锁；Cooper 由于保留结构化尾部组（含 assistant `toolCalls`），选择保留组边界 + `stale` 投影剥 thinking，而不把尾部转成纯文本。

**只改代码不改硬规则 12。** 违反仓库指南本身「规则若因代码改变需在同一次改动更新规则、保持编号」的要求，也会留下文档与行为再次脱节（本次旧 Rule 12 正是 `91317f6` 文档追认 `28dbdc3` 代码副作用后循环引用造成的）。因此 Rule 12、docs 与 Notes 同步显式修改。

## Consequences

- 本次事故现场（真实 15.77 MB、969 条有效消息的会话 JSONL）用修改后的代码离线重放（拦截 `provider.stream` 返回固定回答、零网络调用）：在 Desktop 新默认（`useProviderEstimate: true`、`summarizer: null`）下，`prepareContext` 约 56 ms 返回 `actions = []`，`runAgent` 完成并发出 1 次主模型请求；即便显式强制核心启发式（`useProviderEstimate: false`，因跳过 `stale` 后启发式估值已降至剪枝线下），`runAgent` 同样发出主请求并正常完成，不再抛本地 `Context exceeds`。
- **让渡的保证（有意为之）**：主循环在本地估算仍超内部 `hardLimit` 且所有本地手段用尽时，可能发出一次端点不接受的请求，多一次网络往返后收到真实 4xx；切模型/恢复预检通过 `requireFit: true` 保留「必须压到硬限以下才提交」的旧保证，不影响切模型安全。
- **thinking 连续性的代价**：压缩一旦编辑前缀并提交，`invalidatePrefixContinuations` 会把非 `message` 续传标记为 `stale`，适配器在 wire 上剥掉受影响 assistant 的 `thinking` 块但保留 `text`/`tool_use`/`tool_result`。模型失去这些 thinking 内部的推理连续性（官方文档说明丢 thinking 是质量损失而非必然报错），但会话能继续推进且不会因改前缀导致签名 400。
- **摘要熔断的代价**：本次 `runAgent` 内连续失败 3 次后暂停模型摘要；若历史处于 80%–92% 区间且剪枝已无可剪内容，会保持略高于 80% 直到端点自然处理或下一轮触发硬限兜底；下次新 `runAgent`（新用户消息或 Continue）会重置熔断再试一次摘要。
- **遗留未在本变更处理的事项（如实记录）**：
  - `context.maxOutputTokens` 在非档位模式下仍为 `undefined`（预算按 16,384 预留扣减，而 Anthropic 实际发送 `max_tokens = 64,000`）；为避免顺带改变 `openai-chat` 非档位下是否发送 `max_completion_tokens` 的线上 wire 行为，本次未改 `host/src/config.ts` 的该映射。1M 窗口下硬限余量充足，200k 窗口仍可能先触发端点拒绝后走新的 overflow 恢复路径。
  - 一次 `prepareContext` 同时产生 `prune` 与 `summarize` 等不同类型动作时，`agent.ts` 仍逐个发出 `context-compacted` 事件，Desktop/TUI 仍会为每个事件写一份相同最终快照的 checkpoint；已合并相邻 `prune` 减少重复，但跨类型重复 checkpoint 与 `loadSession` 全文件解析性能未在本次重构。
  - Desktop 本地错误文本仍未落盘日志/metrics（Desktop 不实例化 `MetricsLedger`），`phase: "model"` 的本地异常在 `run-end` 仍记为 `reason: "provider-error"`；不过本地估算拒发这一主来源已消除。
  - 摘要请求仍使用独立 `SUMMARY_SYSTEM` 与截断渲染文本的 `<transcript>`，未改成 DSH 式「复用会话原 system+tools+消息前缀把指令放末尾」的 KV-cache 复用形态。

## Verification

- `packages/core/test/context.test.ts`：更新丢组/不可约超限用例区分默认 best-effort 与 `requireFit: true`；新增默认优先用 `provider.estimateInputTokens`（显式 `false` 才走启发式）、80%–92% 摘要失败不丢组不改历史、`summaryCircuit` 第 3 次失败后熔断且暂停后零摘要调用、`prune` 阶梯在空档后仍降到 `keepRecent: 2` 的用例。
- `packages/core/test/agent.test.ts`：新增带 continuation 的大工具轮在强制启发式超限时仍向 provider 发出请求、循环默认用 wire 估算而不触发压缩、校准对未校准基线收敛到 1.5 而非 `√1.5` 并通过 `calibrationState` 跨 `runAgent` 保留且在换模型时重置、不可缩减时抛出原始 provider 错误且不盲目重试、HTTP 413 与纯 `code: context_length_exceeded`（无 status）触发压缩重试、每分钟 token 限流不误判为 context overflow，以及 `max_tokens` 参数上限 400、`context window is not configurable`、文档 URL、`per min (TPM)` 与无 `status` 仅有 `code` 的限流/配额错误绝不触发压缩的用例；`context.test.ts` 补替换后估算抛错完整回滚；`images.test.ts` 补真实 Anthropic SDK / Responses 流产生图片后 thinking/reasoning continuation 后，断言第二次真实 wire 与 `estimateInputTokens`（删除磁盘附件后）都包含该 thinking/reasoning。
- `packages/core/test/summarize.test.ts`（新增）：断言所有分块 partial 的末尾标记都完整出现在 fold 请求输入中（不经 1,200 字符截断）、拒绝 `length`/`max_tokens`/`model_context_window_exceeded` 截断摘要、拒绝无 `done` 结束的流、`chunkMessages` 不受超大 continuation 干扰。
- `packages/core/test/estimator.test.ts`、`anthropic.test.ts`、`images.test.ts`：覆盖 `stale` continuation 启发式跳过、图片 token 汇总辅助、Anthropic/Responses `estimateInputTokens` 计入图片几何 token，以及多步签名工具轮在前缀编辑后 wire 剥离 thinking 但保留全部 `tool_use`/`tool_result` 配对、新轮 thinking 不被误标 stale。
- `apps/cli/test/auxiliary-routing.test.ts`：分块测试源消息数增至 80 对，使**渲染后**前缀确实超过 32K 目标摘要模型窗口的分块上限，继续验证多块 + fold、目标模型/参数隔离和 `summarizer: null` 不走模型摘要。
- 完整验证命令与结果记录在交付说明中（`npm run typecheck`、`npm test` 含 `npm run check:notes`）。
