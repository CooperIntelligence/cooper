# 上下文与会话

[源码文档](README.md)

这一页面向改动代码的读者：token 估算与预算数学、压缩的分组不变量、JSONL 持久化与恢复修复。配置字段的默认值见 [使用参考](../USAGE.md)。

## 输入预算

[`estimator.ts`](../packages/core/src/context/estimator.ts) 不依赖厂商 tokenizer，按字符启发式估算：CJK 每字符 1.1 token，其余每 3.6 字符 1 token（单一的「字符数 ÷ 4」会把中文低估 3–4 倍）。每条消息固定开销 4，assistant 的每个工具调用再加 8 加上参数文本；`continuation.payload` 与工具 schema 每次请求都会重发，因此都计入总量。

端点返回的输入用量会逐轮校准估算：观测比值限制在 `[0.5, 1.5]`，首个样本直接采用，之后按 `0.7 × 旧 + 0.3 × 新` 加权，样本最多 50 个。档位切换等场景可用适配器对真实请求格式的估算（`estimateInputTokens`），再乘同一个校准系数。

[`window.ts`](../packages/core/src/context/window.ts) 用**有序正则表**推断模型窗口，首个命中即生效；全部不命中按 200,000 tokens 并标记 `assumed`（`/status` 会显示 `(assumed)`）。这张表是启发式而非承诺：高估可以靠端点拒绝后的重试存活，低估只会让压缩更早发生。

[`contextInputBudget()`](../packages/core/src/context/budget.ts) 的确切公式：

```
heuristic = min(reserveOutputTokens, floor(window * 0.25))
budget    = max(1, window - max(heuristic, maxOutputTokens ?? 0))
limit     = floor(budget * 0.92)
```

输出预留默认 16,384，但最多占总窗口的 25%；请求级 `maxOutputTokens` 与预留取较大者作为扣除项；结果至少 1 token。两个分母不要混淆：`/status` 的占用百分比以**总窗口**为分母，压缩阈值与 `limit` 以**可用输入预算**为分母。

## 压缩

[`prepareContext()`](../packages/core/src/context/budget.ts) 在副本上尝试压缩，只有结果确实更小时才提交；先便宜后昂贵，逐级降级：

| 阈值（占可用预算） | 动作 |
| --- | --- |
| 65% | 把较早的工具输出原位替换为存根。保留最近 8 条，不够再降到 4 条、2 条；只 stub 长于 1,000 字符的结果，若 stub 反而不省则跳过 |
| 80% | 分块摘要较早的完整消息组。保留量为 `max(1024, 目标 − 1200)`，目标是可用预算的 45%；前缀不足 2,400 token 时不值得调用摘要器，直接跳过 |
| 92% | 先 stub 未决的大工具结果，再从最旧的完整消息组开始删除，直到降到 45% 目标；删不动（单条超大消息主导）就整体回滚，保留原历史 |

不变量：

- 开头的连续 system 块永不压缩；最新一组即使超预算也保留。
- [`groupMessages()`](../packages/core/src/context/groups.ts) 把 assistant 工具调用与其全部结果视为原子组，压缩只能发生在组边界，工具结果只 stub 不删除——协议要求每个调用都有结果。显式 Skill 通知与其附带的用户请求也成一组。
- 摘要替换成一条带固定前缀的 user 消息，预算 1,200 token，分块大小取 `min(60_000, max(8_000, 可用预算 × 0.5))`。**摘要失败绝不阻塞请求**：异常被吞掉继续走截断，摘要「不回本」则还原前缀。摘要请求成功时，各分块与最终合并请求的 usage 会汇总到该 `summarize` 动作，供运行账本计入总 token；失败或回滚的摘要不伪造 usage。
- 删除的组会留下一条占位 user 消息，提示模型重新读文件或重跑命令。
- 最新的权限模式通知必须存活：被摘要或删除带走时原样重挂，保证模式始终对模型可见。
- 有动作时调用 [`invalidatePrefixContinuations()`](../packages/core/src/provider/continuation.ts)，把依赖被编辑前缀的续传数据标记为 `stale`，见 [模型协议与档位](providers.md)。
- 仍超限时抛错并保留原历史；若适配器要求保留进行中的工具轮（`protectedToolHistoryLength > 0`），只能 stub 新追加的结果，错误信息会说明原因。

端点以「上下文过长」拒绝时，[`runAgent()`](../packages/core/src/agent.ts) 在**本轮尚未向用户输出任何文本**的前提下，把上一次估算减半作为新预算强制压缩，至多重试一次；没有产生任何动作就原样抛出。

## 持久化与恢复

[`session.ts`](../packages/core/src/session.ts) 把会话追加到 `~/.cooper/projects/<工作区标识>/sessions/<id>.jsonl`。工作区标识由路径规范化后派生（win32 先转小写），文件以 `0600` 创建；恢复时校验会话归属，跨工作区拒绝。

| 记录 | 作用 |
| --- | --- |
| `session` | 头部：版本、id、绝对工作区路径、初始模型、创建时间 |
| `message` | 用户、assistant、工具消息与宿主运行时通知；工具消息附带展示元数据与图片引用（v3） |
| `checkpoint` | 压缩或模型切换后的有效历史快照（不含 system）；`modelSelection` 中 `tier` 恒写 `null`、`fast`/`pro` 档位名写在可选 `tierId` 中 |
| `model-selection` | 生效的模型选择（同样以 `tier: null` + `tierId` 落盘，兼容旧二进制读取器） |

写入规则：

- system 消息**从不存储**——恢复时按当前工作区重新生成，存下来的必然过期。
- 事件只有 `assistant-done`、`tool-end`、`context-compacted` 三类落盘；文本增量和实时推理增量不单独落盘。完整 assistant 回合在 `assistant-done` 时把该次成功 attempt 的展示推理作为 `Message.displayReasoning` 字段随 assistant 消息写入（每次 attempt 起点清空缓冲，失败重试的半截思考不落盘）；checkpoint 直接保存消息对象数组，因此保留的尾部 assistant 消息自动带上 `displayReasoning`，被摘要/截断移除的消息连同其展示推理离开有效历史（原始 JSONL 行仍在 checkpoint 之前的审计段保留）。`displayReasoning` 只用于界面回放，适配器显式构造 wire 字段、绝不把它发给模型或计入 wire token。用户消息与模式通知由宿主在对应时机单独追加：Desktop 把尚未落盘的模式通知按追加顺序排在队列里，在持锁写入器完成 `recover()` 之后、本次用户或恢复消息之前逐条 `appendMessage` 写入，并从持久化消息序列重建非 system 上下文，绝不移动已落盘通知的位置；Desktop 也在每次 `send`/`continueTurn` 时写入当前 `modelSelection`（配置档位时）。权限模式没有可恢复的记录：会话只保存模型可见的 `<cooper-runtime>` 通知文本，加载时不据此选择模式；旧版的 `policy` 记录被忽略。checkpoint 在每次压缩之后写入，模型切换改写历史时写 `model-switch` checkpoint。
- 加载从**最后一个 checkpoint** 起算，其后的消息再逐条回放；更早的记录只作审计。
- 写入失败只报告一次 `session not saved`，不中断对话；例外是模型切换的 checkpoint 写失败会中止该次切换。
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

相关测试：[估算](../packages/core/test/estimator.test.ts)、[分组](../packages/core/test/groups.test.ts)、[压缩与预算](../packages/core/test/context.test.ts)、[会话与恢复](../packages/core/test/session.test.ts)、[完整性截断与恢复](../packages/core/test/session-integrity.test.ts)、[图片附件与工具图片](../packages/core/test/images.test.ts)、[恢复视图](../apps/cli/test/session-view.test.ts)、[启动模式](../apps/cli/test/args.test.ts)、[无头存档往返](../apps/cli/test/headless.test.ts)。
