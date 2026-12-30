# Agent Note: Prefix-Truncated Session Recovery and Synthetic Tool Closure

Status: implemented

## Problem

会话恢复一度叠了四套互相错位的机制，使一次普通的断电或强杀在 Cooper 里比在同类 agent 里更致命：

- `loadSession()` 用 `damaged = skipped > 0 || !text.endsWith("\n")` 把所有异常压成一个布尔位：末尾完整 JSON 只是少一个换行、未知的新增记录 `type`、单行 `meta` 校验失败、生命周期 `observe()` 拒绝，都与断电撕裂尾一视同仁。
- `skipped` 从文件第 1 行累加且不随 `checkpoint` 清零，CLI 再以 `if (session.damaged) return "blocked"` 永久拒绝继续。于是任何一处历史坏行都会让会话终身无法通过压缩或新回合自愈，唯一出路是 `/clear` 另开空白会话。Desktop 则完全不看 `damaged`/`repaired`，照常放行，两端一个永久封禁、一个静默失忆。
- CLI 的 `prepareCliSession()` 在判定 `blocked` 拒绝打开之前就先调用 `writer.recover()` 写盘，违背了只读/拒绝访问不改日志字节的底线。
- 非 durable 路径的 `repairEntries()` 会把不完整工具组连同**已完整落盘的 assistant 工具调用**从模型上下文和用户界面一起删掉，让模型忘记自己刚才决定过什么，也让界面历史凭空跳段。
- `needsReview` 强制只读核对回合（`reviewOnly` / `reviewConfirmed` / `recoveryReadOnly`）要求用户先跑一轮模型只读核对、再确认一次才能继续；CLI TUI 暂扣用户输入，Desktop 禁用输入框，两端交互还不一致。

对照五家一手源码与本机安装实现后确认：底层骨架（append-only JSONL、合成补齐缺失工具结果、`tool-dispatched` 证据降级、写锁与 checkpoint）有充分行业依据，走偏的是上面这层布尔封禁与强制核对包装。

## Decision

`packages/core/src/session.ts` 提供唯一的纯读扫描、统一的工具配对补齐和持锁写前恢复，Desktop、CLI TUI、CLI headless 共用同一规则，不再解释 `damaged` 或 `needsReview`（这两个字段已从 `LoadedSession` 移除，代之以 `LoadedSession.integrity: SessionIntegrity`）。选择「Kimi 式有效前缀截断 + 首次持锁写入前备份与物理截断」（选择 A），以及「合成结果文案警告 + 正常权限审批，取消强制只读核对回合」（选择甲）。

### 读取层（`loadSession`，纯只读）

按原始 `Buffer` 以 `\n` 切行并记录精确字节偏移（正确处理多字节 UTF-8 与 `\r\n`），绝不修改文件：

- **头部**：跳过文件头之前的杂行直到合法的 `session` 头；找不到头或版本不支持仍抛硬错误（`Unsupported session version` 与损坏读取分开）。
- **JSON 解析失败的行（语义截断点 `integrity.cutTail`）**：一旦 header 已找到，第一条 `JSON.parse` 失败的行结束可读前缀，记录 `{ kind, lineNumber, startByte, fileBytes }` 并停止扫描（选择 A：内存视图与后续物理截断严格一致）。末尾无 `\n` 的残片记为 `kind: "torn-tail"`，有 `\n` 的坏行记为 `kind: "corrupt-line"`。坏点之后的记录不进入本次 `messages`。
- **末尾无 `\n` 但 JSON 完整且通过校验**：照常接纳该记录，不记 `cutTail`；下次追加时由 `SessionWriter.separateTrailingRow` 自动先补 `\n`。
- **JSON 完整但 schema 或接纳失败（`skippedRecords`）**：不截断后续日志，跳过该条继续读后面的行（包括未知 `type`、重复 `requestId`、非法 lifecycle/meta、`policy`/重复 `session` 头按原样忽略不计数）。这些跳过项与 `cutTail` 一样置内部 `evidenceDowngraded = true`，使缺失结果的工具不能乐观判为 `not-started`。
- **修复后幂等字段**：`integrity` 含 `cutTail?`、`skippedRecords`、`synthesizedResults`、`droppedToolResults`。`synthesizedIndices` 标出本次内存合成的 `tool` 消息下标，供桌面端在实时运行期间隐藏尚未真正完成的在途占位行。旧日志里已有的 `reviewOnly`/`reviewConfirmed`/`requiresReview` 字段在 schema 中仍可选解析，不触发跳过或截断。

### 工具配对补齐（保留调用，不删组）

所有版本的 `repairEntries()` 一律保留完整解析出的 assistant `toolCalls` 消息，按调用顺序用已有真实结果或合成 `isError: true` 的 `tool` 结果配齐，只剔除找不到对应调用的孤儿 `tool` 结果（计入 `droppedToolResults`）。只有工具 ID 本身重复到无法配对的退化组才整组剔除并触发 `recoveryNeeded`。

合成结果按证据分两类文案，写入 `ui.recovery`（`"not-started" | "outcome-unknown" | "unconfirmed"`）供界面标记：

- 有明确证据未派发（durable 运行有 `observed` 终态且 `phase !== "storage"`、无 `tool-dispatched`、且日志无 `cutTail`/降级跳过）：`UNSTARTED_RECOVERY_TEXT`（未执行，需要时再重试），`recovery: "not-started"`。
- 已派发无结果或证据不足：`UNKNOWN_OUTCOME_RECOVERY_TEXT`，明确写出「结果无法确认，不要假定它成功或失败，重试或依赖前先检查外部状态（如文件或当前结果）」，对应 `recovery: "outcome-unknown"` 或 `"unconfirmed"`。合成结果的措辞参照 DSH `TOOL_NOT_STARTED`/`TOOL_OUTCOME_UNKNOWN`、Claude 的 `outcome is unknown` 与 Kimi 的 `Do not assume` 文案。

### 写前恢复（`SessionWriter.recover()`）

只在宿主取得写入权、准备开始新回合或继续旧回合时调用，纯查看绝不调用：

1. 若 `cutTail`、`recoveryNeeded` 与未闭合 `runs` 全部为空，立即返回 `null`，文件一个字节不动。
2. 有 `cutTail` 时先重新读取原文件核对字节长度等于 `cutTail.fileBytes`（不一致则返回错误拒绝截断，防止并发/外部改动后截错数据），再以排他创建（`flag: "wx"`）原子写入一次 `${file}.bak` 备份（已存在则不覆盖原首次备份），随后 `ftruncate` 到 `startByte` 并 `fsync`。**截断必须发生在任何 checkpoint 与新记录追加之前**，否则下次扫描会停在旧坏行上而读不到追加在后面的内容。
3. `recoveryNeeded` 为真时写一条 `checkpoint`（`action: "recovery"`），把已配齐的 `session.messages` 和平行 `ui` 数组（含合成结果的 `recovery` 标签）一次固定下来，并刷新 writer 的 `toolUiByCall`。
4. 为每个没有 `end` 的 run 追加 `run-end`（`status: "interrupted"`, `reason: "unknown"`, `source: "recovered"`），并清空 writer 内存里的 `activeRun`。

再次 `loadSession` 时 checkpoint 已包含全部合成结果、run 已有终态，`synthesizedResults` 为 0、`recoveryNeeded` 为假，第二次 `recover()` 严格无写入。

### 各端统一动作闸门与展示

- **取消强制核对门**：`RunAgentOptions.recoveryReadOnly`、`AgentEvent.tool-end.requiresReview`、writer `startRun` 的 `reviewOnly`/`reviewConfirmed` 参数、CLI 的 `requireReadySession`/`recoveryStateOf`/`reviewed`/`reviewOnly` 状态分支全部删除。写操作的防线回到权限模式、`decide()`、审批面板/Auto reviewer 与合成工具结果里的明确警告文案。
- **TUI 与 headless 一致可续**：`apps/cli/src/session-run.ts` 的 `prepareCliSession(writer)` 只要求写入权与锁，内部调用 `writer.recover()` 后重读干净视图，返回 `{ session, notice? }`。TUI `--resume`、TUI `/resume`、TUI 提交前与回合收尾、headless `--resume` 和 `runHeadless` 直接调用兜底都用这一条路径；不再区分 `review`/`reviewed`/`blocked`，也不再暂扣输入框。headless 恢复带未确认结果的会话时照常把合成警告 `tool` 结果发给模型，正常按权限模式审批。Desktop 草稿对账只在原 `requestId` 未找到且日志存在 `cutTail`（被截断字节里可能藏有原提交）时提示无法核实原提交，其余情况放行 `recover` 后继续。
- **非阻塞知情提示**：Core 导出 `formatSessionRecoveryNotice(session, backupFile?)` 汇总截断、合成结果、孤儿剔除、跳过记录和闭合未完成 run 的数量。TUI 以 info notice 展示、headless 保持干净 stdout（会话修复信息走状态/日志摘要，不再打印旧的 `repaired N invalid rows` 误导文案）、Desktop 在输入框上方独立的 `#recovery-banner` 中性横幅展示（不复用会被权限规则刷新覆盖的 `#warnings`），输入框不再因 `needsReview` 禁用，中断回合统一只给普通 `Continue` 按钮（`continueTurn(turnId)` 无确认参数）。Continue 运行时追加一条简短的 `runtime: "recovery"` 指令提示模型用恢复后的工具结果继续并在重试前核实外部状态。
- **桌面运行状态**：`projectRun` 的 `continuable` 仅由 `status !== "completed"` 决定；`in-use`/`read-only`（写锁被其他进程占用或锁不可用）时 `continuable` 为 false 并只读展示。`RunDisplay` 移除 `needsReview`/`reviewed` 字段。

### 外部参照证据（本次决策实际核对的版本）

- **OpenAI Codex**（`openai/codex` @ `345f166d01fda88e6e723afbbfdce2efde843f74`）：`codex-rs/rollout/src/recorder.rs` 的 `load_rollout_items` 对 JSON/schema 失败行跳过并记 `parse_errors`，`get_rollout_history` 忽略该计数照常恢复；`ensure_rollout_is_newline_terminated` 打开 append 前补尾部换行；写失败保留内存批重试。`core/src/context_manager/normalize.rs` 在内存请求归一化时给缺失 `FunctionCall` 插入 `"aborted"` 结果（UUIDv5 确定性 ID 不落盘以保 prompt cache），并移除孤儿 output，从不删有 `call` 的调用本体。
- **Pi**（`earendil-works/pi` @ `05fd3fbda0bbb9a1c7a76e4bf92ab58ed77c8d94`，`coding-agent` 1.5.2）：`session-manager.ts` 的 `loadEntriesFromFile` 跳过坏行、最后一行无 `\n` 但 JSON 完整则收下并补 `\n`；靠 `id`/`parentId` 链回溯叶子路径。`packages/ai/src/api/transform-messages.ts` 在发给 LLM 前给孤儿调用补 `"No result provided"` 结果、暂存夹在中间的 system 消息，并只跳过 `stopReason` 为 `error`/`aborted` 的未完成流式残骸。
- **DeepSeek Harness**（`deepseek-ai/deepseek-harness` @ `ca33fd6843b205e279c7ccb6cb73a472c78f5760`）：`session-persistence-jsonl/src/format.ts` 的 `SessionLogScanner` 忽略末尾无换行 torn tail，遇第一条坏行停收有效前缀并在坏点后出现 `turn/end` 时判已提交区损坏抛错；`storage.ts` 只在拿写租约后的首次 `persistContiguous` 前 `truncateTornTail` 并补写恢复尾部；`agent-loop/src/index.ts` 持写锁 resume 时用 `interruptedTurnClosers` 把缺失工具错误结果与 `step/end`/`turn/end` 作为普通批次落盘（冷读只在内存拼 closers）；`packages/core/session/src/repair.ts` 以 `TOOL_NOT_STARTED` 与 `TOOL_OUTCOME_UNKNOWN` 区分未执行与结果未知，后者要求只读/幂等才重试、否则先查外部状态或问用户。未知事件类型用信封 `ignorable` 区分，非 ignorable 未知类型抛独立的 `SessionFormatUnsupportedError` 而非「损坏」。
- **Claude Code**（本机安装 `2.1.348`）：`claude.exe` 为编译 bundle，函数体非明文 JS；以下证据来自其二进制内嵌字符串字面量、遥测事件名和本机 `~/.claude/projects/*.jsonl` 实样。存在 `transcript_unparsable_lines`/`lines_skipped`（文案明确提到 torn or corrupt write）与单独的 `transcript_last_line_damaged`；按 `leafUuid` 沿 `parentUuid` 链回溯，环检测返回部分转录（`Cycle detected in parentUuid chain... Returning partial transcript.`），断链回退时间戳并跨分支按 `toolCallId` 找回结果（`tengu_chain_tool_result_recovered_by_call_id`）。缺失工具结果有原文合成文案 `outcome is unknown. Check whether it took effect before relying on it or running it again`；本机实样确认打断会追加 `is_error: true` 的 `tool_result` 行而保留原 assistant 调用行。未见因跳过行计数永久封禁会话的报错分支。
- **Kimi Code**（`MoonshotAI/kimi-code` `main` 2026-12-28 快照，`packages/agent-core-v2` 版本 `0.10.1`）：`packages/core/src/store/append-log.ts` 对有换行的坏 JSON 行报 `reason: "corrupted"` 并停止读取（只保留前缀），对末尾无换行残片先尝试 `JSON.parse`（成功仍 yield 保留，失败报 `reason: "truncated"`）；`agent-core-v2/src/wire/wireService.ts` 对 `isWireRecord` 不通过的合法 JSON 记录只跳过并继续读，且只有持有会话锁、文件未被外部改动时才执行修复（否则拒绝写任务）。`wire/repair.ts` 先原子写 `<file>.bak`（已存在不覆盖）再 `rewrite` 有效前缀。`agent/contextMemory/loopEventFold.ts` 保留 assistant 调用并为未完成调用按顺序合成 `isError` 工具消息（`Tool execution was interrupted before its result was recorded. Do not assume the tool completed successfully.`）。

## Alternatives considered

**Desktop 最小照搬 CLI 的 `if (damaged) block`（当初讨论的最小统一方案）。** 改动最小、两端立即一致，但继承了 `skipped` 不随 checkpoint 清零导致的终身封禁和 `blocked` 前先写盘的缺陷，把一次断电撕裂尾变成会话死刑。被否。

**跳过坏行继续读后面所有回合（Codex/Pi/Claude 路线，即讨论中的「选择 1 选 B」）。** 能保住中间坏点之后仍然完好的多轮对话，适合有 `parentUuid` 链（Claude/Pi）或按 `call_id` 集合归一化（Codex）的结构。Cooper 的扁平 `entries` 按相邻连续 `tool` 行配对、`runs`/`submissions` 按顺序 `observe()` 状态机推进，没有父子链，跳过中间一行可能把不同回合的状态与相邻配对拼错。因此选择 **A（Kimi 式前缀截断 + `.bak` 保留原字节）**，坏点后内容不进有效前缀但原文件完整留在 `.bak` 中。

**只截断未换行撕裂尾，对中间坏 JSON 行也跳过继续读（Cooper 旧行为去掉永久封禁）。** 虽然 `repairEntries` 的组配对能挡住孤儿结果错配，但中间残行后混着后续已写回合时，内存 `messages` 与物理字节前缀不再一一对应，写前难以用一次简单物理截断保证重读幂等。选择 A 的「扫描停止点 = 物理截断点」让内存视图和落盘后视图严格一致。

**保留强制只读核对回合作为恢复硬门（当初讨论的选择 2 方案乙，或 Auto 模式保留核对的折中）。** 这是 Cooper 自创的五家里独一份的重机制，带来 `reviewOnly`/`reviewConfirmed`/`recoveryReadOnly` 状态机与 CLI 暂扣输入、Desktop 禁用输入的分叉，用户在恢复后要多等至少一轮模型请求才能干活。按 **甲** 取消硬门，改为合成结果内明确警告 + 权限引擎照常审批；代价是模型理论上可能直接重试副作用动作，但写操作在 Ask/Accept Edits/Plan 下仍受人审或模式上限约束，Auto 下仍受 reviewer 审核。旧 `run-start` 记录中的 `reviewOnly` 字段仅为读取兼容保留，不再驱动行为。

**遇到内容缺口时另存 fork 新会话文件（`forkSession`）而非原地截断恢复。** 能把受损文件彻底封存为新会话的只读上游，但多出一套新 session id、文件关联与侧栏重复条目逻辑；原地 append-only 修复已保证原日志一行不改删（截断掉的字节完整进 `.bak`），fork 没有必要成为默认路径。

**参照 Claude/Pi 引入 `parentUuid` 链以支持无损跳行和任意分支回溯。** 能从根本上消除对相邻行连续的依赖，但属于会话数据模型与 rewind 语义的全面重设计，远超修复本次走偏的目标，留待将来确有分支/rewind 需求时再评估。

## Consequences

- 正常崩溃、断电、强杀最常见的产物（末尾半行残片或未闭合 run）不再封禁会话，也不要求 `/clear` 丢掉上下文；用户继续写时一次完成 `.bak` 备份、物理截断、补齐与闭合，之后文件恢复干净且重读幂等。
- `loadSession` 严格纯只读，跨进程只读查看不会污染日志；CLI `blocked` 前先写盘的反直觉行为随之消失（`blocked` 状态本身已不存在）。旧 `damaged` 会话文件重新打开后即可恢复写入。
- 模型上下文与用户可见工具历史保持一致：完整写下的 assistant 调用不再从界面凭空消失；孤儿结果仍被剔除以保证 Provider 协议合法。
- 主动放弃的保护：中间行损坏时，坏点之后已写入的完整回合不会自动拼回当前会话上下文（用户需从 `.bak` 查看或另开会话），这是选择 A 为换取日志状态一致性与幂等付出的明确代价。同时放弃强制模型先跑一轮只读核对，改由模型可见警告与现有权限审批兜底。
- `.bak` 每个会话最多保留一份首次修复前的原始字节，避免无限膨胀；若同一会话后来又发生第二次损坏，最新损坏残片不再另建第二份备份，但修复本身仍有原子追加日志与 fsync 保护。
- 写前 `recover()` 的截断前文件大小校验只是锁外 TOCTOU 兜底；v2/v3 仍依赖 `SessionWriter.from` 的 SQLite 独占写锁保证跨进程不并发追加（该锁契约见 [Exclusive Session Writers](../../proposed/architecture/2026-11-18-session-writer-exclusion.md)）。
- 平台验收范围未因此扩大：macOS、原生 Linux 与共享文件系统上的写锁和崩溃恢复实机矩阵仍按 [Core Turn Interruption and Recovery](../../proposed/architecture/2026-11-18-desktop-turn-interruption-and-recovery.md) 的未完成项推进。

## Testing

`packages/core/test/session-integrity.test.ts` 固定纯只读加载、无换行完整行保留、撕裂尾与中间坏行的 `cutTail` 精确字节偏移、`.bak` 首次备份不覆盖、文件大小变化拒截、schema 跳过继续读与证据降级、多字节 UTF-8 偏移及旧 `reviewOnly` 字段无损读取；`packages/core/test/session-v2.test.ts` 固定 `recover()` 的 checkpoint/run-end 收敛与二次无写入幂等。`packages/core/test/session.test.ts` 中原来的「丢弃不完整工具组」断言已改为「保留调用并补齐合成结果」。CLI 与 headless 的直接续跑、模型收到合成警告结果由 `apps/cli/test/session-stop.test.tsx` 与 `apps/cli/test/headless.test.ts` 固定；Desktop 的横幅、只读打开不改文件、直接 Continue、普通审批保留与 `.bak` 备份由 `apps/desktop/test/runtime.test.ts` 固定。

## Related

- [CLI Owns Interrupted-Session Recovery](../bug-fix/2026-12-23-cli-owns-interrupted-session-recovery.md)（部分取代：保留 CLI 本地持锁恢复，原 `ready/review/reviewed/blocked` 门控由本 Note 取代）
- [Continue Settled Durable CLI Sessions](../bug-fix/2026-12-23-continue-settled-durable-cli-sessions.md)（部分取代：已观察终态可继续仍保留，`damaged`/`needsReview` 限制由本 Note 移除）
- [Close an Unfinished Tool-Call Group](../bug-fix/2026-12-22-close-interrupted-tool-group.md)（进程内组闭合不变，加载期不再删除不完整组）
