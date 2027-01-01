# Agent Note: Two-tier primary model selection (`fast` and `pro`)

Status: implemented

## Problem

Cooper 原先的实验性模型档位写死了 `sera` / `cher` / `thr`（Seraphina / Cherubina / Thronia），同时渗入配置 schema、CLI `--tier`、TUI/Desktop 的 `/sera` `/cher` `/thr` 命令与下拉以及会话 JSONL 中持久化的 `ModelSelection.tier`。

用户心智里主对话实际只用两档：任何时候都愿意用的便宜大碗模型（flash 类），以及重大规划或高难问题调查才用的 pro 级模型；不会把任务细分成三档或四档。此外原实现强制档位与兜底窗口不少于 256,000 tokens，排除了部分较小窗口的低价模型；且在会话持久化上存在一个回滚陷阱——`session.ts` 校验 `checkpoint` 或 `model-selection` 记录里的 `modelSelection` 失败时会跳过该记录并置 `evidenceDowngraded = true`（使 `loadSession()` 把本可判定为 `not-started` 的中断工具调用降级为 `unconfirmed`，并丢弃整个压缩 checkpoint）。仓库支持多版本安装与 `cooper rollback`，已安装的旧二进制只认 `sera/cher/thr` 枚举，若直接写入 `"fast"`/`"pro"` 到 `tier` 字段就会触发上述数据丢失与恢复语义降级。

## Decision

### 两档模型与参数

- 主对话模型档位收敛为固定两档 `fast`（日常便宜大碗）与 `pro`（重大规划与高难攻坚），`modelTierSchema` 为 `z.enum(["fast", "pro"])`，`modelTierNames` 为 `{ fast: "Fast", pro: "Pro" }`。两档共享主连接的 `protocol`、`baseURL`、`apiKey`，各自可配置 `model`（必填）、`displayName`、`reasoningEffort`、`contextWindow`、`maxOutputTokens`、`imageInput`；`modelTiers` 与每个 `modelTier` 保持 `z.strictObject`（拒绝档位内 `apiKey` 覆盖与未知档位键）。
- 两档未显式指定 `reasoningEffort` 时暂定默认 `"high"`（`DEFAULT_TIER_REASONING_EFFORT`）。显式配置的 `entry.reasoningEffort` 在配置加载时经 `validateModelRequest` 严格预检，不支持则直接报错；默认推断的 `"high"` 若被协议/端点规则判定不支持（例如 `api.anthropic.com` 上的旧模型），回退为 `undefined`（provider 默认）并写入 `settingsWarnings` 提示显式配置可消除该告警，不让默认值阻断老模型启动。顶层兜底 `fallback` 的 `reasoningEffort` 保持 `undefined`（沿用顶层模型原有行为）。
- 顶层 `model` 继续必填，作为未配置档位或未选档位时的兜底（内部 `tier: null`）。选择顺序为：`--tier` > 会话保存的有效选择 > `defaultTier` > `"fast"`（配置了档位时）。`defaultTier` schema 为 `z.enum(["fast", "pro"])`。
- Desktop 输入框旁档位下拉与 `/fast`、`/pro` 命令只在配置了档位项时展示已配置的 `fast`/`pro` 项（不含 `base` 第三项）；未配置任何档位项时 `modelTierOptions` 为空、显示普通模型文本。`modelTiers` 配置了 `defaultTier` 但对应档位未配置 `entries` 时，选中该档回退顶层模型（`tierFallback: true`，`describeModel` 显示 `Fast (fallback: ...)`）。`connection.ts` 的 `hasTiers` 仅在配置了实际档位项或 `defaultTier` 时为 true，模型设置弹窗在生效档位为 `fast`/`pro` 时修改对应 `modelTiers.<tier>.model` 而不动顶层 `model`。

### 窗口校验

删除 `MIN_TIER_WINDOW`（256,000）硬下限，只保留 `contextWindow` 为正整数与 `maxOutputTokens < contextWindow` 校验。窗口预算、切档/恢复时的 `modelBudget()` 估算与用户确认压缩流程（`model-transition.ts`、`compactForModel()`）不变。`transitionMessage()` 新增可选 `locale` 参数（默认 `"en"` 保持原文不变），TUI 与 Desktop 的超预算确认弹窗传入当前界面 locale 显示本地化文案；TUI 的 `ModelConfirmationPanel` 按钮与快捷键提示同样本地化。

### 命令与 CLI 入口

- TUI 与 Desktop 均提供 `/fast`、`/pro` 两个斜杠命令（`COMMANDS` 与 `DESKTOP_COMMANDS` 由 `modelTierNames` 生成），走原有超预算估算、确认压缩与 `setModelTier`/`switchTier` 流程。
- `--tier` 只接受 `fast` 或 `pro`；其他值（含 `sera`/`cher`/`thr`）报错 `Invalid --tier "...". Use fast, pro.`；`--help` 文本更新为 `select fast | pro`。
- `/sera`、`/cher`、`/thr` 不再出现在命令注册表、帮助和候选补全中。用户手动输入时（走 `parseCommand` 的 `unknown` 分支），若名字匹配 `isLegacyModelTier` 则返回本地化的迁移提示（`tier.retiredCommand`：`/sera has been retired. Use /fast or /pro instead.` / 中文对应文案），不切换模型、不猜测映射。

### 旧 `config.json` 的兼容与废弃告警

`parseSettings` 在 `collectUnknownKeys` 和 `settingsSchema.safeParse` 之前预处理：

- `modelTiers` 对象中包含 `sera`/`cher`/`thr` 键时，将这些键删除并写入 `warnings`（说明已废弃忽略、应改名为 `fast`/`pro`，改名前回退顶层模型），不猜测把 `cher` 映射成 `fast` 或 `pro`。同对象中的 `fast`/`pro` 键照常保留生效。
- `defaultTier` 为 `sera`/`cher`/`thr` 时删除并写 warning（默认档回退 `"fast"`）。这样含旧键的 `config.json` 不会卡在 `strictObject` 校验失败上导致启动崩溃。

### 会话 JSONL 的前向/后向兼容写法

不改 header `version`（仍是 3），不新增记录类型（仍是 `model-selection` 与 `checkpoint`），只在 `selection`/`modelSelection` 对象结构上兼容：

- **写入**：`SessionWriter.appendModelSelection` 和 `appendCheckpoint` 统一经 `toStoredModelSelection()` 投影：持久化对象里 `tier` 恒写 `null`，只要内存 `ModelSelection.tier` 是非空字符串（`"fast"`/`"pro"`、旧标签 `"sera"`/`"cher"`/`"thr"` 或未来未知档位标签）就写 `tierId: selection.tier`；仅当 `tier` 为 `null`（基础模型）时不写 `tierId`。其余 `model`、`reasoningEffort`、`contextWindow`、`maxOutputTokens`、`inputLimit`、`imageInput` 照常写入。
  已验证旧二进制的 `modelSelectionSchema`（`z.object` 非 strict，`tier` 为 `z.enum(["sera","cher","thr"]).nullable()`）对这些记录 `safeParse` 返回 `success: true`：接受 `tier: null` 并剥离未知字段 `tierId`，不会丢 checkpoint 或置 `evidenceDowngraded`。
- **读取**：`parseStoredModelSelection()` 接受 `tier` 为任意字符串或 `null` 以及可选字符串 `tierId`，返回内存 `ModelSelection`（`ModelSelection.tier` 类型为 `string | null`），`tier` 取值优先级为 `tierId ?? tier`。
  - `tierId` 或旧 `tier` 为 `"fast"`/`"pro"` 时，恢复逻辑优先按当前配置解析对应档位 entry。
  - 若保存的档位在当前配置中没有 entry（例如旧档名 `"sera"/"cher"/"thr"`，或被删掉的 `fast`/`pro`），且传入的 `saved` 快照与所选 `tier` 匹配，`selectModelTier(config, tier, saved)` 使用该会话记录里的完整模型与预算快照（`model`、`contextWindow`、`maxOutputTokens`、`reasoningEffort`、`imageInput`）恢复，`modelSnapshot: true`，不猜映射到新档；若当前配置缺 `fast`/`pro` 定义则 `tierFallback: true` 在 `describeModel` 中标明 `fallback`。
  - `selectModelTier` 增加第三个可选参数 `saved?: ModelSelection`；`index.tsx` 启动恢复、TUI `/resume` 与 `/reload`/`/config` 保存、Desktop `createChat`/`saveConnection` 均传入当前保存的 `modelSelection` 作为 `saved`。
  - `Config.modelSnapshot` 为 true 时，`createProvider()` 仍把 `modelSelection` 作为 `modelOptions` 传给适配器（即使 `tierFallback` 为 true），使快照中的 `maxOutputTokens` 和 `reasoningEffort` 真正作用到请求上。
  - 内存中 `ModelSelection.tier` 为旧名（如 `"sera"`/`"cher"`）或未来未知非空标签时，写回 JSONL 同样投影为 `tier: null` + `tierId: <该非空标签>`，快照字段保留。连续多次持久化再 `loadSession` 恢复时，`parseStoredModelSelection` 每次都从 `tierId` 还原出同一非空标签，`selectModelTier(config, label, saved)` 持续命中 `fromSaved`（`saved.tier === selected`）快照分支而绝不退回 `tiers.fallback`；旧二进制仍因剥离 `tierId` 而正常解析。

相关关系：本 Note 的档位命名、默认档、窗口下限与命令部分取代 [Experimental Model Tiers](../feature/2026-11-14-experimental-model-tiers.md) 中的对应条款（预算估算、确认压缩、`model-switch` checkpoint 提交顺序与续传边界仍由该 Note 约束，两篇交叉链接）。辅助任务（review/summary/title）的配置化跨厂商路由已在 [Cross-provider auxiliary task model routing](./2026-12-31-auxiliary-task-model-routing.md)（implemented）落地。

## Alternatives considered

**保留三档 `sera/cher/thr`（或扩展到三到四档）。** 用户心智只有日常便宜档与高难攻坚档两档；增加档位只会增加 UI 选择负担和任务—档位匹配成本。

**档位 key 用 `low` / `high`。** 讨论中曾推荐过；用户最终选定 `fast` / `pro`，更贴近使用场景，也避免与 `reasoningEffort` 的 `"low"`/`"high"` 值重名。

**用单一 `/tier fast|pro` 命令替代逐档命令。** 用户认为 `/fast`、`/pro` 一键直达更方便，实现也直接，故采用 `/fast` 与 `/pro`。

**保留 256K 窗口硬下限。** 会把 128K 等窗口的低价 Flash 模型挡在门外，而 `contextInputBudget()` 对任意正窗口都有安全计算，超预算场景本就有确认压缩流程处理，故取消。

**把 `"fast"`/`"pro"` 直接写进现有 `ModelSelection.tier` 字段。** 新版放宽枚举后可读，但旧版二进制校验失败会丢弃整个 compaction checkpoint 并置 `evidenceDowngraded = true`（导致恢复时 `not-started` 降级为 `unconfirmed`），破坏多版本与 `rollback` 兼容，因此用 `tier: null` 加 `tierId` 写入。

**旧标签写回 `tier` 字段（仅 `"fast"`/`"pro"` 写 `tierId`）。** 旧三档名虽能通过旧枚举，但未来未知标签写进 `tier` 同样会触发旧二进制 `z.enum` 校验失败并丢 checkpoint；若对非 `fast`/`pro` 标签既不写 `tier` 又不写 `tierId`，新二进制二次恢复会把标签读成 `null` 而回退 `tiers.fallback` 模型。统一 `tier: null` + 任意非空 `tierId` 同时满足旧 schema 容忍与多轮快照往返稳定。

**把旧 `sera/cher/thr` 配置键静默猜映射成 `fast`/`pro`。** 无法可靠判断用户原来的 `cher` 对应今天的 `fast` 还是 `pro`，猜错会把高成本模型当日常档用或反之；改为明确 warning + 忽略并回退顶层模型。

## Consequences

- 配置了 `modelTiers` 的用户升级后若仍用旧键，启动/重载会收到 warning，本次回退顶层 `model`（或新 `defaultTier`）运行；改成 `fast`/`pro` 后立即生效。
- 旧版本二进制打开新版写过的会话时不会因 `modelSelection` 校验失败丢 checkpoint 或触发恢复降级；但旧二进制恢复时读到的是 `tier: null` + 快照字段，若继续发起对话会按它自身的 `tier: null` 语义回退顶层模型（符合预期的兼容降级，不损坏历史）。
- 内存 `ModelSelection.tier` 与磁盘 `tier`/`tierId` 的转换集中在 `model-selection.ts` 的 `toStoredModelSelection`/`parseStoredModelSelection` 与 `session.ts` 的 `admit`/写入器中，不散落在调用方手工拼装。
- `selectModelTier` 仍通过返回覆写后的 `config.model`/`maxOutputTokens`/`context` 供现有循环使用；把主循环 `modelOptions` 进一步改为显式逐请求参数不属于本次变更，未改动主循环 wire 请求（主循环测试断言保持不变）。
- 当前 UI 只在 `/fast` `/pro` 与下拉切换档位、在 Desktop 模型设置弹窗改当前激活档位的 `model`，不能定义/编辑档位结构本身；结构化档位编辑器提案见 [配置体验与统一设置目录](../../proposed/feature/2026-12-31-config-experience-and-settings-catalog.md)（`proposed`，未落地前本 Note 的 UI 现状描述保持不变）。非档位基础模型的顶层 `reasoningEffort` 配置键也在该提案中。

## Verification

- [档位测试](../../../../apps/cli/test/model-tiers.test.tsx)覆盖 `fast` 默认/`pro` 覆盖、`defaultTier`/`--tier`、缺失档回退、128K 窗口不再被拒、`maxOutputTokens < contextWindow`、严格拒绝档位内 `apiKey` 与未知档位键、默认 `"high"` 与 Anthropic 旧模型回退 warning、显式不支持 effort 报错、三协议 wire 参数（主对话 `high` + 档位上限，辅助 `purpose` 请求独立 `low` + 4096 且不继承主档/不泄露 `showReasoning` summary）、中断 checkpoint 恢复、`tier: null` + `tierId` 经旧版 schema `safeParse` 通过、旧 `tier: "cher"` 会话写回带 `tierId` 且不丢 checkpoint、旧 `"sera"` 快照经四轮持久化与恢复仍保持原快照模型不退回 `fallback`、缺配置 `pro` 用保存快照兜底、headless 超限退出码 1 不改文件、TUI `/fast`/`/pro` 确认压缩切换与 `/sera` 废弃提示；[Core 档位存储测试](../../../../packages/core/test/model-selection.test.ts) 覆盖 `fast`/`pro`/旧三档/未来标签的 `tierId` 往返投影与 `tier: null` 省略 `tierId`。
- [Core 辅助参数 wire 测试](../../../../packages/core/test/auxiliary-params.test.ts) 用真实本地 HTTP mock 验证三协议辅助请求忽略构造器 `modelOptions`，Anthropic 辅助请求不附带 `display: "summarized"`（且 `none`/`minimal` 映射为 `low`），Responses 辅助请求不带 `summary: "auto"`，reviewer 端到端发送 `reasoning_effort: "low"` 与 `max_completion_tokens: 4096`。
- [Core 会话锁/恢复测试](../../../../packages/core/test/session-v2.test.ts) 验证带 `tierId` 的 `model-selection` 记录存在时 `skippedRecords === 0` 且中断工具恢复仍为 `not-started`（证明 `evidenceDowngraded` 未被置位），并用非法 `selection` 负面对照确认 `unconfirmed` 分支本身有效。
- [Desktop 运行时测试](../../../../apps/desktop/test/runtime.test.ts) 与 [连接测试](../../../../apps/desktop/test/connection.test.ts) 覆盖两档下拉仅含已配置 `fast`/`pro`（无 `base` 项）、`/fast`/`/pro` 切换与参数 Usage 报错、`/sera`/`/cher`/`/thr` 迁移提示不改模型、档位 Model ID 编辑保留顶层 `model`、默认档变更后恢复旧会话原档，以及 128K 小窗口档位的超预算确认压缩/取消与恢复。
- 批次 2 一并落地的辅助请求参数修复（属于 [Cross-provider auxiliary task model routing](./2026-12-31-auxiliary-task-model-routing.md) 的地基部分，命名连接与任务槽位已在后续批次按该 Note 实现）：`ChatRequest.purpose` 扩展为 `"summary" | "review" | "title"` 并支持显式 `reasoningEffort`/`maxOutputTokens`。批次 2 当时让 `createAutoReviewer` 默认发 `low`/4096、`summarizeMessages` 固定发 `low`/4096；自辅助任务路由批次起，两者的模型、effort 与输出预算改由 host 的 `auxiliary.tasks.review` / `auxiliary.tasks.summary` 槽位 resolver 统一解析后传入（`createAutoReviewer` 与 `summarizeMessages` 仍保留相同参数默认值供直接调用者使用）。
