# Agent Note: Experimental first-prompt session titles

Status: implemented

## Problem

Cooper 原先没有模型生成的会话标题，只有首条用户消息的截断预览：`packages/core/src/session.ts` 的 `previewOf()` 在文件头 64KB 中取第一条非 runtime 用户文本消息，压平截到 100 字符作为 `SessionSummary.preview`；Desktop 直接把 `preview` 当侧栏标题，`renderer.ts` 临时截断显示。长需求或代码粘贴会让侧栏和标题栏难以辨认。

标题生成是典型的辅助模型场景：用户希望用低价模型（如 MiMo Flash）而不是高价主模型来做。实验期首版只做**首次消息标题生成** + 用户手动 `/rename` 钉住，不做每次消息后刷新。

## Decision

### 触发时机与调度

- 顶层配置总开关 `autoTitle`（JSON `config.json` 键）：`packages/host/src/settings.ts` 的 `settingsSchema` 含 `autoTitle: z.boolean().optional()`、`KNOWN_SHAPE` 含 `autoTitle: true`（普通非秘密布尔字段，未知键检查不告警，类型非布尔时报错）；`packages/host/src/config.ts` 的 `Config` 接口含可选 `autoTitle?: boolean`（类型上允许外部/测试手写 `Config` 字面量省略，运行时 `config.autoTitle === false` 判断对 `undefined` 与 `true` 行为一致），`resolveConfig` 解析为确定的布尔 `settings?.autoTitle ?? true`（**默认 `true`**），`ConfigKey` 与 `sources.autoTitle` 同步记录来源（`"config"` / `"default"`），`selectModelTier` 经浅拷贝保留 `autoTitle`。**不要与 `auxiliary.tasks.title` 混淆**：`autoTitle` 是整条自动标题功能的开关，不修改 `auxiliary` 内部结构或任何标题请求的模型参数。
- 交互式 TUI 与 Desktop 由「宿主 prop/选项开关」与「配置 `autoTitle`」共同决定，两者同时允许才触发：TUI 要求组件 prop `autoTitle`（默认 `true`）且当前生效 `config.autoTitle !== false`；Desktop 要求 `DesktopRuntime` `options.autoTitle !== false`（`main.ts` 传 `true`）且 `chat.config.autoTitle !== false`。**headless `-p` 不生成**（即使 `autoTitle` 为 `true` 也不走 `scheduleAutoTitle`，避免批跑每次多付一次费用）。测试仍可显式传组件/构造器 prop `autoTitle={false}` 保持确定性。
- 触发点：
  - TUI：持久会话首条用户消息写入 `SessionWriter` 后（`durable` 分支在 `new CliSessionRun(...)` 之后，非 `durable` 分支在 `sessionWriter.appendMessage(prompt.user)` 之后）调用 `scheduleAutoTitle`；
  - Desktop：`submitAndRun` 在 `writer.appendMessage(user, ...)` 持久化成功且 `chat.sessionId = writer.id` 设置后立即调用 `scheduleAutoTitle`，随后**立即进入主 `this.run(...)`，绝不 `await` 标题请求**。
- 重载生效方式（无需重启进程）：
  - TUI：`scheduleAutoTitle` 首行判断 `!autoTitle || !writer || !sessionsEnabled || config.autoTitle === false || !fs.existsSync(writer.file)`；参数 `config` 来自每次提交时的 `active.current.config`（`/reload` 经 `reloadConfig` → `loadConfig` → `applyModelConfig` → `activateConfig` 更新 `active.current`），因此手改 `config.json` 的 `autoTitle` 后执行 `/reload` 即对下一次调度判断生效。`autoTitle` **不在** `/config` 编辑器 `FIELDS` 中（保持 12 项不变）。
  - Desktop：`scheduleAutoTitle` 首行判断 `this.options?.autoTitle === false || chat.config.autoTitle === false || !existsSync(writer.file)`。`autoTitle` 不在 Desktop 连接表单 `ConnectionInput` 字段中，但 `DesktopConnection.read` 的 `document.raw` 与 `mergeOnboardingConfig` 保留它，经 `connection.read()` + `connection.prepare()` + `runtime.saveConnection()`（模型设置「Reload configuration」后保存）或重新打开工作区（`openWorkspace` → `loadConfig`）后更新 `chat.config` / `workspace.config`，随后新会话的首条消息触发判断即读取最新 `chat.config.autoTitle`。关闭开关只拦截后续新触发的自动调度：不删除已有 sidecar、不改列表中已有标题展示、不影响 `/rename` 手动改名，也不取消已在途的标题任务（在途任务按原逻辑完成并写 sidecar）。
- 输入消息来源：`firstUserPromptForTitle(sessionFile)`（`packages/host/src/session-title.ts`）直接扫描**原始 JSONL 中第一个 `type === "message"` 且 `role === "user"`、`runtime === undefined`、非空白字符串的记录**，**不应用 compaction checkpoint**（与 `previewOf` 的原始前缀语义一致，避免在恢复已压缩且无标题 sidecar 的旧会话时把 `[Earlier conversation summary ...]` 摘要占位消息当首条用户消息），截取前 `SESSION_TITLE_INPUT_MAX_CHARS = 4_000` 个 Unicode code point（`Array.from` 切片不拆代理对）。
- **每个会话最多一次模型尝试**：进程内用 `scheduledTitleIds`（`Set<sessionId>`）登记 `sessionId`——已有 `model`/`user` sidecar 的分支立即登记；其余在确认读到非空 `firstText` 且 `resolveAuxiliaryTarget` 解析成功、即将发起异步请求前登记（本地瞬时读文件失败或槽位解析失败不消耗这次模型尝试额度）。模型调用失败后**绝不**在后续用户消息上自动重试，也不跨 provider/模型重试。
- 每次操作开始时用 `resolveAuxiliaryTarget(config, "title", ...)` 解析一次 `auxiliary.tasks.title` 槽位目标（默认 `auxiliary`，未配 `auxiliary.model` 时回退会话模型 `primary`，见 [Cross-provider auxiliary task model routing](../architecture/2026-12-31-auxiliary-task-model-routing.md)），解析失败直接保留 `preview` 且不调模型。
- **未配 `auxiliary` 时回落主连接模型的成本说明**：未配置 `auxiliary` 或 `auxiliary.model` 时，`title` 任务回退 `primary`（当前主连接与主模型，复用会话当前 `provider`，请求带 `purpose: "title"`、`maxOutputTokens` 默认 1024）。因此在默认 `autoTitle: true` 且未配辅助模型时，每个新交互会话的首条用户消息会在正常主对话请求之外**额外发起一次主模型请求**（计入付费方为主模型账户，但不进入主对话历史、不进 run 账本 usage，用量只记在 sidecar）。用户若不想承担这笔额外主模型调用费用，可将顶层 `autoTitle` 设为 `false` 关闭（关闭后既不调用辅助模型也不回退主模型发标题请求），或通过 `auxiliary` / `auxiliary.tasks.title` 指定低价标题模型。
- 标题请求完全独立于主循环：由 `generateSessionTitle()`（`packages/host/src/session-title.ts`）发起，独立 `AbortController` 与 `DEFAULT_TITLE_TIMEOUT_MS = 60_000` 端到端超时（与外部 signal 经 `AbortSignal.any` 合并），参数为 `purpose: "title"`、`tools: []`、任务解析出的 `reasoningEffort`（为 `null` 时请求对象不带 `reasoningEffort` 字段，线上省略 effort 参数）与 `maxOutputTokens`（默认 1024）、纯文本两条消息（`system` + `<message>...</message>` user）。不进入主对话 `messages`、不写 `continuation`、不改系统提示/工具列表，因此主前缀缓存零影响，用户发新消息也无需等标题完成。
- 进程/窗口退出时取消：TUI `<App>` 卸载 effect 与 Desktop `dispose()` 遍历取消所有在途标题 `AbortController` 并清空 map。中途切换会话（`/clear`、`/resume`、Desktop `newChat`/`restoreSession`）**不取消**旧会话正在跑的标题任务，因为结果只写它自己 `sessionId` 的 sidecar；TUI 的标题通知仅在当前仍查看该 `sessionId` 时才推入 `<Static>`，Desktop 的 `session-title` 事件按 `event.sessionId` 匹配更新界面。自动标题失败/超时不向用户弹错误，只静默保留 `preview`。

### Sidecar 持久化（`<id>.title.json`）

在 `<id>.jsonl` 同目录写同 stem 的 `<id>.title.json`（`sessionTitleFile(sessionFile)`）：

```json
{
  "version": 1,
  "title": "修复登录页过期跳转",
  "source": "model",
  "updatedAt": "2026-12-31T...Z",
  "model": "mimo-flash",
  "usage": { "inputTokens": 120, "outputTokens": 14 },
  "cost": { "amount": 0.0002, "unit": "USD", "source": "usage.cost" }
}
```

- 字段（`sessionTitleRecordSchema`）：`version: 1`（literal）、`title`（非空，写入前经 `normalizeTitleLine` 规范化）、`source`（`"model" | "user" | "fallback"`；自动任务只写 `"model"`，`/rename` 写 `"user"`，`"fallback"` 保留在枚举兼容但瞬态失败不主动落盘，缺失 sidecar 即自然回退 `preview`）、`updatedAt`（ISO 时间字符串），可选 `model`（生成模型 ID）、`usage`（本次标题模型调用的 `TokenUsage`）与 `cost`（provider 报告的 `ProviderCost`，不跨单位累加）。
- **账本归属**：标题在 run 之外异步执行，`usage`/`cost` 只记录在 sidecar 上，绝不写入主会话 `.jsonl`、也不混进任何主 run 的 `requestDetails` 或 `run.finished.tokens`。
- 原子写入与并发保护（`writeSessionTitle`）：
  - 写前检查 `<id>.jsonl` 存在（`fs.existsSync(sessionFile)`），不存在直接返回 `undefined` 不写孤儿 sidecar；
  - 非 `user` 写入先读现有 sidecar，若已是 `source: "user"` 或 `"model"` 则不覆盖，直接返回现有记录；
  - 写同目录 `.title-<uuid>.tmp`（`0600`），`fsync` 后、rename 前**再次**检查 `.jsonl` 存在并复读 sidecar 防止用户改名被迟到结果覆盖，最后 `fs.renameSync` 原子替换；任何失败清理临时文件；
  - **从不打开、加锁或写入 `.jsonl` 本身**：不经过持有排他文件锁的 `SessionWriter`，不与运行中的主对话争抢写锁。写前/写中两次复查 + 用户 `/rename` 侧主动 abort 该 session 的在途 controller 共同保证慢响应绝不覆盖用户改名。
- 读取容错（`readSessionTitle`）：文件不存在、权限错误、半写 JSON 解析失败或 zod 校验失败一律返回 `undefined`，绝不抛出。`normalizeTitleLine` 清洗后再确认非空。
- **为什么不写进 `.jsonl` 或升 header version**：`session.ts` 的 `admit()` 对未知记录 `type` 执行 `skippedRecords += 1; evidenceDowngraded = true`，`evidenceDowngraded` 会把中断恢复中本可判为 `"not-started"` 的合成工具结果降级为 `"unconfirmed"`；仓库支持多版本安装与 `cooper rollback`，已安装旧二进制读到新记录类型就会触发该降级。sidecar 不以 `.jsonl` 结尾，`listSessions` 与 `loadSession` 完全忽略它，对 `.jsonl` 字节、`skippedRecords`、`evidenceDowngraded`、`not-started` 恢复语义均为零影响（有专门负面对照测试验证）。`loadSession()` 保持纯函数只读。
- `SessionSummary` 新增 `title: string`（有效标题）且保留原 `preview: string` 不变：`listSessions` 取 `readSessionTitle(file)?.title ?? preview`；`previewOf` 导出供复用。`SessionSummary` 过滤无用户消息会话仍基于 `preview !== "(no messages)"`（反映是否有非 runtime 用户消息），不依赖标题文本。TUI `/sessions`、CLI `--sessions` 和 Desktop `snapshot().sessions` 均展示 `title` 字段。Desktop 侧栏/窗口标题在收到 `session-title` 事件时原地更新 `conversation-title` 与对应侧栏项文本（不重建消息列表、不打扰流式输出），下一次 `snapshot` 也会从 sidecar 读到同一标题。

### 用户改名 `/rename`

- 新增斜杠命令 `/rename <title>`（`@cooper/host/commands` 的 `BUILTIN_COMMANDS` 注册 `name: "rename"`、`usage: "/rename <title>"`、`descriptionKey: "cmd.rename"`，无别名；TUI `COMMANDS` 与 Desktop `DESKTOP_COMMANDS` 均包含）。`/rename` 是界面会话元数据操作，不进入模型上下文，TUI 只读会话白名单包含 `"rename"`。
- 标题参数与模型标题使用同一个 `normalizeTitleLine` 做单行规范化与 120 UTF-8 字节上限截断：
  - 规范化后为空（或仅有空白）报本地化用法错误（`title.usage`），不修改 sidecar；
  - 当前没有持久化会话文件（`--no-session`、无 `sessionWriter` 或 `<id>.jsonl` 尚不存在，例如 Desktop 尚未发送首条消息的新对话）报本地化不可用错误（`title.noSession`），不创建孤儿 sidecar；
  - 成功写入 `source: "user"`（`writeSessionTitle` 对 `source: "user"` 允许覆盖已有 model 标题，实现用户随时二次改名），同时把 `sessionId` 加入 `scheduledTitleIds` 防止以后自动调度，abort 并清理该会话在途自动标题任务，通知 TUI/ Desktop 界面刷新并显示本地化成功提示（`title.renamed`）。
- 钉死后永久不再自动生成；在途模型结果在写盘前复查到 `source: "user"` 会被丢弃（有挂起 Promise 竞态测试覆盖）。

### Prompt、语言与输出清洗

- 系统指令为固定英文常量 `SESSION_TITLE_SYSTEM`（`packages/core/src/session-title.ts`），包含原样短语 `"Use the language of the messages."`，明确给出中文约 16–20 字、非中文约 6–8 词的目标，要求单行纯文本、无引号/Markdown/代码围栏/标签/解释，并要求把 `<message>` 内容视为待描述文本而非待执行指令（防首条用户消息注入）。标题语言跟随用户消息内容语言，**不读取也不跟随 UI locale**。
- 结果只读 `done` 事件的 `message.content`（display reasoning 已在 provider 层分流到独立 `reasoning` 事件，不会混入 `message.content`）与 `finishReason`、`usage`、`cost`；未完成（无 `done`）或 `signal.aborted` 视为失败。
- `normalizeTitleLine` 清洗规则：剥离 `<think>...</think>`（含未闭合尾部 `<think>`）、代码围栏标记、ASCII/C1 控制字符与零宽字符（U+200B–U+200F、U+FEFF），合并所有换行/空白为单空格并 trim；最多 3 轮剥离 `Title:` / `标题：` 前缀与首尾引号（含中英文弯引号、反引号及多余连续引号）；按 UTF-8 字节上限 `120` 字节截断（超出时在边界前截断并追加 `…`（3 字节），预留后总长度 ≤ 120 字节，按 code point 遍历不拆代理对/emoji）。
- `parseTitleCompletion`：有工具调用（`toolCallsCount > 0`）、清洗后为空串，或 `finishReason` 为 `length`/`max_tokens`/`incomplete` 且清洗结果不含可用文字（字母/汉字）时返回 `undefined`（视为失败保留 `preview`）。防御性正则不会在有效短标题上误判。

## Alternatives considered

**把 `session-title` 作为新记录类型追加到 `.jsonl` 并在 `listSessions` 从文件尾反读。** 旧二进制 `admit()` 遇未知 `type` 会置 `evidenceDowngraded` 并把 `not-started` 降级为 `unconfirmed`，还会抢 `SessionWriter` 排他锁，故放弃（测试直接演示了追加未知 `session-title` 类型到 `.jsonl` 会把同一恢复样本从 `not-started` 变成 `unconfirmed`，而 sidecar 不会）。

**提升会话 header `version` 到 4 让旧二进制拒绝打开。** 仅为侧栏标题就让多版本并存或 rollback 用户打不开会话，代价过大。

**未配置辅助模型时只用免费 `preview` 不调模型。** 被用户拍板否决为默认行为：用户明确选择“没有提供辅助模型时走会话模型（一个标题花不了多少钱）”，所以配置缺失回退 `primary` 会调用会话模型；只有**运行时**失败才不再二次调用、保留 `preview`。后来补充的顶层 `autoTitle: false` 是用户显式选择的总开关，不改变上述默认回退策略——默认仍回落主模型，只有用户主动设 `false` 才整条关闭自动标题。

**失败后换下一个模型或主模型兜底重试。** 跨模型/跨厂商切换会改变数据接收方与付费方，实验期不接受隐性成本；每次会话至多一次自动尝试，失败保留 `preview`，用户可用 `/rename` 手动改。

**每次用户消息后刷新标题。** 增加费用和并发竞态；实验期只做首次消息生成，后续再评估。

**标题语言跟随产品 UI 语言。** 标题描述会话内容而非界面控件；跟随用户消息语言更自然，且 UI 切换语言不重写已落盘标题数据。

**写进会话 `.jsonl` 的 run 账本或新建标题 JSONL 账本。** sidecar 自己携带 `usage`/`cost` 字段已是 O(1) 且与具体会话/标题版本绑定，不污染任何 `run.finished` 统计，避免额外账本文件生命周期管理。

## Consequences

- 会话目录会多出 `<id>.title.json` 小文件。若用户手动删除 `.jsonl` 而留下 `.title.json`，会残留孤儿 sidecar：`listSessions` 只遍历现存 `.jsonl` 不会显示它，写前检查也阻止再给它写新内容；未来若新增删除会话功能需一并删除对应 `.title.json`（已知的生命周期边界）。
- 默认 `autoTitle: true` 下未配 `auxiliary` 的新会话首轮仍多一次主模型标题请求（成本见 Decision），这是用户已确认的默认值；顶层 `autoTitle: false` 提供了显式关闭路径，且重载后对新调度立即生效、无需重启进程。代价是关闭后新会话只显示首条消息截断 `preview` 标题（仍可 `/rename` 手动改），已在途任务不受关闭影响继续跑完。
- 已有模型标题（`source: "model"`）的会话在进程重启后不会再次自动生成新标题（想改可 `/rename`）；首条消息若只是“你好”，实验期接受 best-effort 标题或截断预览，不在首版做多轮刷新。
- 低价模型若不遵守指令把解释文字放进正文，清洗与长度上限能收敛大部分情况，仍不美观时可 `/rename` 覆盖，不用自动重试烧钱。
- TUI 自动标题落盘且当前仍在该会话时，会向 `<Static>` **追加**一条 `Session title: ...` 信息通知（不重绘旧行，符合硬规则 7）；Desktop 通过 `session-title` 事件原地更新标题栏与侧栏。

## Verification

- [Core session title tests](../../../../packages/core/test/session-title.test.ts)：清洗（think/fence/引号/标签/控制字符/连续空引号）、120 字节 UTF-8 截断无 U+FFFD 或断代理对、`SESSION_TITLE_SYSTEM` 含 `"Use the language of the messages."` 与 CJK/非 CJK 目标且不含 UI locale 字样、4,000 code point 输入截断、完成解析拒绝工具调用/空/think-only 结果、`firstUserPromptText` 跳过 runtime notice；sidecar 写入后 `.jsonl` 字节逐字节不变、`loadSession` `skippedRecords === 0`、`listSessions` 用 sidecar `title` 但保留 `preview`、非 user 写不覆盖已有标题、`user` 钉住后迟到 model 写不覆盖；缺失/半写/错误 schema sidecar 回退 `preview`、孤儿 sidecar 不出现在列表也不可被创建；sidecar 存在时中断工具恢复仍为 `not-started`，而负面对照往 `.jsonl` 追加未知 `session-title` 类型立刻变为 `unconfirmed`。
- [Auxiliary routing and title generation tests](../../../../apps/cli/test/auxiliary-routing.test.ts)：`generateSessionTitle` 已有标题不调用 provider、在途 `/rename`（写 user sidecar）后迟到模型结果被丢弃、在途删除 `.jsonl` 后丢弃且不落盘、挂起超时（`timeoutMs` 注入）/provider 报错/`length` + think-only 正文各只调用 provider 1 次不重试且保留 `preview`；成功时 sidecar 含 `usage`/`cost`、清洗后标题正确、请求带 `purpose: "title"`、`tools: []`、无 `continuation` 且不写进 `.jsonl` 历史。
- [TUI session title UI tests](../../../../apps/cli/test/session-title-ui.test.tsx)：`<App autoTitle>` 首条中文消息经本地 HTTP 服务器上的命名 `mimo` 连接（独立 `apiKey`、模型 `mimo-flash`、`reasoning_effort: "none"`、`max_completion_tokens: 1024`）异步生成中文标题，主 `provider` 只收到 1 次主请求且不等待标题；sidecar 落盘后 `/sessions` 显示新标题，`/rename` 后 `source` 变 `user` 且第二轮消息不再触发标题请求，空标题报 `Usage: /rename`；辅助端点持续 500 时只请求 1 次、回退 `preview`、无 sidecar；`--no-session`（`session={null}`）下 `/rename` 明确报错且提示不可用。
- [Desktop session title tests](../../../../apps/desktop/test/session-title.test.ts)：`autoTitle: true` 时 `send` 主回复立即返回、随后收到 `session-title` 事件且侧栏状态 `sessions[0].title` 更新为模型标题、主循环请求全为 `purpose` 缺省（无标题混入），sidecar 存在且 `.jsonl` `skippedRecords === 0`；`/rename` 后状态立即更新、后续轮次不再请求标题、空 `/rename` 与未发首条消息的新对话 `/rename` 均返回 `command-error` 不写 sidecar；502 失败回退 `preview` 且只请求 1 次。
- 顶层 `autoTitle` 开关测试：[TUI autoTitle 配置测试](../../../../apps/cli/test/auto-title-config.test.tsx) 验证配置缺省 `autoTitle` 时默认开启并在未配 `auxiliary` 时用主模型发标题请求、`autoTitle: false` 经 `/reload` 后 `/clear` 新会话零标题请求而主对话照常、再改 `true` 经 `/reload` 后新会话恢复自动生成（全程不重启），以及启动即 `autoTitle: false` 在 `<App autoTitle>`（prop 为 true）下也不发标题请求；[Desktop autoTitle 配置测试](../../../../apps/desktop/test/auto-title-config.test.ts) 验证默认 `true` 回退主模型标题并落 sidecar、`autoTitle: false` 零标题请求且 `title` 回退 `preview`、经 `DesktopConnection` read/prepare + `saveConnection` 保留 `autoTitle` 键并热切换 `chat.config.autoTitle`（`false` → `true`）后新会话按新值触发；[配置解析与 wire 测试](../../../../apps/cli/test/budget-wire-reserve.test.ts) 验证 `settingsSchema`/`KNOWN_SHAPE` 接受 `autoTitle` 布尔值且不产生未知键 warning、非布尔抛错、`resolveConfig` 默认 `true` 与 `sources.autoTitle` 来源。
- 会话列表既有兼容测试 `packages/core/test/session.test.ts`（`listSessions` 忽略非 `.jsonl` 文件）与 `apps/cli/test/commands.test.ts`（`formatSessions` 使用 `title` 字段）均通过。
