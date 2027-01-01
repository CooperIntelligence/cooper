# Agent Note: 配置体验与统一设置目录（Settings Catalog、分层状态与预设引导）

Status: proposed

## Problem

用户反馈（已整理为 [Issue #81](https://github.com/CooperIntelligence/cooper/issues/81)）：Cooper 的配置入口建立在「`config.json` 已存在、用户已经知道字段名」的前提上做修改补救，而不是帮助用户从一开始就理解并搭建自己的环境；设置界面只覆盖不填就跑不起来的最小字段，保证了可回退启动，却没有呈现仓库预期的标准用法。

本提案的调查起点是 `d82abe5` 的源码核查，并已在 PR #85 评审后对照包含 #82/#83 的当前 `main`（`origin/main` = `264ca6f`）逐项复核。#82/#83 已经顺手修掉了其中一部分小问题（`context.summaryModel` 已从 TUI `FIELDS` 移除、`USAGE.md` 的编辑器清单已改为 12 项、`auxiliary.tasks.<task>.contextWindow` 已支持、辅助任务对不支持 effort 的模型改为省略参数），下述结构性缺口在 `264ca6f` 基线上成立；其中第 4、6 条列出的部分局部 bug 此后已于 2027-01-01 由 PR #86/#87/#88 先行修复（详见本节末「局部 bug 修复进展」），尚未落地的结构性缺口以进展小节末段为准：

1. **最小四元组是架构门禁，而 UI 只教了这四项**。`protocol`/`model`/`baseURL`/`apiKey` 在 [settings.ts](../../../../packages/host/src/settings.ts) 的 schema 中均为 `optional`，但 [config.ts](../../../../packages/host/src/config.ts) 的 `resolveConfig` 强制四者齐全；按 [Single Provider Configuration Source](../../implemented/architecture/2026-11-11-single-provider-configuration-source.md)，环境变量与 `--model` 等逐字段覆盖被刻意禁用。TUI onboarding 从零创建只写这 4 个键（外加可选 `context.window`），Desktop `#model-setup` 弹窗只有这 4 个输入框。仓库 README 主推的 `fast`/`pro` 分工与跨厂商 `auxiliary` 辅助路由在 UI 里无法从零建立；未配 `modelTiers` 时 Desktop 档位下拉根本不渲染。
2. **主对话思考强度与多项能力被 schema、provider 构造或 UI 锁在墙后**。`settingsSchema` 共 **18 个顶层键**（17 个非废弃顶层键 + 1 个废弃顶层键 `reviewModel`，另在非废弃顶层键 `context` 内有 1 个废弃子键 `context.summaryModel`；非废弃键中包含 2027-01-01 新增的 `autoTitle`）。当前 `main` 的 TUI [config-editor.tsx](../../../../apps/cli/src/config-editor.tsx) 的 `FIELDS` 有 **12 个**字段（在 `d82abe5` 时为 13 个含 `context.summaryModel`，#82 已移除该废弃项；但仍一次只渲染 1 个字段、无字段清单与位置指示，`model`、数字项与 `context.*` 数值项无说明 hint，布尔项仅有 `true or false` 占位提示）；Desktop 模型弹窗硬编码 4 个输入框（`/config` 在 Desktop 只是打开这同一个弹窗，`/status` 常规 6 行、有权限告警时 7 行）。`imageInput`、`webSearch`、`defaultTier`、`modelTiers`、`permissions`、`auxiliary` 在两端表单均不可编辑。主对话基础模型（非档位 `tier: null`）的 `reasoningEffort` 既没有顶层配置键，[provider.ts](../../../../packages/host/src/provider.ts) 的 `createProvider` 也只在 `config.modelSelection?.tier` 非空（OpenAI Chat 另看 `config.context.maxOutputTokens`）时才传 `modelOptions`，所以非档位模型即使 `modelSelection.reasoningEffort` 有值也到不了线上。core [budget.ts](../../../../packages/core/src/context/budget.ts) 支持的 `pruneAt`/`summarizeAt`/`targetAfterSummary`/`hardLimit`/`keepRecentToolResults` 被 `contextSchema` 当未知键警告剥离，**手写 JSON 也调不了**。
3. **多处手抄字段表必然漂移，且测试没有防漂移契约**。`settingsSchema`、手工镜像的 `KNOWN_SHAPE`、[config.ts](../../../../packages/host/src/config.ts) 的 `ConfigKey`/`sources`（仅 13 键，未覆盖 `imageInput`/`mode`/`permissions` 等；`autoTitle` 后已补入）、TUI `FIELDS`、Desktop `model-setup.ts` DOM 与两份 `/status` 各自维护。提交 `a5eb85d`（`fast`/`pro` 双档与 `language`）与 `f16e3ca`（`auxiliary` 并废弃 `context.summaryModel`）在 2026-12-31 同日合入：前者给 `FIELDS` 加了 `language` 却漏了同批的 `defaultTier`/`modelTiers`，后者只改了 i18n 文案与 hint 映射、未纳入 `auxiliary` 并继续保留 `context.summaryModel`（该键后由 #82 `c2c22ea` 移除）。[onboarding.test.ts](../../../../apps/cli/test/onboarding.test.ts) 用 `toEqual` 钉死新文件恰好 4 键，[reload.test.tsx](../../../../apps/cli/test/reload.test.tsx) 用方向键次数钉死字段顺序，[settings.test.ts](../../../../apps/cli/test/settings.test.ts) 名为 `"loads every field"` 的 fixture 实际只有 8 个键，`OnboardingApp` 与 Desktop 设置弹窗 DOM 无组件级行为测试。
4. **静默失效与误导性保存/重载**：
   - Desktop 在 [connection.ts](../../../../apps/desktop/src/connection.ts) 中丢弃 `loaded.warnings`，`config.settingsWarnings` 在 `apps/desktop/src` 零引用；键名拼错、废弃迁移、`webSearch` 因环境变量缺 key 被关闭、档位默认 effort 回退全部静默不可见。MCP `statuses`/`warnings`、Skills `warnings` 在 Desktop 同样不可见。（注：Desktop 的 `settingsWarnings`、MCP 与 Skills 警告可见性已于 2027-01-01 由局部修复先行落地，见下方进展。）
   - TUI `saveConfig`（[cli/app.tsx](../../../../apps/cli/src/app.tsx)）未调用 `reloadRules`：外部改了 `permissions` 后在 `/config` 改其他项保存会提示「已保存并应用」，但运行中的权限规则未更新。`saveConfig` 用 `parseSettings(values)` 校验副本却把未清洗的原始 `values` 写盘：`mode: "auto"` 在 `parseSettings` 中只 warning 不抛错，于是被写入文件但下次启动又被忽略（当前会话也不会变 Auto）。（注：`/config` 保存同步应用权限规则、`/reload` 权限原子提交与 `mode: "auto"` 写盘清洗已于 2027-01-01 落地，见下方进展。）
   - 会话态与持久默认态混用同一提示：`/plan` 等模式命令与 `/fast` `/pro` 只作用于当前会话（不写 `config.json`），`/config mode` 只改下次进程启动默认（`/clear` 也不改当前模式），`defaultTier` 在 `/reload` 后不影响当前会话档位（但 `/clear` 新会话会采用新 `defaultTier`），而保存成功提示统一为 `Configuration saved and applied`。
   - 字段编辑器此前把未设置显示为字符串 `default` 而非真实默认值、暂存时不校验数字/布尔格式（真实默认值显示与数字/布尔暂存内联校验已于 2027-01-01 修复）；仍缺一次可见的字段清单/位置指示与模板引导，Desktop 打开配置文件入口虽已补齐但仍只有 4 个表单字段。
5. **连接探测浪费了 `/models` 列表且未覆盖常见服务商用法**。`probeEndpoint`（[onboarding.ts](../../../../packages/host/src/onboarding.ts)）请求 `GET /models` 后立刻 `cancel()` 响应体，只判 `response.ok`（2xx）；用户必须盲填模型 ID。onboarding 文案虽提到 DeepSeek/gateways，模型示例却是 `gpt-4o-mini`、地址 placeholder 恒为 `https://api.openai.com/v1`（Anthropic 除外）；未知模型（如内部版 `k3.2-flash`）窗口按 200,000 (`assumed`) 推断、`imageInput` 默认 `false`，UI 均不给提示或开关。
6. **配置损坏时的恢复是外部手改死胡同且报错可能引用原文**。TUI 只对 `IncompleteConfigError` 进引导，任何 JSON 语法错误、`strictObject` 多余键（手写 `modelTiers`/`auxiliary` 最易踩中）在交互 TTY 也直接退出进程，且进引导前的 `warnings` 不打印；引导缺 `protocol` 时 `keyScope.protocol` 初值为 `undefined`，baseURL 提交恒清空预填 `apiKey`；Esc 任意步直接退出进程，且向导全英文。Desktop 遇 `invalid` 隐藏表单、Test 和 Save，只给「打开配置目录」（非文件本身）与「重新检查」，而正常状态反而没有配置目录/路径入口。同时 `settings.ts` 在 `JSON.parse` 失败时特意抛固定文案而不回显原生 `SyntaxError.message`（注释明确指出原生解析错误会引用文件内容，可能夹带凭据）——任何把原始解析报错或原文 JSON 经 IPC 透给界面的恢复设计都会踩泄密钥风险。（注：本条中「引导前不打印 warnings、缺 `protocol` 误清预填 `apiKey`、Esc 任意步退出进程、Desktop `invalid` 隐藏表单/无路径与文件入口」已于 2027-01-01 修复；TUI 非 `IncompleteConfigError` 的原地修复菜单与向导本地化仍未落地。）
7. **配置面分散在不同文件与作用域，界面没有统一导航**：
   - 权限规则：用户 `config.json` 的 `permissions` 数组（元素严格为 `{action, resource, effect}`，见 [config.ts](../../../../packages/core/src/permission/config.ts)）允许 allow/ask/deny；项目 `.cooper/permissions.json` 与 `.cooper/permissions.local.json` 文件顶层还必须是 `{"permissions": [...]}` 包装对象，且只允许 ask/deny（allow 丢弃告警，见 [files.ts](../../../../packages/core/src/permission/files.ts)）。文档未给这两个文件的内容示例，也没有规则查看/试算界面。
   - MCP：存于 `mcp.json`（顶层 `mcpServers`），项目级默认不加载（Rule 17）；Desktop 硬编码 `loadProject: false` 且从不展示 `mcp.warnings`。
   - Skills：扫描 `.cooper/skills`、`.agents/skills` 固定目录，`config.json` 无对应键，改后需重启且 `/reload` 不重扫。
   - 指令文件：`COOPER.md` / `AGENTS.md`（用户级 Cooper home 与项目根），`COOPER.md` 在 `USAGE.md` 完全未提及，`/reload` 不重读。

早期 [Reload User Configuration Between Turns](../../implemented/feature/2026-11-12-reload-user-config.md) 为了遮罩密钥、草稿暂存与整份原子写而拒绝「在 TUI 打开裸 JSON」——底层写入原语（原子替换、fsync、乐观并发比对、POSIX 0600/0700）是对的，但它默认由手写固定字段表承担「可发现性」职责，而后来的功能并未回到这张表。本提案解决的是**配置信息架构与元数据单一事实源**，不是推翻单配置来源、密钥不进渲染层或原子写安全边界。

### 局部 bug 修复进展（截至 2027-01-01；本 Note 继续保持 proposed）

在 `0.2.1-alpha.2` 发布前，本 Note 第一期中列出的部分独立 bug 已作为局部修复先行合入 `main`（各自由对应 `implemented` owner Note 承接，**不转移本提案的设置目录与设置中心设计所有权，本 Note 不迁入 `implemented/`**）：

- **权限与配置原子提交、档位快照持久化**（PR #86）：TUI `/reload` 与 `/config` 共用先纯加载候选规则、在激活点一次性提交权限规则与模型的管线（保留 `flagRules` 与内存 `SessionGrants`；失败/取消均保留旧模型与旧规则）；`/config` 保存同步应用权限规则；写盘前清洗 `mode: "auto"` 并在写盘成功后提示；`imageInput` 变化触发 provider 重建；显示真实默认值与数字/布尔暂存校验；非空 `tierId` 持久化多轮恢复不退回 fallback；`package-validation.yml` 与 `release.yml` 均恢复 CI 运行 `model-tiers.test.tsx`。Owner：[Reload User Configuration Between Turns](../../implemented/feature/2026-11-12-reload-user-config.md)、[Two-Tier Model Selection](../../implemented/architecture/2026-12-31-two-tier-model-selection.md)。
- **非档位预算预留、checkpoint 精简与自动标题开关**（PR #87）：非档位 Anthropic 预算输出预留对齐实际 `max_tokens` 并加 25% 窗口软封顶（wire 不变）；同一轮 `prepareContext` 只写一份 checkpoint；`run-end` 失败落脱敏 `errorDetail`；新增顶层 `autoTitle`（默认 `true`，`false` 时重载后关闭自动标题）。Owner：[Compaction Livelock and Wire Budget Alignment](../../implemented/bug-fix/2026-12-31-compaction-livelock-and-wire-budget-alignment.md)、[Experimental Session Title](../../implemented/feature/2026-12-31-experimental-session-title.md)。
- **Desktop 配置恢复、警告可见与首次引导止错**（PR #88）：Desktop 展示脱敏后的配置/MCP/Skills 警告，常驻配置路径与封闭枚举「系统编辑器打开 / 打开目录 / 重新读取」入口；`invalid-schema` 显示表单与内联错误（密码框不回显密钥、明文 `apiKey` 与配置原文不下发 renderer），`invalid-json` 给脱敏提示与三动作；`saveConnection` 捕获 `CompactCancelledError` 保持磁盘/内存不变并给中性提示；TUI 引导不再误清预填 `apiKey`、Esc 支持回退且首步需二次确认才退出、进引导前在 TTY 打印配置警告。Owner：[配置恢复与首次引导的密钥安全及止错边界](../../implemented/bug-fix/2027-01-01-config-recovery-and-onboarding-safety.md)。
- **公开 Desktop 预览包进入 Release 资产**（PR #89）：与配置体验无直接关系，但同属本次预览发布批次，见 [Windows Desktop Preview Installer in Public Releases](../../implemented/process/2027-01-01-desktop-preview-release-assets.md)。

**上述局部修复后仍未落地、继续由本 `proposed` Note 跟踪的内容**：纯叶子 `settings-schema.ts` 与 `settings-catalog` 目录及 schema↔目录契约测试、`scope` 四值在统一目录表单中的分层展示与「当前会话」卡片、目录驱动的分组设置中心（替代 12 项单字段轮换与 4 字段弹窗）、服务商预设与默认推荐参数、`GET /models` 列表点选、顶层 `reasoningEffort` 与非档位 `createProvider` 门控改造、放行 `context.pruneAt` 等阈值键、`modelTiers`/`auxiliary`/`webSearch`/`permissions` 结构化编辑器与权限试算器、统一 host 保存管线的抽取共用与 `appliedNow`/`deferred` 返回、TUI 非 `IncompleteConfigError` 的 `r/o/q` 原地恢复菜单与 `IncompleteConfigError` 预检清理、`/reload` 扩展热重连（MCP/Skills/指令）与重载范围提示的界面显式化、以及新文案与 `settingsWarnings`/警告正文的 `I18nKey` 本地化。

## Proposal

**一句话决策**：我们将建立 host 层唯一纯 TypeScript（零 `node:*` 依赖）的**设置目录（settings catalog）与结构化预设**作为表单、默认值展示、未知键形状和 `/status` 的共同事实源，用按「模型连接 / 模型分工 / 权限与审批 / 上下文与压缩 / 运行与界面 / 扩展与文件」分组的设置中心（TUI 与 Desktop 同源）和「连接预设 + 可选推荐搭配」分步引导替换现有的 4 字段门禁弹窗与 12 项单字段轮换器，同时统一保存/重载管线、打通警告与「外部编辑器修复 + 显式重读」的损坏配置恢复通道；我们接受维护一份显式元数据目录与更大界面代码面的成本，通过「推荐项与高级项分层折叠 + 稀疏写盘（未显式修改的默认值不落盘）+ 纯状态模块单测」控制复杂度与误配风险。

### 1. 保留不动的安全与协议地基（明确不 supersede 的边界）

- **单一配置来源与完整连接元组**（[single-provider-configuration-source](../../implemented/architecture/2026-11-11-single-provider-configuration-source.md)）：主连接 `protocol`/`model`/`baseURL`/`apiKey` 四元组仍全部必填、只从用户级 `config.json` 读取；`auxiliary.connections.<name>` 各自完整三元组；不支持从环境变量隐式读 API Key（含辅助连接 `apiKeyEnv`），不跨连接拼装字段；`withIsolatedSdkEnvironment` 保留。预设只预填非秘密的 `protocol`/`baseURL`/模型建议，密钥永远由用户显式输入。
- **原子写、乐观锁与密钥不进渲染层**：`writeSettingsDocument` 的临时文件、`fsync`、比对打开时读取的 `document.contents` 的乐观锁、`rename`（POSIX `0600`/`0700`）保持不变。密钥明文只存在于用户配置文件、主进程/TUI 宿主进程内存；**Desktop renderer 永远不接收已保存的明文 `apiKey` 或包含它的配置文件原文**（主连接与辅助连接一律只返回 `hasApiKey`；也不提供把 `config.json` 原始文本下发 renderer 的 IPC）。配置解析/语法错误提示**不回显原生 `JSON.parse` 的 `SyntaxError.message` 或文件源码片段**（避免解析器引用含凭据的原文），只给脱敏类别与行列号。warnings 文本不含密钥值。
- **硬规则不动**：
  - Rule 11：`auto` **仍不能**作为 `config.json` 持久默认 `mode`（持久默认只接受 `plan`/`ask`/`acceptEdits`）；`auto` 仍只能来自 `--mode auto` 或会话内显式命令/下拉。持久模式 `scope` 只在下次进程启动生效，`/clear` 与切换工作区均不重置当前进程模式（与两端现有 `clearConversation`/`newChat` 语义一致）。序列化前有底线清洗，保证任何路径都不把 `mode: "auto"` 写进文件。
  - 权限分层：`.cooper/permissions*.json` 仍只接受 ask/deny，allow 只能来自用户 `config.json` 的 `permissions`。
  - Rule 17：项目 `.cooper/mcp.json` 仍需显式信任（`--mcp-project`）；本提案**不**让 Desktop 自动加载项目 MCP（Desktop 改为显式展示「检测到项目 MCP 但未加载」提示与原因，不在本提案内修订 Rule 17）。任何重载都复用启动时固化的信任参数，绝不按运行中文件是否出现推断开启项目 MCP。若未来要给 Desktop 加项目 MCP 信任开关，必须单独修订 Rule 17。
  - Rule 18 / 15 / 16：会话内模式切换只追加 `<cooper-runtime>` 不改写系统提示；`displayReasoning` 与 `continuation` 边界；会话 JSONL append-only、授权只存内存。权限模式不作为会话权限状态持久化、不随 resume 恢复（Rule 11/16）；模型档位仅沿用既有 `model-selection`/`model-switch` checkpoint 持久化与恢复语义（`tier: null` + `tierId`），不授予任何额外权限。

### 2. 单一事实源：纯叶子 schema 模块与设置目录 `settings-catalog`

- **纯叶子模块（打包安全）**：新建 `packages/host/src/settings-schema.ts`，**只 import `zod` 与零 `node:*` 依赖的纯 TS 叶子常量模块**（禁止 import `node:crypto`/`node:fs`/`node:path`、禁止 import `./settings.js`、禁止 import `@cooper/core` 根桶或 `@cooper/host` 根桶——`settings.ts` 和 core 根桶都引了 Node API，会让 esbuild 以浏览器目标打 Desktop renderer 包时报错；纯枚举常量若当前只存在于 Node 模块，如 `commandShellKinds`/`providerProtocols`/`reasoningEffortSchema`，把纯字符串/zod 枚举定义下沉到纯叶子文件，由原 Node 模块 re-export 兼容）。该纯叶子文件导出纯 zod 子 schema 与 `settingsSchema` 共用的结构定义、`providerProtocols` 等枚举常量、`ShapeNode` 类型与未知键形状、`DEPRECATED_SETTING_PATHS`（值固定为 `["context.summaryModel", "reviewModel"] as const`）。`settings.ts` 改为从它 import 并 re-export `settingsSchema`/`providerProtocols` 以保持现有 import 方不变。
- **目录子路径导出**：在 `packages/host/src/settings-catalog.ts` 新建目录模块（零 `node:*`、语言文案只存 `I18nKey` 不在模块顶层调用 `t()`），在 `packages/host/package.json` 增加 `"./settings-catalog": "./src/settings-catalog.ts"`（与 `@cooper/host/i18n`、`@cooper/host/commands` 同一模式），TUI、Desktop 主进程和 Desktop 沙箱 renderer 都可安全 import。

目录条目（`SettingDescriptor`）固定包含：

- `path` 与 `kind`：原子标量字段（`string` / `secret` / `number` / `boolean` / `enum`）填唯一 `path`（如 `model`、`context.window`、`reasoningEffort`）并声明对应输入约束；复合对象/数组/记录/union 块（`shell`、`webSearch`、`permissions` 列表、`modelTiers.fast`/`pro`、`auxiliary` 块）统一用 `kind: "custom"` 挂专用结构化组件，并**必须在该描述符上显式列出 `subPaths: readonly string[]`**（列出它负责覆盖的全部配置子叶路径，如 `shell` → `["shell.kind", "shell.executable"]`、`webSearch` 的 provider/apiKeyEnv 子键、`permissions` 的覆盖约定），由契约测试保证无重叠、无遗漏（见下文契约测试口径）。
- `group`：六个固定分组之一（`connection` / `models` / `permissions` / `context` / `runtime` / `extensions`）。
- `labelKey` / `descriptionKey`：指向 `@cooper/host/i18n` 词典 key（渲染时经 `t(locale, key)` 解析，遵循双语 Note 的禁止模块顶层预翻译规则）。`descriptionKey` 必须解释「这个键控制什么、改错/不配会怎样」，不允许为空占位。
- `defaultDisplay`：`(locale, view) => string` 或纯值，第二参 `view` 是**非秘密展示视图类型**（不含 `apiKey` 或任何明文密钥字段，只含窗口/协议/模型/默认值等展示所需标量），返回**真实生效默认值文本**（如 `64,000`（`maxOutputTokens`）、`16,384`（`context.reserveOutputTokens`）、开启/关闭、当前推算窗口值附 `assumed` 标记），绝不返回裸 `"default"` 字符串。`required: true` 字段缺失时显示「必填，未设置」。
- `scope`：显式四选一，枚举本身就把生效时点区分开，文案不再混用：
  - `live-config`：写入 `config.json` 且立即作用于当前运行（连接、模型参数、上下文参数、shell、webSearch、language、持久 `auxiliary`/`permissions` 等）；
  - `process-default`：写入 `config.json` 的启动默认，**仅下次进程启动生效**，当前会话及 `/clear`/切换工作区均不改变（仅用于 `mode` 持久默认）；
  - `new-chat-default`：写入 `config.json`，下次进程启动或新会话（`/clear`）生效（仅用于 `defaultTier`）；
  - `session-only`：不写入 `config.json`，只改当前会话（模式切换、`/fast` `/pro`）。这类项**不**出现在持久配置字段编辑列表中，而在「当前会话」卡片显示并给切换入口。
- `applyRequirement`：`immediate` / `rebuild-provider` / `reload-rules` / `reconnect-extensions` / `restart-only`，供保存结果文案与重载逻辑共用。
- `level`：`basic`（分组首屏可见）/ `recommended`（推荐标准用法区，如双档分工、辅助任务）/ `advanced`（默认折叠的高级区）。
- `deprecated`：凡 `DEPRECATED_SETTING_PATHS` 中的字段标记 `deprecated: true`，**不进入正常可编辑表单列表**；只在「检测到废弃配置」迁移横幅中出现，提供「迁移到 `auxiliary.tasks.*` 并移除旧键」一键按钮（点击后在草稿中执行迁移映射并删除旧键，用户确认保存才落盘）。

与现有 schema/校验的关系：

- 纯 `settingsSchema`（zod）继续作为运行时格式校验权威（由 `settings-schema.ts` 构建、`settings.ts` 复用）；目录不重复发明正则规则，`kind: enum/number/boolean` 的约束从同一纯 schema 定义派生。
- **`KNOWN_SHAPE` 同源而非手抄**：`ShapeNode` 与 `collectUnknownKeys` 的形状定义放在纯叶子 `settings-schema.ts` 中，与 `settingsSchema` 同模块由同一子 schema 常量组装（保留 `z.record` → `{ dynamic }` 用于 `auxiliary.connections`，`modelTiers` 等严格对象的递归/非递归语义与原行为一致，`webSearch` 等显式子形状一致），并**显式包含 `DEPRECATED_SETTING_PATHS`（`reviewModel` 与 `context.summaryModel`）**——废弃兼容键只报迁移 warning，绝不因未知键检查多报 `unknown setting`。删除 `settings.ts` 里手抄的第二份键名镜像。`ConfigKey` 与 `config.sources` 扩展覆盖所有非秘密标量配置（含 `imageInput`、`mode`、`permissions` 计数来源等，按需标注来源），不再只有 12 键。
- **补全 core 已有能力的配置通路（小而明确的 schema/构造扩展）**：
  1. 新增可选顶层 `reasoningEffort`（`reasoningEffortSchema.optional()`）：映射进 `resolveConfig` 的 `fallback` `makeSelection` 的 `reasoningEffort`（缺省仍为 `undefined`），并做 `validateModelRequest(protocol, baseURL, model, effort, "reasoningEffort")` 加载期预检。**同时修改 [provider.ts](../../../../packages/host/src/provider.ts) 的 `createProvider`**：当 `config.modelSelection?.tier` 为空（非档位基础模型）且 `config.modelSelection?.reasoningEffort !== undefined` 时，向适配器传入仅含 `{ model: config.model, reasoningEffort: config.modelSelection.reasoningEffort }` 的 `modelOptions`（**不附带 `maxOutputTokens`**，并保留 `OpenAICompatibleProvider` 现有的 `config.context.maxOutputTokens` 分支原样不动）。这样非档位 `tier: null` 时 `reasoningEffort` 能真正到达 `stream` 请求（因为非 `purpose` 请求的适配器只读构造器 `modelOptions`），而未配置 `reasoningEffort` 时非档位的 `max_tokens`/`max_completion_tokens` wire 行为与现状**逐字节一致**。只改 `fallback` 而不改 `createProvider` 的门控是无效的。
  2. `contextSchema` 与 `resolveConfig` 正式放行 `pruneAt`、`summarizeAt`、`targetAfterSummary`、`hardLimit`、`keepRecentToolResults`（缺省仍为 `0.65 / 0.8 / 0.45 / 0.92 / 8`），并加跨字段迟滞校验：所有比例为 `(0, 1)` 内数值且满足 `pruneAt < summarizeAt < hardLimit` 与 `targetAfterSummary < pruneAt`，`keepRecentToolResults` 为正整数。同时 `resolveConfig` 的 `makeSelection` 计算 `inputLimit` 时把这些阈值一并传给 `resolveContextConfig`（目前只传了 `window`/`reserveOutputTokens`/`maxOutputTokens`），保证 `modelSelection.inputLimit` 与 `modelBudget().limit` 口径一致。它们在表单中放在「上下文与压缩 → 高级阈值」折叠区，配一键恢复默认（从 JSON 删除该键）。
- **契约测试防再漂移（非循环定义口径）**：新增测试用纯 schema 测试辅助函数枚举原子配置子叶路径集合 `S`——枚举规则在测试中固定：字符串/数字/布尔/枚举等原子标量叶子（含 `DEPRECATED_SETTING_PATHS`）计入 `S`；对象/union/记录容器本身不计入 `S` 而由其原子子叶计入（故 `shell`/`webSearch` 的子叶由各 `custom.subPaths` 覆盖）；数组类如 `permissions` 的元素叶不逐下标展开，而以约定的 `custom` 覆盖路径规则计入并在测试辅助函数中固定。断言：
  1. 「所有标量条目的 `path` ∪ 所有 `custom` 条目的 `subPaths` 合并」**恰好等于 `S` 且两两不重叠**（集合相等 + 无重复计数）；
  2. 测试内独立硬编码期望废弃集合 `new Set(["context.summaryModel", "reviewModel"])` 与 `DEPRECATED_SETTING_PATHS` 及目录中 `deprecated: true` 的条目集合精确相等（不靠目录自身过滤推废弃集合，避免漏标废弃也测不出的同义反复），且所有 `deprecated` 条目不出现在正常表单字段列表；
  3. `KNOWN_SHAPE` 由纯 schema 模块导出且顶层/嵌套键集合与 schema 及 `DEPRECATED_SETTING_PATHS` 一致（含动态 `connections` 形状测试），`config.sources` 覆盖全部标量配置路径。今后往 schema 加字段而不同步目录会直接测试失败。

### 3. 稀疏写盘、未知键保留与序列化底线（明确写哪些键）

- **`config.json` 保持稀疏**：目录显示真实默认值，但保存时**绝不把未改动的默认值写进 JSON**。只有用户显式设置/修改的键写入；把可选字段清空等价于删除该键，若父对象因此变空（如 `context: {}`）一并删除空父对象（修掉当前遗留空对象的问题）。
- **未在表单中的合法字段与未知键保留 + 序列化底线清洗**：沿用 `reload.test.tsx` 已钉住的「基于 `document.raw` 浅拷贝、只改用户显式修改的键」原则——用户在配置文件里手写的其他合法块或暂未识别的键不会被表单保存悄悄洗掉；但**编辑器自身禁止产生非法值**（`protocol`/`mode`/`language` 用枚举选择器，数字/布尔暂存前即时校验类型与正数约束，非法输入保留在原输入框内并显示行内错误，不进 draft）。此外在序列化前对候选对象做一次**底线清洗**（`candidate.mode === "auto"` 时 `delete candidate.mode` 并返回提示「已忽略文件中遗留的非法默认模式 auto」），因此即使原 `document.raw` 里已有手写的 `"mode": "auto"`，保存任何其它字段也不会把它重新写回磁盘。
- 废弃键只有在用户显式点「迁移并清理旧键」时才从磁盘草稿删除并写入 `auxiliary.tasks.*`；其它情况下不做静默迁移改写。保存走统一 `parseSettings` + `resolveConfig` + `parseRuleList`（`permissions`）预检，任何 zod `strictObject` 多余键或类型错误以**字段路径 + 可读说明**显示在设置界面内部固定错误区（TUI 编辑器固定行、Desktop 弹窗内 alert 区），不再推进 `<Static>` 滚走。
- **写盘原语契约（防误传返回值）**：`writeSettingsDocument(document, values)` 只用 `document.file` 与 `document.contents` 做并发比对，并把**第二参 `values` 原样 `JSON.stringify`** 落盘。因此所有保存路径传入的第二参必须是合并后的原始草稿 `mergedRawDraft`（普通 JSON 对象），**绝不传 `parseSettings` 返回的 `LoadedSettings` 包装对象（`{settings, file, warnings}`）或其 `.settings`（zod 剥离未知键与迁移后的子集）**；`document` 始终由 `readSettingsDocument` 产生（`contents` 为读取时的磁盘原始 `utf8` 串，含 BOM 原样、ENOENT 为 `null`，与内部 `readContents` 完全一致），UI/IPC 层不手工拼装 `SettingsDocument`。

### 4. 三层状态分离与六组信息架构

设置中心（TUI 的 `/config` 重构版与 Desktop 的「设置」对话框，替代现有 4 字段 `#model-setup` 作为通用设置入口）统一分成：

- **顶部固定条**（所有状态含 `incomplete`/`invalid-schema`/`invalid-json`/正常均可见）：
  - 显示 `config.json` 完整路径；「用系统默认编辑器打开 `config.json`」（文件存在时 `shell.openPath` 文件本身；不存在时打开配置目录并提示文件名）与「打开配置目录」按钮（走封闭枚举 IPC，见下文验收 4）。
  - 界面语言快速切换（`auto`/`zh`/`en`，调用现有 `language` 写入逻辑）。
  - 非阻塞警告列表：`settingsWarnings` 原样可见（中英文案随双语批次接入，见「交叉关系」），密钥永不显示。

- **「当前会话」卡片（与持久配置视觉分离，标注「仅当前会话，不写 config.json」）**：
  - 当前权限模式（`plan`/`ask`/`acceptEdits`/`auto` 四键即时切换）：**直接调用现有 `switchMode`（TUI）/ `setMode`（Desktop）**，复用其 `busy`/`requireIdle` 门禁与 `<cooper-runtime>` 通知追加（符合 Rule 10/18），不在设置中心手搓模式切换或改系统提示；显示当前模式来源。
  - 当前档位/模型摘要（等价 `/fast` `/pro` 与档位下拉，遵守 [two-tier-model-selection](../../implemented/architecture/2026-12-31-two-tier-model-selection.md) 的档位项列表与预算确认规则，本提案不改其「下拉不含 base 项」规则）；会话内存授权（Session grants）条数与查看/清除入口；MCP 当前连接状态摘要。

- **六个配置分组**（左侧/顶部导航 + 内容区；TUI 用分组列表 + 详情区，保留上下键与数字快捷键操作，显示分组与组内位置 `2/6 · 3/8`）：
  1. **模型连接（`connection`）**
     - 服务商预设选择卡：内置少量明确维护的非秘密预设（OpenAI Chat / OpenAI Responses / Anthropic 官方、DeepSeek、Kimi / Moonshot、OpenRouter、自定义 OpenAI 兼容网关）。预设只给出默认 `protocol`、建议 `baseURL` 与示例模型 ID 列表；选择后填入草稿，**地址输入框仍可自由编辑**，允许 `/models` 不可用的网关。
     - `protocol`（枚举下拉）、`baseURL`（显示建议后缀说明如 OpenAI 兼容通常含 `/v1`、Anthropic 兼容根路径）、`model`（既可手输也可从「拉取模型列表」返回的真实列表中筛选点选）、`apiKey`（密码遮罩；未改 protocol/baseURL 时留空保留已保存 key，规则沿用现有 `sameEndpoint`）。
     - 「测试连接并拉取模型」：host 新增纯函数 `listAvailableModels(protocol, baseURL, apiKey)`（在 `packages/host/src/onboarding.ts` 导出供 TUI 与 Desktop 共用；保留原 `probeEndpoint` 包装兼容旧调用），安全约束：
       - 先用与 `resolveConfig` 一致的 `URL.canParse` + `http:`/`https:` 协议白名单校验 `baseURL`（现有 `probeRequest` 只查非空，新函数必须补），非 http(s)（如 `file:`）直接抛固定错误、**不发任何网络请求**；
       - 复用 `probeRequest` 的 URL/header 构造，**保留 `redirect: "manual"` 与 `AbortSignal.timeout`（10 秒），绝不改为自动跟随重定向**（防跨源 302 把 `Authorization`/`x-api-key` 转发给第三方）；
       - 先按最大字节数上限读取响应文本再 `JSON.parse`（防超大响应撑内存），提取 OpenAI/Anthropic `{data: [{id}]}` 的合法字符串 `id`（容错跳过非标准项）；非 2xx 只返回 `HTTP <status>`，**绝不把响应 body 原文或带 userinfo 的 URL 拼进错误或 warning 文本**（即使错误 body 里含测试密钥字样也不回显）；
       - 草稿 `apiKey` 留空复用已保存 key 去拉列表时，必须在宿主/主进程侧完成 `sameEndpoint` 判断与取 key（Desktop 沿用 `cooper:config-test` 经 `connection.prepare` 的模式），renderer 不接收已保存 key。
       若端点不支持 `/models`（404/405）返回明确「端点不支持模型列表，可手填模型 ID 继续」而非判死刑；同时文案明确「列表可达 ≠ 所选模型可对话」，提供可选的「发送一次最小对话测试（maxOutputTokens=16）」按钮验证模型与协议真实可用（显式点击才发，不自动产生额外付费）。
     - `imageInput` 布尔开关放在此处（紧邻当前模型 ID，说明「声明模型支持图片输入，开启后 `view_image` 才向模型发送图片；跨档位可在档位内覆盖」），并在 `prepareConfig`/保存管线中纳入重建 provider 的判定键。
  2. **模型分工（`models`）——标准用法的主展示区**
     - **顶层兜底模型说明卡**：显示当前未启用档位时使用的顶层 `model`、`reasoningEffort`（新增顶层键）、`maxOutputTokens`、`context.window`、`imageInput`。明确解释「顶层 `model` 是必填兜底与未配档位时的主模型；档位切换跟随会话模型」。
     - **`fast` / `pro` 双档卡片**（`level: "recommended"`）：未配置时显示空态推荐卡「配置双档分工：日常用便宜快速的 fast，攻坚/规划用 pro（复用同一主连接地址与密钥）」，按钮「添加 fast 档」「添加 pro 档」直接在结构化表单创建（不强制同时配两档）。每档字段：`model`（必填）、`displayName`、`reasoningEffort`（默认显示「high（不支持则回退默认并告警）」并可显式选枚举）、`contextWindow`（placeholder 显示模型表推算值）、`maxOutputTokens`、`imageInput`。校验 `maxOutputTokens < contextWindow` 与 effort 预检内联展示。
     - `defaultTier` 选择器（`fast`/`pro`/未设置），旁边固定标注 `scope: new-chat-default`（下次启动或新会话 `/clear` 默认档；当前会话切档请用「当前会话」卡片）。
     - **`auxiliary` 辅助任务区**（替代已废弃的 `reviewModel`/`context.summaryModel` 表单项）：
       - 三张任务卡 `title`（会话标题）、`summary`（上下文摘要）、`review`（Auto 权限审核）：每张卡显示**纯数据解析预览**。注意 `resolveAuxiliaryTarget` 返回的对象带有 `provider` 实例（会实例化/缓存连接 Provider）且在显式 effort 不受支持时会抛错，因此**不能把 `resolveAuxiliaryTarget` 返回值原样跨 IPC 传给 renderer**；而是提供宿主纯数据投影函数（内部 try/catch 调 `resolveAuxiliaryTarget`，捕获 effort/引用错误转为 `{ fieldPath, message }` 内联错误而不构造多余连接请求；不发起任何模型网络调用），经 IPC 只返回普通 JSON `{ connection, host, model, reasoningEffort: effort ?? "provider-default", maxOutputTokens, contextWindow }`（`reasoningEffort` 为 `null` 时显示 `provider-default` 而非 `"null"` 或 `"low"`；`contextWindow` 显示生效值——含可选任务覆盖或模型表推断值）。卡片同时写明该任务发往目标主机的内容：`title` 为**原始日志中首条非 runtime 用户消息的前 4,000 字符**（不取压缩 checkpoint 摘要占位），`summary` 为待压缩的对话片段，`review` 为待审批操作与近期证据摘要。`review` 卡额外标注安全默认「默认跟随主模型 `primary`，改到便宜模型前请确认其审核能力」。
       - 目标选择器支持三种方式：「跟随会话主模型（`primary`）」「共享辅助模型（`auxiliary`，需先在下方定义 `auxiliary.model`）」「指定模型与连接（`{model, connection?}`）」；`reasoningEffort` 下拉含「任务默认」与合法枚举；另有可选正整数 **`contextWindow` 覆盖输入框**（对应 #82 已加入 `auxiliaryTaskSchema` 的字段，placeholder 显示按模型表推断的窗口，留空删除该覆盖键，供小窗口摘要模型精确设窗口）。
       - 命名连接 `auxiliary.connections` 子编辑器：添加/编辑/删除连接（名称校验正则与保留名 `primary`/`auxiliary` 冲突内联提示）；每条连接 `protocol`/`baseURL`/`apiKey` 齐全才可保存（被任务引用的连接禁止直接删除，提示先改引用或列出引用它的任务；引用不存在连接仍由 `validateAuxiliaryReferences` 兜底报错）。`apiKey` 处理：草稿里只有用户新输入的替换 key；**留空复用旧 key 的合并在宿主主进程/TUI 宿主侧完成**（在 `document.raw` 上先判 `isPlainObject` 防御 `invalid-schema` 下非对象字段，再按连接名取旧 key 填入 `values` 后跑 `resolveConfig` 与写盘），renderer 从头到尾拿不到已有辅助 key。跨连接/删 key 的规则与主连接一致：改 `protocol` 或 `baseURL` 时若复用 key 被拒，明确要求输入新 key（`sameEndpoint` 的 `baseURL` 比较只做 `trim()` 与去末尾斜杠规范化，**绝不剥掉 path 段**——多租户网关 `/teamA` 与 `/teamB` 可使用不同密钥，防把旧 key 发往新 path/host）。
       - 两个一键预设按钮：「全部恢复默认（跟随主模型，移除任务覆盖）」（只清 `auxiliary.model` 与 `auxiliary.tasks` 覆盖，保留已定义的 `connections` 供用户选择删除或确认一并清理——点击时给明确说明）与「标题用低价辅助模型（需已配共享辅助模型）」。
  3. **权限与审批（`permissions`）**
     - 持久默认 `mode`：三选一枚举 `plan`/`ask`/`acceptEdits`（可留空恢复默认 `ask`），标注 `scope: process-default`（**仅下次进程启动生效**，`/clear` 或切换工作区不改变当前模式）并写明「Auto 审核模式需在当前会话显式开启（Rule 11），不能设为启动默认」。输入阶段与序列化清洗双重保证 `"auto"` 不落盘。
     - 用户常驻规则 `permissions` 结构化列表：每行三个受控控件——`action`（枚举：`fs.read`/`fs.write`/`exec`/`exec.background`/`job.read`/`job.kill`/`net`/`mcp`/`skill.read`/`mcp.read`）、`effect`（`allow`/`ask`/`deny`）、`resource`（非空字符串，placeholder 给对应 action 的资源格式示例，如 `exec` 命令前缀、`fs.read` glob、`net` URL/主机）。严格对应 `parseRuleList` 的 `{action, resource, effect}`。
     - **规则试算预览**：用户选择模拟模式（默认用 `ask` 或 `acceptEdits` 以便观察规则效果，也可选 `plan`/`auto`）并输入示例目标（一条命令、文件路径或 URL）。宿主侧用当前工作区构造真实 `roots`（`makeRoots`），先用与真实执行同源的方式生成 `ToolAction`——`exec` 直接用已导出的 `createRunCommandTool(config.shell).actionOf({ command, run_in_background: false })`（或向 core 显式导出 `analyzeShell` 后填 `analysis`；注意 `resolveAction` 只透传 `input.analysis` 自身不分词，缺省会变成 `analyzable: false` 导致分段 `allow` 规则预览失真）——再通过异步 `resolveAction(toolAction, roots)`（基于真实 `makeRoots` 做 containment，不手填假 `containment`）生成 `Action`，再用 `parseRuleList` 解析草稿规则并调用 `decide(action, preset, rules)`（core `decide` 内部已含 `FLOOR`，无需手工合并 floor 规则）。结果展示**规则判定 `effect`（`allow`/`ask`/`deny`）、`by`（`ceiling`/`rule`/`floor`/`fallback`）与命中规则的 `source` 层级（`user`/`project`/`local`/`prompt`）**；若选择 `auto` 模拟，显著注明「`ask` 只是进入模型 reviewer 前的规则判定，真实 Auto 运行还会交给 Auto reviewer 裁决（拿不准即 `deny`），本预览不调用模型 reviewer」。全程只读计算、不执行工具。
     - 下方只读展示项目层 `.cooper/permissions.json` 与 `.cooper/permissions.local.json` 是否检测到、贡献的有效规则数与告警（明确解释这两层只允许 ask/deny、allow 会被忽略），各配「打开文件」按钮（文件不存在时显示「创建模板文件」，点击弹出确认后在宿主侧用排他写 `fs.openSync(file, "wx", 0o600)` 写入 `{"permissions": []}`，若并发已被创建则改为打开现有文件而不覆盖）。
  4. **上下文与压缩（`context`）**
     - 基础项：`context.window`（显示当前推算值与 `assumed` 标签，手填后覆盖）、`context.reserveOutputTokens`（显示默认 16,384）、`context.compact`（布尔开关，默认开）。标注 `/compact` 手动压缩命令入口（Desktop 支持情况见下方「斜杠命令与 `/status` 对齐」）。
     - 高级阈值折叠区（`level: "advanced"`）：本次正式开放的 `pruneAt`、`summarizeAt`、`targetAfterSummary`、`hardLimit`、`keepRecentToolResults`，每项显示默认值与迟滞关系说明，保存前做跨字段大小关系校验，提供「全部恢复默认阈值」按钮（只删这 5 个键，不动 `window` 等用户配置）。
  5. **运行与界面（`runtime`）**
     - `shell`：`kind` 枚举下拉（取自 `commandShellKinds`，按当前平台过滤不可用项或选中后内联提示平台限制）+ 可选 `executable`（绝对路径校验），只读显示当前实际解析出的 shell 可执行路径。
     - `webSearch` 三态单选，彻底消除「以为配了搜索、结果静默关掉」：
       1. **默认免 Key 搜索（Tavily keyless）**：对应 JSON 中**不写 `webSearch` 键**；
       2. **使用自有 Tavily API Key**：写 `{provider: "tavily", apiKeyEnv}`，旁边输入环境变量名（默认 `TAVILY_API_KEY`），输入时用与 `webSearchSchema` 相同的正则 `/^[A-Za-z_][A-Za-z0-9_]*$/` 暂存校验；由主进程/TUI 宿主**只返回布尔值 `envKeyPresent`**（不返回 key 内容）实时显示环境变量状态——**`envKeyPresent` 的计算表达式与 `resolveConfig` 判定有效 key 完全一致**（`process.env[apiKeyEnv]?.trim()` 后匹配 `/^[\x21-\x7e]+$/`，而不是只看非空，避免变量含空格时 UI 显示「已检测到」而运行实际禁用了搜索）。提示文案明确：「选此项且环境变量未设置有效 Key 时，保存后搜索将被禁用（可改回免 Key 模式）」，与 `settingsWarnings` 一致；
       3. **关闭网页搜索**：写 `false`。
     - `maxOutputTokens`（显示协议相关默认说明与 64,000 兜底值）、`showReasoning`（说明各端实际效果：TUI 推理展示、Desktop 推理摘要与卡片默认展开行为）、`language`（枚举 `auto`/`zh`/`en`，即时生效）。
  6. **扩展与配置文件（`extensions`）——统一可观测，不改存储归属**
     - 该组不强迫 MCP、Skills、指令文件搬进 `config.json`（它们的信任与归属边界不同），而是做**统一诊断视图 + 显式重载动作 + 打开文件按钮**：
       - **MCP**：显示用户级 `mcp.json` 路径与「打开/新建 `mcp.json`」（新建模板 `{"mcpServers": {}}` 经确认后用 `wx` 排他写、POSIX `0600` 写入，绝不覆盖并发已存在的文件）；列出每个 server 的连接状态（`ok · N tools` 或 `failed · 错误`）与来源文件、`mcp.warnings`；若检测到 `<workspace>/.cooper/mcp.json` 但未加载，显著提示「工作区含项目级 MCP 配置，默认不加载（安全规则 Rule 17）」。提示文案与重载行为保持一致：CLI 若启动未带 `--mcp-project` 则即使点击「重新加载扩展」也不会加载项目 MCP，若已带 `--mcp-project` 则修改项目 `mcp.json` 后点击「重新加载扩展」或重启均可生效；Desktop 说明当前桌面端不加载项目级 MCP（**不**在本提案中改 `loadProject` 或绕过信任）。
       - **显式「重新加载扩展（MCP / Skills / 指令文件）」按钮**：仅在空闲时可用（复用现有 `requireIdle`/`busy` 门禁，旧 MCP 工具若有在途调用则拒绝执行并提示等待）。
         - **固化启动信任快照**：宿主在启动准备工具时把 `{ explicit: args.mcpConfig, loadProject: args.mcpProject }`（TUI/CLI 来源）固化为不可变 `extensionTrust` 快照（Desktop 固定为 `{ explicit: [], loadProject: false }`）。重载调 `prepareTools` 时**原样传入这份 `extensionTrust`** 以及当前生效的 `shell`/`webSearch` 配置；**绝不根据 `<workspace>/.cooper/mcp.json` 当前是否存在重新推断 `loadProject`，也不接受 renderer IPC 传入 `loadProject`、`mcpConfig` 路径或 `home`**。
         - **原子构建与提交真实运行时引用**：先并行准备新工具集（完整按启动时装配顺序重建 `prepareTools` 内置/shell/webSearch 工具 + 用新 `skills` 目录生成技能工具（`skillTools(newSkills)` 或 `createSkillTool(newSkills)`，正确处理技能数 0↔非 0 的挂载/卸载）+ 新 MCP 工具与资源工具）和新 `LoadedInstructions`（保留完整对象含 `sources`）。构建全部成功后才关闭旧 MCP `PreparedTools`（释放子进程与连接）并一次性替换：
           - **TUI**：除把 `mcp`/`skills`/`instructions` 从挂载固定 props 提升为 React state（保留整个 `LoadedInstructions` 对象而非只存 `.text`，`<Static>` 已提交历史行不重绘符合 Rule 7）外，**必须同步替换运行时实际读取的引用**：`active.current.tools`（下一轮 `runAgent` 从这里取工具）与 `history.current` 开头的 system 消息（用新工具描述/技能目录/指令调用现有 `buildSystemPrompt` 重建头部 system 消息并替换 `history.current[0]`，后续非 system 历史消息与尾部最新 `<cooper-runtime>` 模式通知原样保留不动；不往 JSONL 追加 system 消息——checkpoint 本来就不持久化 system，resume 也用进程当前 system 前置）。
           - **Desktop**：同步更新 `workspace.prepared`、`workspace.tools`（含 `createSkillTool` 的挂载/卸载）、`workspace.skills` 与存储完整 `LoadedInstructions`（新增字段而非只存 `.text`）的 `workspace.instructions` / `instructionSources`，并**同步替换当前会话 `chat.messages[0]` 的 system 消息内容**（`runAgent` 读的是 `chat.messages`，只改 `Workspace` 字段不会更新已有对话的 system 消息），保留尾部最新 `<cooper-runtime>` 不动、不写 JSONL，并刷新后续 `snapshot`。
         界面在执行前明示：「重新加载会关闭并重启 MCP 服务进程，下一轮将使用新的工具列表与技能目录（前缀缓存会有一次 miss）」。`/reload` 保持只重读用户配置与权限规则（不做隐式扩展重载），两者文案明确区分。
       - **Skills**：只读列出当前发现的技能（`project:`/`user:` 作用域、来源目录、名称与描述）与 `skills.warnings`，提供「打开项目 skills 目录」「打开用户 skills 目录」按钮；说明新增/修改后点击上方「重新加载扩展」或重启生效。
       - **项目与用户指令**：显示 `LoadedInstructions.sources` 中实际加载的文件路径（`COOPER.md` 或 `AGENTS.md`）、`chars` 字符数与 `truncated` 截断标记，与「打开文件」按钮（不存在时显示建议创建路径与「打开所在目录」），并在 `USAGE.md` 补充 `COOPER.md`/`AGENTS.md` 说明。同时补齐 `USAGE.md` 中 `.cooper/permissions*.json` 的 `{"permissions": [...]}` 顶层包装示例、`shell` 的 `git-bash` 等文档缺口（`--allow`/`--allow-exec` 参数表缺口见 §7）。

- **斜杠命令与 `/status` 对齐**：
  - `/config [设置项]` 保留参数跳转，但参数名从目录匹配（支持分组名或字段点路径/`custom` 子路径映射到对应 `custom` 分组锚点，未匹配时在编辑器内提示可用分组名，而不是拒绝打开）；命令补全对 `/config` 的参数补全合法目录字段/分组名。TUI `/config` 打开分组设置界面；Desktop `/config` 描述从 `open model settings` 改为打开统一设置中心（默认首屏仍定位到「模型连接」分组锚点，避免老用户找不到改模型的地方）。
  - Desktop 补齐 `/reload`（行为与 TUI 对齐：重读 `config.json` 与三层权限规则文件，保留当前会话 mode 与当前档位，不动 MCP/Skills）与 `/mcp`（只读状态弹窗，复用分组 6（`extensions`）的 MCP 状态与告警数据）；`/compact` 是否引入 Desktop 单独评估（Desktop 已有自动压缩与切换确认压缩，本提案不强制加 `/compact`，在 `/help` 中如实列出支持范围）。
  - TUI 与 Desktop 的 `/status` 共用 host 的格式化输入模型（放在 `packages/host` 纯模块，两端只负责渲染容器），至少都展示：配置文件路径、当前模式与来源、当前档位/模型与来源、窗口与 `assumed`、输出预留、压缩开关、shell、webSearch 模式（不含 key）、`imageInput`、三项 `auxiliary` 生效目标（含 `effort=provider-default` 显示规则）、`settingsWarnings`、权限规则有效条数、指令来源；密钥一律只显示 `set/unset`。

### 5. 统一保存管线（TUI 与 Desktop 共用同一语义顺序）

把「保存表单草稿」与「重载外部文件」收敛到 host 定义顺序、两端各自执行的同一管线（TUI 的 `saveConfig`/`reloadConfig` 与 Desktop 的 `saveConnection`/`/reload` 都遵循，配跨端行为契约测试）：

1. **构造候选、底线清洗并离线校验（零副作用）**：基于 `document.raw` 应用草稿改动（辅助 key 留空复用与主 key `sameEndpoint` 判断都在宿主层完成，且对 `document.raw` 嵌套值做 `isPlainObject` 防御），先执行 §3 的序列化底线清洗（剔除 `mode: "auto"`），再运行 `parseSettings` → `resolveConfig`（含 `selectModelTier` 保留当前档位逻辑）→ 权限规则三层预检（用户层用 `parseRuleList(候选 permissions, "user")`，项目层通过现有 `loadPermissionRules` 按 `"local"`/`"project"` 走 `parseRuleFile` 解析并合并预检，确保项目层 `allow` 丢弃语义与 `source` 正确保留）。任何失败停止，文件与运行态都不动，错误内联显示字段路径。
2. **预构建运行时对象与一次性预算收敛（仍未写盘）**：若 provider 相关输入变化——判定键显式包含 `protocol`/`baseURL`/`model`/`apiKey` 变化、`maxOutputTokens`、有效 `modelSelection` 的 `model`/`reasoningEffort`/`maxOutputTokens`/`imageInput` 变化——先 `createProvider`；准备 `shell` 命令工具与 `webSearch` 工具替换；纯解析出权限规则快照 `{ rules, warnings }`（不先改 `permissionRules.current`）。
   - 若模型/窗口/阈值变化需要历史预算收敛——**非档位模型把 `context.window` 或 `hardLimit` 调小同样触发预算检查**，不沿用旧 `applyModelConfig` 里「只有当前或目标有 `tier` 才检查」的门控——只执行**一次**预算估算与用户确认，并在确认后用 `compactForModel` 一次性算出结果 `{ effectiveMessages, compacted, actions }` 存于内存变量：
     - 用户取消压缩 → **不写文件、不改运行态**，界面以普通提示（非红色错误）告知「已取消：未保存更改，对话保持不变」，设置面板保持打开供修改。
     - 预算确认且压缩成功 → 记住这份已算好的 `effectiveMessages`（不在后续步骤再调旧 `applyModelConfig`/`prepareModelHistory` 或 `fitMessagesToConfig`，避免二次弹确认框与二次调用摘要模型产生不同摘要、多花 token）。为此把现有 `prepareModelHistory`（TUI）与 `fitMessagesToConfig`（Desktop）拆出「纯计算候选历史 + 一次确认」与「提交已算出的 effective 历史」两步纯函数供两端共用。
3. **原子写盘**：调 `writeSettingsDocument(document, mergedRawDraft)`（第二参为原始合并草稿，见 §3 写盘原语契约）；乐观锁冲突时报结构化 `config.json changed`，界面提供「重新读取外部最新配置」按钮（Desktop 保留类似按钮但改为显式状态 `code` 判断而非正则匹配英文错误消息——修掉 `model-setup.ts` 对英文正则的耦合）。
4. **一次提交运行态（原子激活）**：写盘成功后按固定顺序一次性提交内存引用——provider 与 `config`（含新 `auxiliaryRuntime`、`context`、`webSearch`）、shell/webSearch 工具、**第 2 步已算好的 `effectiveMessages`**（直接替换运行历史引用，如需 `model-selection` 或 `model-switch` checkpoint 则用已准备的 `effectiveMessages` 追加一次）、`language` locale 状态，以及权限规则：
   - **TUI**：更新 `permissionRules.current` 为第 1/2 步已解析好的规则 **加上保留的运行期 `flagRules`（`--allow`/`--allow-exec` 生成的规则，沿用 `reloadRules` 的 `[...loaded.rules, ...flagRules]` 合并方式）**，**不清空内存 `SessionGrants`**（会话授权不因保存配置而撤销，Rule 16）；权限 warning 通知也在此成功提交点发出。
   - **Desktop**：更新 `workspace.config` 与当前 `chat.config`（及对应 `modelSelection` 生效 config），沿用其每轮 `runAgent` 前用 `chat.config.permissions` 合并磁盘项目权限规则的既有语义（不再引入 TUI 的 `permissionRules.current` ref）。
   - 若写盘成功后会话持久化附加记录失败，返回**结构化部分成功结果**（而非普通异常字符串）：界面明确提示「配置已写入 config.json（下次启动生效），但当前会话切换未完成：{原因}」，并提供「重试应用到当前会话」按钮。
5. **如实报告生效范围**：返回结果包含 `appliedNow: string[]` 与 `deferred: string[]`（基于各描述符 `scope` 与 diff 计算）。例如同时改了 `mode` 持久默认与 `defaultTier` 时提示：「已保存到 config.json：默认模式将在下次进程启动生效（当前会话及 `/clear` 后均保持当前模式）；默认档位将在下次启动或新会话（`/clear`）生效」，绝不笼统只说 `Configuration saved and applied`。

### 6. 首次引导与异常配置恢复

#### TUI onboarding（`apps/cli/src/onboarding.tsx` 重构）

- **本地化与导航**：所有文案接入 `t(locale, ...)`（初始 `locale` 取已有 `language` 或按系统 locale 经 `resolveLocale` 解析；与双语 Note 共享词典 key，见交叉关系）；Esc 返回上一步，首步欢迎页按 Esc/q 才退出，最后一步前都有返回路径。进入引导前先把 `IncompleteConfigError.warnings` 打印出来。
- **修复 `apiKey` 误清（key scope 规则写准）**：只在「用户实际修改了协议或地址」时清空当前 `apiKey` 并提示「协议或地址变更，请确认密钥仍适用于新端点」：
  - 原文件有 `baseURL`/`apiKey` 但缺 `protocol` 时，以**初始选定的协议与预填 `baseURL`** 作为 `keyScope` 初值——只要用户在向导中未改动初始选定的协议或 `baseURL`（按 `trim` + 去尾斜杠规范化比较），就保留 `apiKey`；
  - 原文件已有 `protocol` 且协议与 `baseURL` 均未变时同样保留 `apiKey`；
  - 仅当 `protocol` 或规范化后的 `baseURL` 与 `keyScope` 相比发生变化时才清空 `apiKey`（清空同时更新 `keyScope` 为新确认 scope，避免对同一新 scope 重复清空用户刚重输的 key）。同时 `baseURL` 输入先过 http(s) URL 校验再触发 key scope 比较。
- **三步主流程 + 可跳过的一步推荐搭配**：
  1. **服务商与协议预设**：预设卡选择（自动带出 `protocol` 与建议 `baseURL`、对应示例模型 ID，如 DeepSeek/Kimi/OpenAI/Claude 各自真实示例，不再只给 `gpt-4o-mini`），可选界面语言（默认跟随系统/`auto`）。
  2. **密钥、连接验证与选模型**：先填 `baseURL` 与密钥 → 调 `listAvailableModels` 拉模型列表填充可筛选列表（也允许手输）→ 确认 `model` 与 `context.window`（placeholder 显示模型表推算值及是否 `assumed`，显式填写才写 `context.window` 覆盖）。探测失败可重试、修改或「跳过验证继续」（明确标注未验证，语义沿用现有 `c` 键跳过）。
  3. **保存基础连接（1 分钟完成）**：确认将写入的文件路径、非秘密字段摘要与 `settingsWarnings`，保存后进入主界面，并在首屏给一条可忽略的通知：「可在 `/config` 继续配置 fast/pro 双档、辅助模型分工与权限规则」。
  4. **可选「顺手配置标准工作流」（可一键跳过，默认焦点在「稍后配置，直接进入」以避免拖延新手）**：用户主动点进才展开三个简短选择——启动默认模式（`ask` 默认，说明 Plan/Ask/Accept edits 与「仅下次进程启动生效，当前会话可用 `/plan` 等命令或 `/auto`」）、是否设置双档（给一个 fast 模型 ID 输入，自动把当前模型建议为 pro，可改；跳过则不写 `modelTiers`）、标题辅助模型（默认跟随主模型，或绑定刚配的另一连接）。**只有用户在这一步显式选择的项才写入 JSON**。
- **对既有测试钉住行为的调整**：放弃 `mergeOnboardingConfig`「永远只产 4 键」的旧 `toEqual` 硬编码，改为断言「默认路径只写连接四元组与显式填写的可选字段（稀疏写盘），不注入未选择的默认键」；预设纯函数 `mergeOnboardingConfig` 扩展接受可选的显式 `settings` 补丁（`language`/`mode`/`modelTiers`/`auxiliary` 中用户显式选定的键）并在合并后走 `parseSettings` 校验。

#### Desktop 首次启动与设置弹窗状态机（`model-setup.ts` / `connection.ts`）

- **首次无配置（`incomplete`）**：仍强制先连主模型（保留 `data-required` 门禁，未配置主连接不能发对话），但弹窗升级为「模型连接」分步卡：首屏即显示配置文件路径、语言切换、服务商预设（点选即填 protocol 与 baseURL，地址可改）、模型 ID 带示例 placeholder 且支持拉取 `/models` 列表点选、密钥遮罩与留空复用提示。「打开配置目录」按钮**所有状态都显示**。
- **保存后落地**：若保存前未打开工作区（首次配置），关闭弹窗后**自动触发一次系统工作区目录选择框**（用户取消则回到欢迎页）；同时修复欢迎页工作区胶囊按钮无文字的问题（初始显示本地化的「选择工作区 / Open workspace」，不依赖 `displayState` 才赋值）与侧边栏硬编码英文 `"Open workspace"`（纳入 `UI_TEXT_BINDINGS`）。欢迎页加一张「推荐下一步」卡（配双档、配辅助模型、了解权限模式），点击打开统一设置中心对应分组。
- **配置损坏/字段非法（`invalid`）按可修性区分，且不把含密钥原文送进 renderer**：
  - **JSON 能解析为普通对象但 schema/跨字段校验失败**（`kind: "invalid-schema"`，`connection.ts` 在 `readSettingsDocument` 成功后单独捕获 `parseSettings`/`resolveConfig` 错误归类）→ **仍显示设置表单**（从 `document.raw` 提取非秘密已知字段预填，`apiKey` 只显示 `hasKey` 状态、绝不把字符串值填进输入框 value）并内联列出具体字段路径错误，用户可直接在表单里改好保存（辅助/主 key 留空复用走 §5 宿主侧规则）；也可点击「用系统默认编辑器打开 `config.json`」在外部修改后点「重新读取」（若表单有未保存草稿，重读前弹确认提示草稿将丢弃）。不提供把原文下发 renderer 的「JSON 源码」页。
  - **JSON 语法错误或根节点非对象**（`kind: "invalid-json"`）→ **不做内嵌原文 JSON 预填编辑，也不经 IPC 下发含密钥原文**。界面显示：`config.json` 绝对路径、**脱敏后的通用解析错误说明**（仅错误类别或行列号，不回显原生 `JSON.parse` 的 `SyntaxError.message` 或源码片段，与 `readSettingsDocument` 现有防泄处理一致），以及三个动作按钮：
    1. 「用系统默认编辑器打开 `config.json`」（走封闭枚举 IPC，主进程解析固定路径后 `shell.openPath`）；
    2. 「打开配置目录」；
    3. 「重新读取」（重新走 `connection.read` 管线加载外部已修好的文件：修好为 `ready` 时自动恢复正常主界面，仍为 `incomplete` 或 `invalid-schema` 时自动切到对应表单页，仍为 `invalid-json` 时留在本恢复页显示最新脱敏错误）。
    高级用户改裸 JSON 统一在系统编辑器中完成，与 TUI 的 `r/o/q` 外部编辑器路径保持**同一信任与密钥模型**：renderer 永远拿不到含密钥原文，重读本身只加载外部已验证文件、不写盘（所以也没有手写 `SettingsDocument` 乐观锁参数错位的问题；正常设置表单保存仍走 §5 `writeSettingsDocument` 原子写与乐观锁）。
  - 所有配置错误类型（zod 字段错误、`baseURL` 错误、`config.json changed`、压缩取消、JSON 解析失败）改用结构化 `code` 字段经 IPC 返回（返回 `{ ok: true, value } | { ok: false, code, fieldPath?, message }` 结果对象替代跨 IPC 抛普通 Error 后正则匹配字符串；message 由宿主侧脱敏格式化），消除 `model-setup.ts` 对英文消息正则的耦合。

#### TUI 启动遇到非法配置时（`apps/cli/src/index.tsx`）

- 保持非交互/headless 直接失败退出（脚本契约不变，退出码 1）。
- 交互 TTY 下遇到非 `IncompleteConfigError` 的配置错误（JSON 语法或 schema 失败）不再立即退出进程，改为进入精简的终端修复菜单，显示脱敏后的错误详情（schema 字段路径错误可显示字段名；JSON 语法错误只给固定脱敏类别/位置，不回显原生解析器源码片段）与文件路径，给三个选择：`r` 重新加载外部已修复的文件（重新调 `loadConfig` 直到通过，等价给外部编辑器修复一个原地重试入口而不必先杀进程）、`o` 用系统默认编辑器打开 `config.json`（Windows `start "" <file>` / macOS `open` / Linux `xdg-open`，路径经参数数组传入子进程避免 shell 注入，不等待阻塞 TUI 输入循环、提示修好后按 `r` 重试）、`q` 退出。两端都不用内嵌多行 JSON 文本框改含密钥原文。

### 7. 权限规则与连接的文档/发现性补齐（低成本同批或先行项）

- `README.md` 快速开始与 `USAGE.md` 增加一个**带注释说明的标准完整示例**（文档代码块中列出四连接字段 + 可选 `fast`/`pro` + `auxiliary` + `language` + `context.window` + 一条 `permissions` 示例，并逐项标注哪些可省略及默认行为），让「仓库预期的标准用法」在文档首页和设置预设中一致。
- `USAGE.md` 修正已核实错漏（当前 `main` 上仍存在者）：CLI 参数表漏掉的 `--allow`/`--allow-exec`、shell 列表漏掉的 `git-bash`、`.cooper/permissions*.json` 的 `{"permissions": [...]}` 顶层文件包装示例与 allow 限制、`COOPER.md`/`AGENTS.md` 指令文件说明、MCP 修改后如何生效（`/reload` 不重连 MCP，需「重新加载扩展」或重启）。`/config` 可编辑字段清单已在 #82 更新为 12 项（不含 `context.summaryModel`），后续随新设置中心落地时改为与 `settings-catalog` 一致的分组说明，防止回归成手抄清单。
- `apps/cli/src/index.tsx` 的 `--help` Configuration 段补最小 JSON 示例与 `modelTiers`/`auxiliary`/`permissions` 指针（指向 `/config` 设置中心与 `USAGE.md`）。
- `buildSystemPrompt` **不**塞入整套配置手册（避免污染每次请求与系统提示前缀缓存）；保持系统提示的工具/环境说明边界不变，只把内置斜杠命令 `help` 文本（用户侧）补充配置分组指引。模型若被用户问「怎么配双档/辅助模型」，可通过读取工作区或包内 `USAGE.md` 回答，无需改系统提示常驻 token。

### 8. 实施分期与边界（每期独立可合并、不改变未到期部分的默认语义）

- **第一期：止错、打通警告与目录骨架**
  - 修 `saveConfig` 不重载规则（含保留 `flagRules`）与 `mode: "auto"` 写盘（含底线清洗）、引导 `apiKey` 误清与 warning 打印、TUI `imageInput` 变更不重建 provider、Desktop `saveConnection` 未捕获 `CompactCancelledError` 的一致处理（两端统一为第 5 节第 2 步语义）。
  - 建纯叶子 `settings-schema.ts` + `settings-catalog` 模块与 schema↔目录契约测试（统一 `scalar ∪ custom.subPaths` 口径、`KNOWN_SHAPE` 同源、`DEPRECATED_SETTING_PATHS`、扩展 `ConfigKey`/`sources`）；Desktop 接 `settingsWarnings`、MCP `statuses`/`warnings`、Skills `warnings` 到设置页/`/status`；两端 `/status` 信息对齐（Desktop 加 `/reload`）。
  - 先修 `USAGE.md` 现存错漏（`--allow`/`--allow-exec`、`git-bash`、权限文件 JSON 示例、`COOPER.md`）与 `--help`。
- **第二期：统一设置中心与恢复通道**
  - TUI `/config` 改为目录驱动的分组可见列表 + 枚举/数字/布尔内联控件 + 内联错误区 + 行内真实默认值；废弃字段提供显式迁移横幅与一键迁移清理。
  - Desktop 模型弹窗升级为分组设置中心（含「模型连接」默认页），全状态显示配置路径与受控打开文件/目录按钮；`invalid-schema` 显示表单，`invalid-json` 提供「系统编辑器打开 + 打开目录 + 重新读取」的脱敏恢复页（不内嵌原文 JSON）；统一第 5 节保存管线（含 provider 预构建、一次性预算收敛只压缩一次、取消中性提示、结构化错误 `code` 与部分成功结果、辅助 key 主进程侧保留、`flagRules`/`grants` 保留）；接入 `webSearch` 三态编辑器与精确 `envKeyPresent` 指示；补显式「重新加载扩展」动作（固化启动 `extensionTrust` 快照 + 更新真实运行时 `tools`/`system` 引用）与受控文件打开 IPC。
- **第三期：预设引导、模型列表点选与结构化高级编辑器**
  - `listAvailableModels`（http(s) 白名单 + `redirect: "manual"` + 限字节读取 + 错误脱敏）与真实模型列表下拉（含可选最小对话验证按钮）、服务商预设卡；TUI onboarding 分步 + 可选推荐步重构与本地化（同步推进双语 Note 对应剩余项）、TUI 非 `Incomplete` 配置错误的 `r/o/q` 修复菜单。
  - `fast`/`pro` 结构化卡片、`auxiliary` 连接与三任务绑定编辑器（含 `contextWindow` 与纯数据安全预览、一键预设）、`permissions` 规则列表编辑器与 `resolveAction`+`decide` 试算预览；开放顶层 `reasoningEffort`（含 `createProvider` 非档位 `modelOptions` 门控修改）与 5 个压缩高级阈值键（含 schema 校验与 `inputLimit` 口径一致）。

每一期都保持 `config.json` 向后兼容：旧的最小 4 键配置在所有期次中打开设置中心都能正常显示真实默认值、无需被迫补齐高级字段；headless（`-p`）与脚本场景永远不进入交互引导。

### 交叉关系（supersession sweep 结果）

检索了 `.agents/notes/` 全树中涉及 `onboarding`、`config-editor`、`model-setup`、设置弹窗、配置编辑器的 Note，结论如下（相关交叉链接已同步写入旧 Note）：

- **部分取代（未来实施时生效，本 Note 当前为 `proposed`）**：[Reload User Configuration Between Turns](../../implemented/feature/2026-11-12-reload-user-config.md)。按原文，它继续拥有：原子写与乐观并发检查、TUI `masked input` 密钥输入遮罩、草稿暂存后整份校验再应用、不监听文件外部变化而由显式命令应用、`mode` 只作启动默认（当前权限策略不变）、MCP 生命周期绑定启动信任配置。桌面端「密钥不进 renderer」作为本提案同样保留的边界（§1）由 Desktop 侧约束承接。本提案在落地后部分取代其「以固定的一张字段编辑表替代一切 JSON 处理」的呈现方式选择与「重载边界只写在 Note 里、UI 只给统一 applied 提示」的局限：表单改由目录驱动，而所有配置查看/修改都不再提供绕过密钥遮罩的裸 JSON 视图（异常 JSON 统一用系统默认编辑器修复后显式重读）。
- **部分取代 UI 入口范围（不改其路由与参数隔离决策）**：
  - [Auxiliary Task Model Routing](../../implemented/architecture/2026-12-31-auxiliary-task-model-routing.md) `## Consequences` 中「`/config` TUI 表单与 Desktop 模型设置弹窗暂不编辑 `auxiliary` 命名连接与任务绑定」的 UI 排除条款在第三期落地后部分取代；其连接完整元组、保留名、`primary`/`auxiliary` 语义、参数隔离、fail-closed review 与 fallback 行为全部保留。本 PR 同时把该 Note `## Consequences` 中关于表单旧字段的现状条目更新为当前真实状态（原条目误写「旧 `reviewModel` 仍显示在旧字段中」，且 #82 已把 `context.summaryModel` 移出 TUI `FIELDS`——更新为两端表单均不显示这两个废弃键），不改动其历史 Alternatives。
  - UI 档位管理能力范围：按 [Two-Tier Model Selection](../../implemented/architecture/2026-12-31-two-tier-model-selection.md)（其 `Decision` 的档位选择器条目与 `Consequences` 的 UI 现状条目）及历史相关记录 [Experimental Model Tiers](../../implemented/feature/2026-11-14-experimental-model-tiers.md)（`Decision` 的弹窗条目，作为相关历史 Note 交叉引用；UI 决策主归属为前者）所描述的当前 UI 能力边界——切换档位、弹窗在档位生效时修改对应 `modelTiers.<tier>.model`、不能定义/编辑档位结构本身——这一 UI 能力边界在第三期部分取代。`fast`/`pro` 两档枚举、档位内禁写 `apiKey`、窗口校验、`tier: null` + `tierId` 持久化、下拉不含 `base` 项、预算确认压缩等规则**全部保留**。
- **保留为边界约束、不取代**：[Single Provider Configuration Source](../../implemented/architecture/2026-11-11-single-provider-configuration-source.md)（主连接与辅助连接元组来源、环境隔离）与 [Bilingual Product UI](../../proposed/feature/2026-12-31-bilingual-product-ui.md)。后者与双语提案是**协作而非取代**关系：双语 Note 继续拥有 `language` 字段、`t()`/`I18nKey` 词典约束、模型可见文本固定英文与 `<Static>` 不重译规则；本提案重构 onboarding 与 `settingsWarnings` 展示时直接使用该词典机制并就地回填其 `Current progress` 剩余项（若本提案先落地结构改造，新文案直接以 `I18nKey` 写入共享词典，不保留英文硬编码中间态）。
- 与 [Two-Tier Model Selection](../../implemented/architecture/2026-12-31-two-tier-model-selection.md) 一样需要向会话写模型选择的交互仍走 `model-transition` 预算检查与确认压缩，不在设置中心另造绕过预算的切模型路径。

## Alternatives considered

**只修已查实的 bug 并把 `auxiliary`/`modelTiers` 等名字手工追加进现有 `FIELDS` 数组。** 这是调查过程中讨论过的最小方案（选项 C；其中移除废弃 `context.summaryModel` 一项已由 #82 先行落地）。继续保留手抄小表能止住一部分最刺眼误导，但否决作为唯一方案：① 仍存在 schema、`KNOWN_SHAPE`、`ConfigKey`、`FIELDS`、Desktop DOM、`/status` 六处手抄事实源，`a5eb85d` 加了 `language` 却漏同批 `modelTiers`、`f16e3ca` 没加 `auxiliary` 都是实际发生的漂移，继续手抄必然再犯；② 平铺字段加到二三十个仍解决不了「一次只显示 1 个字段」「用户不知道标准用法怎么组合」的问题——`auxiliary` 连接 + 任务引用和 `fast`/`pro` 卡片也不是几个平铺字符串输入框能安全表达的；③ 不解决 `mcp.json`/项目权限文件/Skills/指令文件完全不可见的问题。bug 修复被保留为本提案第一期的一部分，但不替代信息架构重做。

**让设置界面提供裸 JSON 文本编辑（无论是作为默认 `/config` 方式、高级「JSON 源码」标签页，还是 Desktop `invalid-json` 内嵌原文预填编辑器）。** 这是 [Reload User Configuration Between Turns](../../implemented/feature/2026-11-12-reload-user-config.md) 曾拒绝（其原文 Alternative 为 `Open the raw JSON in the TUI`）、本次调查提出候选设计后又在 PR #85 评审中明确二选一评估过的方案。初稿曾提议「在 `invalid-json` 时把原始 JSON 预填进 renderer 多行编辑框」和次级「JSON 源码」页，评审后否决并撤回，理由确凿：① 原文含主连接和辅助连接明文 `apiKey`，预填进 renderer 就必须经 IPC 把明文 key 发给渲染层，直接违反「renderer 永不接触明文 key」的安全地基；② 原生 `JSON.parse` 的 `SyntaxError.message` 可能引用文件源码片段（`settings.ts` 已有专门注释防此泄漏），内嵌编辑与错误展示都增加泄密钥面；③ 乐观锁 `contents` 与 `writeSettingsDocument` 第二参极易被 UI 层手工拼装写错；④ 裸 JSON 无枚举选择、真实默认值与连接引用防错，而手写 `modelTiers`/`auxiliary` 的 `strictObject` 拼错键正是当前用户最容易卡死启动的场景。因此最终选择对称替代：Desktop `invalid-json` 与 TUI `r/o/q` 统一走「**用系统默认编辑器打开固定路径 + 显式重新读取**」，重读只走只读加载与完整校验、renderer 从不接触原文，也不增加裸 JSON 直写 IPC。表单自身结构字段仍通过 schema 允许的高级配置（如新增顶层 `reasoningEffort`、`contextWindow` 和 5 个压缩阈值）进入受控编辑，不需要靠裸 JSON 兜底可达性。

**把所有配置（MCP 服务器、Skills 路径与启停、项目权限规则、指令文件路径）统一合并进 `config.json`。** 看似能让「一个文件管所有事」，但否决：① 项目 `.cooper/permissions*.json` 只能 ask/deny 是权限安全分层（防仓库自带配置给自己放行 allow），合并或错放会破坏 Rule 10/11 边界；② 项目 `.cooper/mcp.json` 默认不加载是 Rule 17 的信任门槛，塞进用户 `config.json` 的 UI 若顺手开启就绕过了启动信任语义；③ Skills 与 `COOPER.md`/`AGENTS.md` 是文件系统发现约定，强行改由配置数组枚举只会产生双份事实源与同步冲突。改为「存储归属不变、设置中心统一展示状态/警告/来源并提供受控打开文件与显式重载按钮」，成本更低且不触碰安全规则。

**把常用服务商的 `apiKey` 允许从环境变量读取（如 `OPENAI_API_KEY`、`MOONSHOT_API_KEY`）以降低首次配置摩擦。** 用户不必把 key 粘进表单的诱惑很大，且部分 CLI 用户习惯 export key。否决：这与 [Single Provider Configuration Source](../../implemented/architecture/2026-11-11-single-provider-configuration-source.md) 明确否决的逐字段环境来源拼装直接冲突——环境变量 key 可能属于另一个账号或网关，拼上 `config.json` 的 `baseURL` 会把 A 厂商的密钥发给 B 网关，而 SDK 环境隔离也正是为了防止这种隐式流动。本提案用服务商预设（免查 protocol/baseURL）+ `/models` 列表点选（免盲猜模型 ID）把手动输入压缩到「粘贴一次密钥」这一步，在不引入密钥来源歧义的前提下解决绝大部分首配摩擦。`webSearch` 的 `apiKeyEnv` 是既有例外且只发给固定 Tavily 端点（`web-search.ts` 硬编码 endpoint），UI 明确展示其环境变量读取状态，不扩大到主对话连接。

**在 `config.json` 允许持久 `mode: "auto"`、允许 `/clear` 重置模式到配置默认，或允许把任意服务商默认 baseURL 静默当作最终配置（不显示给用户确认）。** 均否决：第一违反 Rule 11「Auto 只能来自显式 `--mode auto` 或界面选择，配置/环境变量都不能选 Auto」；第二违反进程级模式作用域与两端现有 `/clear` 保持当前模式的行为（不应因改持久默认文案悄悄改变进程内权限边界）；第三违反现有「永不静默发明 baseURL、写盘值必须是用户可见确认过的具体 URL」原则（当前 `defaultEndpoint` 也特意只作 placeholder 并在用户按 Enter 后显式写入）。预设填地址是填入可见草稿输入框，保存前始终可见可改。

## Acceptance criteria

1. **目录与 schema 不再漂移**：自动测试从纯 `settingsSchema` 枚举配置叶路径集合 `S`，断言「所有标量条目 `path` ∪ 所有 `custom` 条目 `subPaths`」恰好等于 `S` 且无任何重复或交集；独立硬编码期望废弃集合 `new Set(["context.summaryModel", "reviewModel"])` 与 `DEPRECATED_SETTING_PATHS` 及目录 `deprecated: true` 条目集合精确相等，废弃键不出现在 TUI 或 Desktop 正常可编辑表单列表；`settings-schema.ts` 与 `settings-catalog.ts` **不依赖任何 `node:*` 模块、`settings.js` 或 core/host 根桶**（用测试扫描模块静态 import 或 esbuild 以 `platform: "browser"` 打包 `settings-catalog.ts` 验证通过）；`KNOWN_SHAPE` 与纯 schema 同源且保留废弃兼容键不报 `unknown setting`（废弃键只报迁移 warning 有测试钉住）；`config.sources` 覆盖标量配置键。
2. **功能可发现、标准用法可创建**：全新最小 4 键配置启动后，用户在 TUI `/config` 和 Desktop 设置中心无需手工编辑 JSON 即可：看到真实默认值（不是裸 `default`）；定义/修改 `fast` 或 `pro` 档位（含 `reasoningEffort`、`contextWindow`、`imageInput`）；开启 `imageInput`；配置顶层 `reasoningEffort` 与 `contextWindow`；选择 `webSearch` 三态并看到与运行判定完全一致的 `envKeyPresent` 提示；配置 `auxiliary` 命名连接与 `title`/`summary`/`review` 目标（含 `contextWindow` 覆盖）并看到不含 `provider` 实例、不泄露错误的纯 JSON 预览（`reasoningEffort: null` 显示 `provider-default`，非法 effort 草稿显示内联 `fieldPath` 错误而不抛未捕获异常）；添加 `permissions` allow/ask/deny 规则并用真实 `actionOf`/`analysis`+`resolveAction`+`decide` 预览（显示 `effect`/`by`/`source`，含 `exec` 分段 `allow` 前缀规则命中预览以验证 `analysis` 非空）；查看 MCP 连接成败、`skills` 列表与警告、权限三层文件状态、`COOPER.md`/`AGENTS.md` 指令来源，并在所有状态下通过封闭枚举按钮打开 `config.json` 或配置目录。
3. **保存即正确生效且不混淆作用域**：
   - TUI 在 `/config` 保存修改后的 `permissions`（或外部修改后在 `/config` 改任意字段保存）后，下一轮 `runAgent` 立即使用新权限规则，且 `--allow`/`--allow-exec` 的 `flagRules` 仍然保留、内存 `SessionGrants` 不被清空；Desktop 保存后更新 `chat.config` 生效。
   - 任何路径都不能把 `mode: "auto"` 写入 `config.json`——**包括原文件已手写 `"mode": "auto"` 时只修改其它无关字段再保存的场景**（保存后磁盘文件不再含 `"mode": "auto"`，并向用户提示已清理非法值）；设置中心持久默认 `mode` 只能选择 `plan`/`ask`/`acceptEdits`。
   - 仅改 `imageInput` 或 `reasoningEffort`（含新增顶层键）时下一次请求确实使用新的图片能力与思考参数：三协议非档位（`tier: null`）模型配置顶层 `reasoningEffort` 后真实 wire 请求体携带对应 `reasoning_effort`/`output_config`（经 `createProvider` 门控修复验证），而未配置 `reasoningEffort` 时非档位请求体字段与当前基线完全一致（`max_completion_tokens`/`max_tokens` 默认行为不变）。
   - 未改动的默认值不被写进 JSON；可选字段清空且父对象为空时删除空父对象；原本存在于文件中的其他合法未编辑块与未知键保留；格式/类型非法的暂存输入在字段旁显示内联错误且不污染可保存 draft，Ctrl+S 失败时错误显示在设置面板内部而非仅 `<Static>` 历史行。
   - 生效时点精确：修改 `mode` 持久默认后当前会话模式不变，执行 `/clear`（或切换工作区）后**仍保持当前模式**，只有下次进程启动才采用新 `mode`；修改 `defaultTier` 后当前会话档位不变，`/clear` 新会话采用新 `defaultTier`（保留 `reload.test.tsx` 中 `Mode: ask` 不被外部 `mode: "plan"` 改变的契约）。
   - 预算收敛只跑一次：需要确认压缩的保存路径，用户确认后弹窗与模型摘要调用各只发生一次（不多花第二次摘要 token、不出现两次确认框）；取消确认时文件、运行配置、`effective` 历史与权限规则全部保持原样；非档位缩小 `context.window`/`hardLimit` 同样触发预算检查；配置高级阈值后 `modelSelection.inputLimit` 与 `modelBudget().limit` 一致。
4. **警告可见、密钥零外泄与受控文件 IPC**：
   - TUI 与 Desktop 在配置存在未知键、废弃迁移、`webSearch` 环境变量缺有效 key、`modelTiers` effort 回退时都能看到对应 `settingsWarnings`（Desktop 不再丢弃）。
   - Desktop **所有** IPC 返回值（`ConnectionStatus`/`DesktopState`/设置状态/错误对象/诊断数据）均不含主连接或任何辅助连接的明文 `apiKey`；**不存在返回 `config.json` 原始文本的 IPC**，配置恢复界面 DOM 中也不出现磁盘上的 `apiKey` 字符串，JSON 语法错误提示不回显原生 `SyntaxError` 原文片段。辅助 key 留空保存正确复用旧 key，改辅助连接 `baseURL`（含 path 段差异）/`protocol` 后留空 key 按 `sameEndpoint` 规则要求重输，不会把旧 key 发到新主机/新 path。
   - 打开文件/目录 IPC 安全测试：白名单枚举完整覆盖 `config`、`mcp`、`permissions-project`、`permissions-local`、`skills-project`、`skills-user`、`instructions-user`、`instructions-project`（文件类与目录类分别映射到主进程侧 `shell.openPath` 或 `shell.showItemInFolder`）；收到白名单之外的 `kind`、调用方附带的路径字符串参数、含 `..` 或 URI scheme 的参数时直接拒绝且 mock 的 `shell.openPath`/`showItemInFolder` **未被调用**；新建模板文件用 `wx` 排他写在已存在时不覆盖原文件（`mcp.json` POSIX `0600`）。所有配置相关 IPC 沿用 `main.ts` 的 sender/frame URL 校验。
5. **预设与模型列表可用且网络层不泄 key**：TUI onboarding 与 Desktop 首次连接均可选择服务商预设自动填 `protocol`/建议 `baseURL` 与模型示例，点「拉取模型」后能从本地 HTTP mock 返回的真实 `/models` 列表选择模型 ID（404/405 时允许手输继续，不卡死）；用户手输非默认 `baseURL` 后不会被预设强制改回。安全用例：① 跨源 302 重定向因 `redirect: "manual"` 不被跟随，重定向目标 mock 端点收不到任何请求、更收不到 `Authorization`/`x-api-key`；② 401/500 响应 body 中放入测试密钥字样时，UI 错误文本与 warnings 均不含该字样也不含 `apiKey`；③ `baseURL` 为 `file://...` 或非 http(s) 时直接拒绝且 mock fetch/服务器收到 **0** 次请求；④ 留空 key 拉列表时 renderer 发送的 IPC 入参不含已保存 `apiKey`。
6. **首次引导与异常恢复闭环**：
   - TUI 引导在 `language: "zh"` 或中文系统 locale 下显示中文文案；Esc 返回上一步而非退出进程；原文件有 `baseURL`/`apiKey` 但缺 `protocol` 时，只要用户未改动初始选定的协议或 `baseURL` 就不清 `apiKey`（原文件已有 `protocol` 且未改协议/地址时同样保留），只有实际修改协议或地址时才清空并提示确认；进入引导前打印已有 warnings；默认「跳过高级步骤」完成时文件只含用户确认的连接字段（稀疏写盘），选择高级项时只多写显式选择的键。
   - TUI 交互启动遇 JSON 语法错误不再无提示直接退出，显示 `r`（重新检查磁盘文件）/`o`（外部编辑器打开）/`q` 菜单并能在外部修好后按 `r` 正常进入（终端输出不含磁盘 `apiKey` 明文）；headless 缺配置或配置损坏仍直接报错退出码 1 且不写文件。
   - Desktop 对「JSON 合法但字段非法/`strictObject` 多余键」（`invalid-schema`）显示表单（密码框不回显已保存 key）及内联字段错误并可直接修好保存（或外部修改后点「重新读取」，有未保存草稿时给丢弃确认）；对「JSON 语法损坏」（`invalid-json`）显示文件路径、不含 `apiKey` 与源码片段的脱敏错误说明，以及「用系统默认编辑器打开」「打开配置目录」「重新读取」三个动作——在外部修好 JSON 后点击「重新读取」能恢复到 `ready`/`incomplete` 对应界面，损坏未修好则停留在恢复页；全程任何 IPC 不含 `apiKey` 明文或原文文本。
   - Desktop 首次保存连接成功（尚未选工作区）后自动弹出目录选择框；取消时欢迎页工作区胶囊显示本地化「选择工作区」文字而非空白，侧边栏标题随当前语言本地化。
7. **扩展诊断与显式重载可用且不突破 Rule 17**：
   - Desktop 能在一个界面看到 `mcp.json` 服务器的 `ok`/`failed` 与错误、工作区 `.cooper/mcp.json` 因项目级未信任而未加载的提示；Desktop 点击「重新加载扩展」后仍不连接项目 MCP 服务器（Rule 17 不破）。
   - **TUI/CLI 信任快照保持测试**：① 未带 `--mcp-project` 启动，运行中外部新建 `<workspace>/.cooper/mcp.json` 后点击「重新加载扩展」，仍不连接任何项目 MCP 服务器（`loadProject` 不被推断开启）；② 带 `--mcp-project` 与 `--mcp-config` 启动，修改这些文件后点击「重新加载扩展」，这些服务器仍在并按最新配置重连（无需退出进程），旧 MCP 子进程全部退出无残留，且重载不接受 renderer/外部传入的 `loadProject` 或路径覆盖。
   - **真实运行引用更新验证**：点击「重新加载扩展」后，用拦截 `stream` 的 provider 捕获下一轮真实请求，断言：请求的 `tools` 与系统消息 `messages` 头部 system prompt 反映最新工具列表、`Skills` 目录与修改后的 `COOPER.md`/`AGENTS.md` 指令（覆盖 TUI `active.current.tools` + `history.current[0]` 与 Desktop `workspace.tools` + `chat.messages[0]`，含技能数 0↔非 0 切换），同时尾部最新 `<cooper-runtime>` 模式通知保留、TUI `<Static>` 已提交历史行字节不变、JSONL 不新增 system 消息。
8. **设置与状态对齐**：Desktop `/reload` 与 TUI `/reload` 均重读用户配置与权限规则、不改变当前会话 mode/档位、不重连 MCP；两端 `/status` 均展示配置文件路径、窗口（含 assumed）、压缩开关、shell、webSearch 模式、imageInput 与三项 auxiliary 生效目标，且不泄露任何密钥。`USAGE.md` 补齐 `--allow`/`--allow-exec`、`git-bash`、`COOPER.md`、`.cooper/permissions*.json` 包装格式，并与新设置中心的分组/字段说明一致（不手写易过时的 `summaryModel` 清单）。
9. **门禁检查**：`npm run typecheck`、`npm test`（含 `npm run check:notes`）全部通过；新增测试覆盖上述 1–8 的可观察行为（Desktop 表单状态逻辑抽纯 TS reducer 测试，沿用仓库现有 Node + markup 测试风格，不为本提案强制引入 jsdom 依赖），并同步改写原本钉死「恰好 4 键 `toEqual`」与「固定字段方向键顺序」的旧断言为新契约断言。分期落地时 **Note 生命周期状态同步规则**（按 `.agents/notes/README.md` 整文件迁移，不把一个文件「部分移到 `implemented/`」）二选一并保持一致：① 本 Note 保持 `proposed` 跟踪所有未完成分期（在 `Proposal` 中更新已完成现状指针），直到全部分期完成后一次性移入 `implemented/`（重写 `## Proposal` 为现在时 `## Decision`，验收与风险折入 `## Consequences`）；② 某期独立落地需立即沉淀 `implemented/` 决策时，为该期新建或更新对应 `implemented/` Note 拥有其已落地规则，同时收窄本 `proposed/` Note 的范围为剩余未落地期次并双向交叉链接——同一规则绝不重复归属两篇 Note。

## Risks

- **元数据目录本身成为新的维护负担或过度抽象**：如果目录试图用声明式 DSL 描述所有条件逻辑（如 `sameEndpoint` 密钥复用、档位跨字段校验、`auxiliary` 引用完整性），DSL 会比代码更难懂。缓解：目录只描述**静态展示与基础输入约束**（标签、说明 key、枚举、默认值展示、分组、作用域、生效方式、是否废弃、`custom.subPaths` 归属）；跨字段与条件校验继续放在纯 `settings-schema.ts` 的 zod、`resolveConfig`、`validateAuxiliaryReferences` 与现有 `connection.ts` 规则中，结构化复杂块用 `kind: "custom"` 挂专用小组件并显式声明子路径归属，不强塞进通用标量渲染器。
- **纯叶子模块重构牵动现有 import**：把 schema/枚举常量抽到 `settings-schema.ts` 需要让 `settings.ts` 继续 re-export 原符号，漏掉某个 re-export 会破坏 CLI/host 测试导入；而纯枚举若从 core 根桶取会把 Node 依赖带进 renderer。缓解：分小步先抽纯常量/子 schema 再改 import（`settings.ts` 只做 re-export 与 IO/迁移函数保留），CI 与 Desktop 浏览器打包（含契约测试的 `platform: "browser"` 打包断言）双重卡住 Node 依赖混入。
- **设置中心信息量增加导致新手 overwhelm**：18 个 schema 顶层键（其中 `reviewModel` 为废弃顶层键，`context` 内还含废弃子键 `context.summaryModel`）加档位与辅助连接子结构后可能有数十个控件，反而违背「让用户轻松配好环境」的初衷。缓解：严格执行三级 `level`（`basic` 首屏、`recommended` 推荐卡、`advanced` 默认折叠）、四值 `scope` 与「当前会话」分离；引导默认路径始终是一条可一键跳过的短线（连接 → 保存进入）；稀疏写盘保证界面显示的高级默认值不会变成 JSON 里删不掉的显式覆盖。
- **开放压缩阈值（`pruneAt`/`summarizeAt`/`hardLimit` 等）可能被用户调成不安全组合**：虽然加了大小关系与 `(0,1)` 校验，用户仍可能设成 `hardLimit: 0.99` 压缩几乎不触发、或 `targetAfterSummary` 紧贴阈值频繁摘要。缓解：这些键放在默认折叠的「高级阈值」区并显著标注「一般无需修改；本地超 hardLimit 只触发有界本地压缩，最终窗口仍由端点裁决」，提供一键恢复默认；默认路径不展示也不写入。
- **「保留未知键」与「底线清洗/清理废弃键」之间的张力**：为兼容比当前版本更新的配置文件与现有 `reload.test.tsx` 契约，表单保留 `document.raw` 中未编辑的未知键，这会让旧文件里的 `env` 等历史遗留键继续留在磁盘上（加载忽略）；`mode: "auto"` 作为底线安全例外在保存时主动清理。缓解：界面警告区把已知废弃/未知键明确列出，并提供显式「清理已废弃配置键」按钮（预览将删除的键名后执行），把其余删数据决定权留给用户。
- **重新加载扩展（MCP/Skills/指令）改变后续轮次工具与系统提示**：重连 MCP 或重扫 Skills 后，下一轮发给模型的 `tools` 与系统提示中的技能目录/指令会变化，使后续请求的前缀缓存从工具定义/系统提示处断开（成本增加一次缓存 miss）。工具与系统消息重建后仍需保证 `tool_use`/`tool_result` 配对不受影响（重建只替换头部 system 消息，不动后续非 system 消息，且执行门禁要求空闲）。这是用户显式点击按钮换取「免退出整个进程重启」的收益，成本在按钮确认提示中写明；只发生在用户显式触发时，不做文件 watcher 自动重载（延续 `reload-user-config` 防「外部一改文件就悄悄改下一轮去向」的原则）。
- **服务商预设与模型列表随时间过期**：第三方网关的 `/models` 列表可能不包含推荐模型、返回分页或格式略有差异；预设里的模型示例也可能随模型迭代过时。缓解：预设的 `baseURL` 永远可改、模型输入框永远允许自由输入，`/models` 只作快捷建议；解析模型列表对非数组/缺 `id` 项容错跳过而非整单报错；预设表集中放在 host 一处纯数据常量便于小步更新，不把预设绑定死为唯一可选值。
- **Desktop 新增 IPC 面扩大攻击面**：打开任意文件路径若由 renderer 传路径给 `shell.openPath` 会变成危险的任意协议/路径打开接口（例如 `ms-settings:` 或 UNC 路径）；下发配置原文则会泄 `apiKey`。**明确约束**：
  - 打开配置/MCP/权限/Skills/指令文件的 IPC **不接受 renderer 传入任意路径字符串**，只接受封闭的枚举标识：`config` / `mcp` / `permissions-project` / `permissions-local` / `skills-project` / `skills-user` / `instructions-user` / `instructions-project`（每个枚举固定映射为文件或固定目录），由主进程根据 `cooperHome()` 与当前已打开工作区根自行解析受控绝对路径后调用 `shell.openPath`（文件）或 `shell.openPath`/`showItemInFolder`（目录），并沿用现有 `main.ts` 的 sender/frame URL 校验。该约束有专门的负向验收测试（验收 4），不只写在风险段落里。
  - 模板新建文件 IPC 同样只接受封闭目标枚举与确认标志，主进程固定解析目标路径后用 `wx` 排他写（`mcp.json` POSIX `0600`），不存在 renderer 指定路径或覆盖已有文件的通道。
  - 不提供读取/保存 `config.json` 原文文本的 IPC；所有返回给 renderer 的配置快照、预览、恢复状态与错误/warning 在测试中断言不含 `apiKey` 明文。
