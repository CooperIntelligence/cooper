# Agent Note: Experimental first-prompt session titles

Status: proposed

## Problem

Cooper 目前没有模型生成的会话标题，只有首条用户消息的截断预览：
[session.ts](../../../../packages/core/src/session.ts) 的 `previewOf()` 在文件头 64KB 中找
第一条非 runtime 的用户文本消息，压平后截到 100 字符作为 `SessionSummary.preview`；
`apps/desktop/src/runtime.ts` 直接把 `preview` 当侧栏 `title`，`renderer.ts` 在收到新消息时
临时截 72 字符显示在标题栏。长一点的首条需求或代码粘贴会让侧栏和窗口标题难以辨认。

标题生成是典型的辅助模型场景：用户不希望用高价主模型（例如每百万输出 8 元的模型）做这种
小事，更愿意用 MiMo Flash 这类低价、且不需要关心响应速度的模型。为控制风险，首版按实验性
能力落地，只做首次消息标题生成，后续再调整刷新策略。模型来源与请求参数契约见
[Auxiliary Task Model Routing](../architecture/2026-12-31-auxiliary-task-model-routing.md)。

## Proposal

### 触发时机与生命周期

- 交互式 TUI 与 Desktop 会话默认开启实验性标题，headless `-p` 默认不生成（避免无人值守
  批跑每次多付一次模型调用）。首条**非 runtime 且非空文本**的用户消息持久化到会话后，在
  host 侧异步触发一次标题生成（与 `previewOf` 过滤规则一致，跳过系统注入的 runtime notice）。
- 标题请求与主 agent 循环完全解耦：独立 `AbortController` 与端到端超时（默认 60 秒，标题
  对速度不敏感，超时给足），`tools: []`，不带 `continuation`，不进入主对话 `messages`，
  不改主循环历史、系统提示或工具列表，不影响主前缀缓存。用户提交新消息或发送下一条指令
  **不需要等待**标题完成。
- 模型输入只取首条用户消息文本的前若干字符（实现常量，如 4,000 字符）——长粘贴需求很常见
  （参见长文本粘贴问题 #47），标题只需开头语义，直接截取前缀比整段塞入或报错更实用。
- 模型来源走 `auxiliary.tasks.title` 槽位解析：默认 `auxiliary`（未配置共享
  `auxiliary.model` 时回退会话模型 `primary`），用户也可显式配置其他目标。运行时模型请求
  失败、超时、取消或返回不可用文本时**保留/落回 `preview` 兜底**，不跨 provider 重试，也不
  在后续每条消息后自动重试（避免实验期后台反复产生意外费用）。每条会话最多调度一次自动
  模型标题（已成功落盘模型标题或用户已改名的不再调度）。

### 标题持久化：每会话独立 sidecar 文件，不写进会话 JSONL

在 `<id>.jsonl` 所在会话目录维护同 stem 的 `<id>.title.json`：

```json
{ "version": 1, "title": "修复登录态过期重定向", "source": "model", "updatedAt": "...", "model": "..." }
```

- 字段：`version: 1`、`title`（非空、单行、已规范化）、`source`（`"model"` / `"user"` /
  `"fallback"`）、`updatedAt`（ISO 时间），可选 `model`（产生该标题的模型 ID，`user` 来源可省）。
- 写入方式：host 侧先写同目录随机临时文件再 `rename` 原子替换（复用
  `writeSettingsDocument` 的模式）；读取方容错处理不存在、半写残留或 JSON 解析失败——
  解析失败一律视为无标题并回退 `preview`，绝不抛出阻断会话列表。
- **为什么不写进会话 `.jsonl`（修正先前考虑过的 append-only `session-title` 记录方案）**：
  读现有 [session.ts](../../../../packages/core/src/session.ts) 可见 `admit()` 的 `switch`
  在 `default` 分支对未知 `type` 执行 `skippedRecords += 1; evidenceDowngraded = true`
  （669–671 行），而 `evidenceDowngraded` 会使中断恢复时本可判定为 `"not-started"` 的合成
  工具结果降级为 `"unconfirmed"`（733–737 行），并产生 skipped-records 完整性提示。仓库
  支持多版本安装与 `cooper rollback`，已安装的旧版本二进制读到含新记录类型的 `.jsonl` 就会
  触发这种恢复语义降级。
- sidecar 的优势正好避开全部冲突：
  - 不以 `.jsonl` 结尾，所有版本 `listSessions()` 的文件过滤与 `loadSession()` 都会直接
    忽略它，对转录字节、`skippedRecords` 和 `evidenceDowngraded` 零影响；多版本回滚安全。
  - `loadSession()` 继续保持纯函数只读（硬规则 16）；sidecar 只是宿主维护的列表/标题展示
    投影，从不进入模型上下文，不是会话权威状态。
  - 读取是 O(1) 打开一个小文件，不需要给 `listSessions()` 增加“文件尾反读 64KB”逻辑。
  - 写入不经过持有排他文件锁的 `SessionWriter`（`session.ts` 创建时 `acquireSessionLock`），
    异步标题落盘不会与正在运行的主对话写盘争抢锁或阻塞。
  - 文件名直接绑定目标 `sessionId`，即使晚到的网络响应在宿主切换会话后才返回，也只会写到
    它自己那个会话的 sidecar，不可能把 A 会话标题写进 B 会话；写前检查对应 `<id>.jsonl`
    仍存在，不存在则直接丢弃结果。
- 自动任务最多持有一个在途请求句柄（绑定 `sessionId`）；窗口关闭或进程退出时可 abort 取消
  等待，未写盘则下次启动自然回退 `preview`，无副作用。`listSessions()` 在 `SessionSummary`
  上返回有效标题（sidecar 有效标题优先，缺失时回退 `preview`），Desktop 的
  `sessions` IPC 列表与 `conversation-title` 使用有效标题，TUI 的 `/sessions` 与 CLI
  `--sessions` 展示同一标题字段；无消息过滤仍基于会话是否有有效用户消息，不依赖标题文本
  是否等于 `"(no messages)"`。`renderer.ts` 的乐观截断仅作新会话尚未返回列表前的临时值。

### 用户改名钉死

- 新增 `/rename <title>` 斜杠命令，TUI 与 Desktop 均可用（经
  [Slash Command Framework](../../implemented/feature/2026-11-09-slash-command-framework.md)
  注册表；Desktop 侧栏后续可再补图形入口，不阻塞实验版）。标题做同样的单行规范化与长度
  上限处理，空标题报用法错误且不修改现状。
- 写入 `source: "user"` 后标题永久钉死：后续不再调度自动标题，且任何在途模型标题请求在
  写盘前重新读取 sidecar，发现已是 `source: "user"` 即丢弃结果，保证慢响应绝不覆盖用户改名。
- `/rename` 在当前会话尚无持久化会话文件（如 `--no-session`）时明确提示不可用，不创建孤儿
  sidecar。

### Prompt、语言与输出规范化

- 系统指令固定为英文常量，明确要求 `Use the language of the messages.`：标题语言跟随
  用户消息内容的语言（中文对话出中文标题，即使 UI 切到英文；英文对话出英文标题），**不跟随
  UI locale**（UI locale 边界见 [Bilingual Product UI](2026-12-31-bilingual-product-ui.md)）。
- 分别给出 CJK 字符数与非 CJK 词数目标（如 CJK 约 16–20 字、非 CJK 约 6–8 词），要求只输出
  一行纯文本，无引号、Markdown、代码围栏、解释或前后缀。
- 结果只读 `done.message.content`（`Provider` 已把 display reasoning 分流到独立事件），
  并做防御性清洗：剥离 `<think>...</think>` 片段、首尾成对引号、代码围栏标记与控制字符，
  合并换行和多余空白为单行，按 UTF-8 字节上限（如 120 字节，超出在边界处截断加 `…`）收敛。
- 若 `finishReason` 属于 `length`/`max_tokens`/`incomplete` 且没有可用正文、或清洗后为空串，
  视为生成失败并保留 `preview` 兜底——绝不把半截思考链或解释文字显示成标题。

## Alternatives considered

**把 `session-title` 作为新记录类型追加到会话 `.jsonl`，再在 `listSessions` 从文件尾反读。**
这是讨论中先提出的方案（贴近 DSH 的 `session/title` append-only 事件模型，见
[DSH session-title 文档](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/docs/subsystems/session-title.md)，commit `c66d095`）。
核对 Cooper 现有 `session.ts` 后发现：已安装的旧版本对未知 `type` 会置 `evidenceDowngraded`
并把 `not-started` 恢复降级为 `unconfirmed`，还会抢 `SessionWriter` 排他锁，故放弃。

**为带标题的会话提升 header `version`（如 version 4），让旧二进制拒绝打开。** 旧版
`parseHeader` 会直接抛 `Unsupported session version`，使用户在多版本并存或 `cooper rollback`
时完全打不开新会话——仅为一个侧栏展示标题付出这个代价过大。

**未配置辅助模型时标题只允许回退免费截断 `preview`（不调用主模型）。** 讨论中基于成本保护
提出过该选项；用户拍板“没有提供辅助模型时走会话模型（一个标题花不了多少钱）”，因此采用
回退 `primary` 生成标题。与运行时失败降级区分开：配置缺失回退是调用主模型，运行时失败则
不再二次调用、直接用 `preview`。

**每次用户消息后刷新标题（all-prompts）。** 标题更贴近完整对话，但每次调用都产生费用和
并发写竞态；用户明确实验期只做首次消息生成，后续再调整。

**标题语言跟随产品 UI 语言。** 标题描述的是会话内容而非界面控件，跟随用户消息语言更符合
用户预期（也与 DSH 标题 prompt 的 `Use the language of the messages.` 一致）；UI 切换
语言不应重写已落盘的标题数据。

## Acceptance criteria

- 首条真实用户消息写入会话后，交互式 TUI/Desktop 在后台异步发起一次 `title` 槽位模型调用
  （`tools: []`、无 `continuation`、不进 `messages`），主对话流式输出不被阻塞或延迟；模型
  标题落盘后列表与窗口标题更新，未落盘前显示 `preview`。
- 未配置 `auxiliary.model` 时使用当前会话模型生成标题；配置后默认使用共享辅助模型。headless
  `-p` 默认不发标题请求。运行时超时/报错/空结果/`length` 无正文只回退 `preview`，不发生
  换连接或换模型重试，也不在后续用户消息上自动重试。
- 会话目录中的 `<id>.title.json` 正常存在时，`listSessions`、TUI `/sessions`、`--sessions`
  与 Desktop 侧栏/标题栏展示该标题；sidecar 缺失或内容为损坏 JSON 时静默回退 `preview`。
  同一 `.jsonl` 文件字节与 `loadSession()` 返回的 `integrity.skippedRecords`、`messages`
  不受标题写入影响；可用当前旧版 `admit` 逻辑验证 `.jsonl` 不含新增记录类型。
- 模型结果写盘前用户执行 `/rename 新标题`，最终 sidecar 保持 `source: "user"` 与用户标题，
  迟到模型结果不覆盖；`/rename` 后不再发起自动标题请求。标题请求返回时原 `<id>.jsonl` 已
  不存在则不写 sidecar。标题语言与用户消息语言一致，中文对话不生成英文标题（prompt 含
  对应指令并有解析测试）。
- `npm run typecheck` 与 `npm test` 通过；落地后更新 `docs/context-and-sessions.md` 与
  USAGE 中的会话列表/标题说明。

## Risks

- sidecar 文件与 `.jsonl` 生命周期不同步：若用户手动删除 `.jsonl` 而留下 `.title.json`，
  可能残留孤儿小文件。`listSessions` 只遍历现存 `.jsonl` 不会展示孤儿标题；写标题前检查
  `.jsonl` 存在可进一步减少孤儿；如未来新增删除会话命令需一并清理对应 `.title.json`。
- 低价模型若把推理文字混进正文（而非标准 reasoning 通道）或不遵守单行指令，清洗后仍可能
  得到不够漂亮的标题；通过清洗规则、长度上限与 `/rename` 手动纠正兜底，不用失败重试烧钱。
- 首条消息往往只是“你好”或简短开场（DSH 也承认信息少时只能给 best-effort 标题如
  `Greeting`）：实验期接受这类标题或截断预览，不在首版引入多轮刷新；后续若反馈不佳再评估
  基于前若干轮用户消息的有限刷新策略。
- 同一工作区同时被多个进程以非排他方式读取 sidecar 没有风险，但两个进程几乎同时写同一
  `<id>.title.json` 时依赖随机临时文件名 + `rename` 原子替换保证文件不损坏（last-writer-wins）；
  会话 `.jsonl` 本身的排他锁已限制活跃写者数量。
