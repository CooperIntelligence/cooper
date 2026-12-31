# Agent Note: 配置体验与统一设置目录（Settings Catalog、分层状态与预设引导）

Status: proposed

## Problem

用户反馈（已整理为 [Issue #81](https://github.com/CooperIntelligence/cooper/issues/81)）：Cooper 的配置入口建立在「`config.json` 已存在、用户已经知道字段名」的前提上做修改补救，而不是帮助用户从一开始就理解并搭建自己的环境；设置界面只覆盖不填就跑不起来的最小字段，保证了可回退启动，却没有呈现仓库预期的标准用法。

基于 `d82abe5` 的源码核查证实了这一判断，且暴露出比「字段少」更深的结构性问题：

1. **最小四元组是架构门禁，而 UI 只教了这四项**。`protocol`/`model`/`baseURL`/`apiKey` 在 [settings.ts](../../../../packages/host/src/settings.ts) 的 schema 中均为 `optional`，但 [config.ts](../../../../packages/host/src/config.ts) 的 `resolveConfig` 强制四者齐全；按 [Single Provider Configuration Source](../../implemented/architecture/2026-11-11-single-provider-configuration-source.md)，环境变量与 `--model` 等逐字段覆盖被刻意禁用。TUI onboarding 从零创建只写这 4 个键（外加可选 `context.window`），Desktop `#model-setup` 弹窗只有这 4 个输入框。仓库 README 主推的 `fast`/`pro` 分工与跨厂商 `auxiliary` 辅助路由在 UI 里无法从零建立；未配 `modelTiers` 时 Desktop 档位下拉根本不渲染。
2. **主对话思考强度与多项能力被 schema 或 UI 锁在墙后**。`settingsSchema` 共 16 个顶层键，TUI [config-editor.tsx](../../../../apps/cli/src/config-editor.tsx) 硬编码 13 个（一次只渲染 1 个字段、无清单与位置指示、12 项里 `model` 和数值/上下文项无 hint、仍列已废弃的 `context.summaryModel`），Desktop 模型弹窗硬编码 4 个（`/config` 在 Desktop 只是打开这同一个弹窗，`/status` 只有 7 行）。`imageInput`、`webSearch`、`defaultTier`、`modelTiers`、`permissions`、`auxiliary` 在两端表单均不可编辑；主对话基础模型（非档位）的 `reasoningEffort` 没有顶层配置键，`fallback` 的 effort 恒为 `undefined`；core [budget.ts](../../../../packages/core/src/context/budget.ts) 支持的 `pruneAt`/`summarizeAt`/`targetAfterSummary`/`hardLimit`/`keepRecentToolResults` 被 `contextSchema` 当未知键警告剥离，**手写 JSON 也调不了**。
3. **多处手抄字段表必然漂移，且测试没有防漂移契约**。`settingsSchema`、手工镜像的 `KNOWN_SHAPE`、[config.ts](../../../../packages/host/src/config.ts) 的 `ConfigKey`/`sources`（仅 12 键，未覆盖 `imageInput`/`mode`/`permissions` 等）、TUI `FIELDS`、Desktop `model-setup.ts` DOM 与两份 `/status` 各自维护。提交 `a5eb85d`（`modelTiers`）与 `f16e3ca`（`auxiliary` 并废弃 `context.summaryModel`）在 2026-12-31 同日合入，`config-editor.tsx` 只改了 i18n 文案，字段表未同步甚至保留了刚废弃的键。`onboarding.test.ts` 用 `toEqual` 钉死新文件恰好 4 键，`reload.test.tsx` 用方向键次数钉死字段顺序，`settings.test.ts` 名为 `"loads every field"` 的 fixture 实际只有 8 个键，`OnboardingApp` 与 Desktop 设置弹窗 DOM 无组件级行为测试。
4. **静默失效与误导性保存/重载**：
   - Desktop 在 [connection.ts](../../../../apps/desktop/src/connection.ts) 中丢弃 `loaded.warnings`，`config.settingsWarnings` 在 `apps/desktop/src` 零引用；键名拼错、废弃迁移、`webSearch` 因环境变量缺 key 被关闭、档位默认 effort 回退全部静默不可见。MCP `statuses`/`warnings`、Skills `warnings` 在 Desktop 同样不可见。
   - TUI `saveConfig`（[cli/app.tsx](../../../../apps/cli/src/app.tsx)）未调用 `reloadRules`：外部改了 `permissions` 后在 `/config` 改其他项保存会提示「已保存并应用」，但运行中的权限规则未更新。`saveConfig` 用 `parseSettings(values)` 校验副本却把未清洗的原始 `values` 写盘：`mode: "auto"` 在 `parseSettings` 中只 warning 不抛错，于是被写入文件但下次启动又被忽略（当前会话也不会变 Auto）。
   - 会话态与持久默认态混用同一提示：`/plan` 等模式命令与 `/fast` `/pro` 只作用于当前会话（不写 `config.json`），`/config mode` 只改下次启动默认，`defaultTier` 在 `/reload` 后不影响当前会话档位，但保存成功提示统一为 `Configuration saved and applied`。
   - 字段编辑器把未设置显示为字符串 `default` 而非真实默认值，暂存时不校验数字/布尔/枚举格式，错误推到 `<Static>` 滚动历史而非编辑器内联，无连接测试、无模板、无打开配置文件入口。
5. **连接探测浪费了 `/models` 列表且未覆盖常见服务商用法**。`probeEndpoint`（[onboarding.ts](../../../../packages/host/src/onboarding.ts)）请求 `GET /models` 后立刻 `cancel()` 响应体，只判 HTTP 200；用户必须盲填模型 ID。onboarding 文案虽提到 DeepSeek/gateways，模型示例却是 `gpt-4o-mini`、地址 placeholder 恒为 `https://api.openai.com/v1`（Anthropic 除外）；未知模型（如内部版 `k3.2-flash`）窗口按 200,000 (`assumed`) 推断、`imageInput` 默认 `false`，UI 均不给提示或开关。
6. **配置损坏时的恢复是外部手改死胡同**。TUI 只对 `IncompleteConfigError` 进引导，任何 JSON 语法错误、`strictObject` 多余键（手写 `modelTiers`/`auxiliary` 最易踩中）在交互 TTY 也直接退出进程，且进引导前的 `warnings` 不打印；引导缺 `protocol` 时 `keyScope.protocol` 初值为 `undefined`，baseURL 提交恒清空预填 `apiKey`；Esc 任意步直接退出进程，且向导全英文。Desktop 遇 `invalid` 隐藏表单、Test 和 Save，只给「打开配置目录」（非文件本身）与「重新检查」，而正常状态反而没有配置目录/路径入口。
7. **配置面分散在不同文件与作用域，界面没有统一导航**：
   - 权限规则：用户 `config.json` 的 `permissions` 数组（元素严格为 `{action, resource, effect}`，见 [config.ts](../../../../packages/core/src/permission/config.ts)）允许 allow/ask/deny；项目 `.cooper/permissions.json` 与 `.cooper/permissions.local.json` 文件顶层还必须是 `{"permissions": [...]}` 包装对象，且只允许 ask/deny（allow 丢弃告警，见 [files.ts](../../../../packages/core/src/permission/files.ts)）。文档未给这两个文件的内容示例，也没有规则查看/试算界面。
   - MCP：存于 `mcp.json`（顶层 `mcpServers`），项目级默认不加载（Rule 17）；Desktop 硬编码 `loadProject: false` 且从不展示 `mcp.warnings`。
   - Skills：扫描 `.cooper/skills`、`.agents/skills` 固定目录，`config.json` 无对应键，改后需重启且 `/reload` 不重扫。
   - 指令文件：`COOPER.md` / `AGENTS.md`（用户级 Cooper home 与项目根），`COOPER.md` 在 `USAGE.md` 完全未提及，`/reload` 不重读。

早期 [Reload User Configuration Between Turns](../../implemented/feature/2026-11-12-reload-user-config.md) 为了遮罩密钥、草稿暂存与整份原子写而拒绝「在 TUI 直接打开裸 JSON」——底层写入原语（原子替换、fsync、乐观并发比对、0600/0700）是对的，但它默认由手写固定字段表承担「可发现性」职责，而后来的功能并未回到这张表。本提案解决的是**配置信息架构与元数据单一事实源**，不是推翻单配置来源或原子写安全边界。

## Proposal

**一句话决策**：我们将建立 host 层唯一纯 TypeScript 的**设置目录（settings catalog）与结构化预设**作为表单、默认值展示、未知键形状和 `/status` 的共同事实源，用按「模型连接 / 模型分工 / 权限与审批 / 上下文与压缩 / 运行与界面 / 扩展与文件」分组的设置中心（TUI 与 Desktop 同源）和「连接预设 + 可选推荐搭配」两步引导替换现有的 4 字段门禁弹窗与 13 项轮换器，同时统一保存/重载管线、打通警告与配置损坏修复通道；我们接受维护一份显式元数据目录与更大界面代码面的成本，通过「推荐项与高级项分层折叠 + 稀疏写盘（未显式修改的默认值不落盘）+ 纯状态模块单测」控制复杂度与误配风险。

### 1. 保留不动的安全与协议地基（明确不 supersede 的边界）

- **单一配置来源与完整连接元组**（[single-provider-configuration-source](../../implemented/architecture/2026-11-11-single-provider-configuration-source.md)）：主连接 `protocol`/`model`/`baseURL`/`apiKey` 四元组仍全部必填、只从用户级 `config.json` 读取；`auxiliary.connections.<name>` 各自完整三元组；不支持从环境变量隐式读 API Key（含辅助连接 `apiKeyEnv`），不跨连接拼装字段；`withIsolatedSdkEnvironment` 保留。预设只预填非秘密的 `protocol`/`baseURL`/模型建议，密钥永远由用户显式输入。
- **原子写与密钥保护**：`writeSettingsDocument` 的临时文件、`fsync`、比对原 `contents` 的乐观锁、`rename`（POSIX `0600`/`0700`）保持不变。密钥明文只存在于用户配置文件与主进程/TUI 内存；Desktop renderer 永远不接收已保存的明文 `apiKey`（主连接与辅助连接一律只返回 `hasApiKey`）。warnings 文本不含密钥值。
- **硬规则不动**：
  - Rule 11：`auto` **仍不能**作为 `config.json` 持久默认 `mode`（持久默认只接受 `plan`/`ask`/`acceptEdits`）；`auto` 仍只能来自 `--mode auto` 或会话内显式命令/下拉。UI 把 `mode: "auto"` 在输入阶段就以内联错误拒绝，绝不写进文件。
  - 权限分层：`.cooper/permissions*.json` 仍只接受 ask/deny，allow 只能来自用户 `config.json` 的 `permissions`。
  - Rule 17：项目 `.cooper/mcp.json` 仍需显式信任（`--mcp-project`）；本提案**不**让 Desktop 自动加载项目 MCP（Desktop 改为显式展示「检测到项目 MCP 但未加载」提示与原因，不在本提案内修订 Rule 17）。若未来要给 Desktop 加项目 MCP 信任开关，必须单独修订 Rule 17。
  - Rule 18 / 15 / 16：模式切换只追加 `<cooper-runtime>` 不改写系统提示；`displayReasoning` 与 `continuation` 边界；会话 JSONL append-only、授权只存内存。模式与档位仍**不**写会话恢复默认权限（模式不随 resume 恢复）。

### 2. 单一事实源：设置目录 `settings-catalog`

在 `packages/host/src/settings-catalog.ts` 新建**纯 TypeScript、零 Node/Electron API**（不 import `fs`/`os`/`path`，语言文案只存 `I18nKey` 不预调用 `t()`）的目录模块，并在 `packages/host/package.json` 增加子路径导出 `"./settings-catalog"`（与 `@cooper/host/i18n`、`@cooper/host/commands` 同一模式），使 TUI、Desktop 主进程和 Desktop 沙箱 renderer 都能安全消费。

目录条目（`SettingDescriptor`）固定包含：

- `path`：点路径（如 `model`、`context.window`、`modelTiers.fast.reasoningEffort`）；对动态表或数组（`permissions` 列表、`auxiliary.connections.<name>`）提供 `kind: "custom"` 与子字段 schema 描述，由专用结构化组件渲染。
- `group`：六个固定分组之一（`connection` / `models` / `permissions` / `context` / `runtime` / `extensions`）。
- `labelKey` / `descriptionKey`：指向 `@cooper/host/i18n` 词典 key（渲染时经 `t(locale, key)` 解析，遵循双语 Note 的禁止模块顶层预翻译规则）。`descriptionKey` 必须解释「这个键控制什么、改错/不配会怎样」，不允许为空占位。
- `kind`：`string` / `secret` / `number` / `boolean` / `enum` / `shell` / `custom`；`enum` 给出受控选项列表（如 `protocol` 三协议、`mode` 持久默认三模式、`language` 三项、`reasoningEffort` 枚举）。
- `defaultDisplay(locale, effectiveConfig)` 或纯值：返回**真实生效默认值文本**（如 `64,000`、`16,384`、开启、`16,384`、当前推算窗口值并附 `assumed` 标记），绝不返回裸 `"default"` 字符串。`required: true` 字段缺失时显示「必填，未设置」。
- `scope`：显式三选一——`live-config`（写入 `config.json` 且立即作用于当前运行）/ `startup-default`（写入 `config.json`，仅下次进程启动或 `/clear` 新会话生效，如 `mode` 持久默认、`defaultTier`）/ `session-only`（不写入 `config.json`，只改当前会话，如模式下拉、`/fast` `/pro`；这类项**不**出现在 `/config` 字段编辑列表中，而在设置中心的「当前会话状态」卡片显示并给切换入口）。
- `applyRequirement`：`immediate` / `rebuild-provider` / `reload-rules` / `reconnect-extensions` / `restart-only`，供保存结果文案与重载逻辑共用。
- `level`：`basic`（分组首屏可见）/ `recommended`（推荐标准用法区，如双档分工、辅助任务）/ `advanced`（默认折叠的高级区）。
- `deprecated`：若字段已废弃（`context.summaryModel`、`reviewModel`），**不进入正常可编辑表单列表**；只在「检测到废弃配置」迁移横幅中出现，提供「迁移到 `auxiliary.tasks.*` 并移除旧键」一键按钮（点击后在草稿中执行迁移映射并删除旧键，用户确认保存才落盘）。

与现有 schema/校验的关系：

- `settingsSchema`（zod）继续作为运行时格式校验权威；目录不重复发明正则规则，`kind: enum/number/boolean` 的约束从同一来源定义。
- **删除手工维护的 `KNOWN_SHAPE` 镜像**，改由 schema/目录导出未知键收集形状；`ConfigKey` 与 `config.sources` 扩展覆盖所有非秘密标量配置（含 `imageInput`、`mode`、`permissions` 计数来源等，按需标注来源），不再只有 12 键。
- **补全 core 已有能力的配置通路（小而明确的 schema 扩展）**：
  1. 新增可选顶层 `reasoningEffort`（`reasoningEffortSchema.optional()`）：映射进 `resolveConfig` 的 `fallback` `makeSelection` 的 `reasoningEffort`（缺省仍为 `undefined`，与当前行为完全一致），并做 `validateModelRequest(protocol, baseURL, model, effort, "reasoningEffort")` 加载期预检。这样**不配 `modelTiers` 的用户也能给主模型设思考强度**（补掉当前只能借 `modelTiers` 绕道的结构缺口）。
  2. `contextSchema` 与 `resolveConfig` 正式放行 `pruneAt`、`summarizeAt`、`targetAfterSummary`、`hardLimit`、`keepRecentToolResults`（缺省仍为 `0.65 / 0.8 / 0.45 / 0.92 / 8`），并加跨字段迟滞校验：所有比例为 `(0, 1)` 内数值且满足 `pruneAt < summarizeAt < hardLimit` 与 `targetAfterSummary < pruneAt`，`keepRecentToolResults` 为正整数。它们在表单中放在「上下文与压缩 → 高级阈值」折叠区，配一键恢复默认（从 JSON 删除该键）。
- **契约测试防再漂移**：新增测试遍历 zod schema 叶路径与目录条目，断言**每个非废弃 schema 叶路径都有目录条目、每个目录标量条目都存在于 schema、任何 `deprecated` 条目不出现在表单字段列表**；同时断言 `KNOWN_SHAPE` 派生自同一目录且 `config.sources` 覆盖目录标量键。今后往 schema 加字段而不进目录会直接测试失败。

### 3. 稀疏写盘与未知键保留策略（明确写哪些键）

- **`config.json` 保持稀疏**：目录显示真实默认值，但保存时**绝不把未改动的默认值写进 JSON**。只有用户显式设置/修改的键写入；把可选字段清空等价于删除该键，若父对象因此变空（如 `context: {}`）一并删除空父对象（修掉当前遗留空对象的问题）。
- **未在表单中的合法字段与未知键保留**：沿用 `reload.test.tsx` 已钉住的「基于 `document.raw` 浅拷贝、只改用户显式修改的键」原则——用户在配置文件里手写的其他合法块（如手写的高级嵌套）或暂未识别的键不会被表单保存悄悄洗掉（避免比当前版本更新的配置被旧编辑器清空）；但**编辑器自身禁止产生非法值**（`protocol`/`mode`/`language` 用枚举选择器，数字/布尔暂存前即时校验类型与正数约束，非法输入保留在原输入框内并显示行内错误，不进 draft）。因此 `mode: "auto"` 这类「校验只在副本上删、原文写回」的路径被消除。
- 废弃键只有在用户显式点「迁移并清理旧键」时才从磁盘草稿删除并写入 `auxiliary.tasks.*`；不做静默改写。保存走统一 `parseSettings` + `resolveConfig` + `parseRuleList`（`permissions`）预检，任何 zod `strictObject` 多余键或类型错误以**字段路径 + 可读说明**显示在设置界面内部固定错误区（TUI 编辑器固定行、Desktop 弹窗内 alert 区），不再推进 `<Static>` 滚走。

### 4. 三层状态分离与六组信息架构

设置中心（TUI 的 `/config` 重构版与 Desktop 的「设置」对话框，替代现有 4 字段 `#model-setup` 作为通用设置入口）统一分成：

- **顶部固定条**（所有状态含 `incomplete`/`invalid`/正常均可见）：
  - 显示 `config.json` 完整路径；「打开配置文件」（文件存在时用系统默认编辑器打开，不存在时打开所在目录并提示文件名 `config.json`）与「打开配置目录」按钮。
  - 界面语言快速切换（`auto`/`zh`/`en`，调用现有 `language` 写入逻辑）。
  - 非阻塞警告列表：`settingsWarnings` 原样可见（中英文案随双语批次接入，见「交叉关系」），密钥永不显示。

- **「当前会话」卡片（与持久配置视觉分离，标注「仅当前会话，不写 config.json」）**：
  - 当前权限模式（`plan`/`ask`/`acceptEdits`/`auto` 四键即时切换，等价 `/plan` 等命令；显示当前模式来源）；当前档位/模型摘要（等价 `/fast` `/pro` 与档位下拉，遵守 [two-tier-model-selection](../../implemented/architecture/2026-12-31-two-tier-model-selection.md) 的档位项列表与预算确认规则，本提案不改其「下拉不含 base 项」规则）；会话内存授权（Session grants）条数与查看/清除入口；MCP 当前连接状态摘要。

- **六个配置分组**（左侧/顶部导航 + 内容区；TUI 用分组列表 + 右侧/下方详情，保留上下键与数字快捷键操作，显示分组与组内位置 `2/6 · 3/8`）：
  1. **模型连接（`connection`）**
     - 服务商预设选择卡：内置少量明确维护的非秘密预设（OpenAI Chat / OpenAI Responses / Anthropic 官方、DeepSeek、Kimi / Moonshot、OpenRouter、自定义 OpenAI 兼容网关）。预设只给出默认 `protocol`、建议 `baseURL` 与示例模型 ID 列表；选择后填入草稿，**地址输入框仍可自由编辑**，允许 `/models` 不可用的网关。
     - `protocol`（枚举下拉）、`baseURL`（显示建议后缀说明如 OpenAI 兼容通常含 `/v1`、Anthropic 兼容根路径）、`model`（既可手输也可从「拉取模型列表」返回的真实列表中筛选点选）、`apiKey`（密码遮罩；未改 protocol/baseURL 时留空保留已保存 key，规则沿用现有 `sameEndpoint`）。
     - 「测试连接并拉取模型」：host 新增纯函数 `listAvailableModels(protocol, baseURL, apiKey)`（复用 `probeRequest` 的 URL/header 构造，读取响应 JSON 并提取 OpenAI `{data: [{id}]}` 或 Anthropic `{data: [{id}]}` 模型 ID 列表，截断上限与错误脱敏处理，超时不返回原文密钥），在 `packages/host/src/onboarding.ts` 导出供 TUI 与 Desktop 共用；保留原 `probeEndpoint` 包装兼容旧调用。若端点不支持 `/models`（404/405）返回明确「端点不支持模型列表，可手填模型 ID 继续」而非判死刑；同时文案明确「列表可达 ≠ 所选模型可对话」，提供可选的「发送一次最小对话测试（maxOutputTokens=16）」按钮验证模型与协议真实可用（显式点击才发，不自动产生额外付费）。
     - `imageInput` 布尔开关放在此处（紧邻当前模型 ID，说明「声明模型支持图片输入，开启后 `view_image` 才向模型发送图片；跨档位可在档位内覆盖」），并在 `prepareConfig`/保存管线中纳入重建 provider 的判定键。
  2. **模型分工（`models`）——标准用法的主展示区**
     - **顶层兜底模型说明卡**：显示当前未启用档位时使用的顶层 `model`、`reasoningEffort`（新增顶层键）、`maxOutputTokens`、`context.window`、`imageInput`。明确解释「顶层 `model` 是必填兜底与未配档位时的主模型；档位切换跟随会话模型」。
     - **`fast` / `pro` 双档卡片**（`level: "recommended"`）：未配置时显示空态推荐卡「配置双档分工：日常用便宜快速的 fast，攻坚/规划用 pro（复用同一主连接地址与密钥）」，按钮「添加 fast 档」「添加 pro 档」直接在结构化表单创建（不强制同时配两档）。每档字段：`model`（必填）、`displayName`、`reasoningEffort`（默认显示「high（不支持则回退默认并告警）」并可显式选枚举）、`contextWindow`（placeholder 显示模型表推算值）、`maxOutputTokens`、`imageInput`。校验 `maxOutputTokens < contextWindow` 与 effort 预检内联展示。
     - `defaultTier` 选择器（`fast`/`pro`/未设置），旁边固定标注 `scope: startup-default`（新会话/`/clear` 默认档；当前会话切档请用「当前会话」卡片）。
     - **`auxiliary` 辅助任务区**（替代已废弃的 `reviewModel`/`context.summaryModel` 表单项）：
       - 三张任务卡 `title`（会话标题）、`summary`（上下文摘要）、`review`（Auto 权限审核）：每张卡显示**解析后的实时生效摘要**（主进程调用 `resolveAuxiliaryTarget` 返回非秘密展示模型：连接名、目标主机 hostname、model ID、实际 `reasoningEffort`、固定 `maxOutputTokens` 1024/4096/4096），并固定写明该任务会把什么内容发往该主机（`title`：首条用户消息前 4,000 字符；`summary`：待压缩的对话片段；`review`：待审批操作与近期证据摘要）。`review` 卡额外标注安全默认「默认跟随主模型 `primary`，改到便宜模型前请确认其审核能力」。
       - 目标选择器支持三种方式：「跟随会话主模型（`primary`）」「共享辅助模型（`auxiliary`，需先在下方定义 `auxiliary.model`）」「指定模型与连接（`{model, connection?}`）」；`reasoningEffort` 下拉含「任务默认」与合法枚举。
       - 命名连接 `auxiliary.connections` 子编辑器：添加/编辑/删除连接（名称校验正则与保留名 `primary`/`auxiliary` 冲突内联提示）；每条连接 `protocol`/`baseURL`/`apiKey` 齐全才可保存（被任务引用的连接禁止直接删除，提示先改引用或列出引用它的任务；引用不存在连接仍由 `validateAuxiliaryReferences` 兜底报错）。`apiKey` 处理：草稿里只有用户新输入的替换 key；**留空复用旧 key 的合并在主进程/TUI 宿主侧完成**（从 `document.raw` 按连接名填入 `values` 后再跑 `resolveConfig` 与写盘），renderer 从头到尾拿不到已有辅助 key。跨连接/删除 key 的规则与主连接一致：改 `protocol` 或 `baseURL` 时若同名连接复用 key 被拒，明确要求输入新 key（与主连接 `sameEndpoint` 语义对齐，防误把旧 key 发往新 host）。
       - 两个一键预设按钮：「全部恢复默认（跟随主模型，移除任务覆盖）」（只清 `auxiliary.model` 与 `auxiliary.tasks` 覆盖，保留已定义的 `connections` 供用户选择删除或确认一并清理——点击时给明确说明）与「标题用低价辅助模型（需已配共享辅助模型）」。
  3. **权限与审批（`permissions`）**
     - 持久默认 `mode`：三选一枚举 `plan`/`ask`/`acceptEdits`（可留空恢复默认 `ask`），标注 `startup-default` 并写明「Auto 审核模式需在当前会话显式开启（Rule 11），不能设为启动默认」。输入阶段不可能产生 `"auto"` 落盘。
     - 用户常驻规则 `permissions` 结构化列表：每行三个受控控件——`action`（枚举：`fs.read`/`fs.write`/`exec`/`exec.background`/`job.read`/`job.kill`/`net`/`mcp`/`skill.read`/`mcp.read`）、`effect`（`allow`/`ask`/`deny`）、`resource`（非空字符串，placeholder 给对应 action 的资源格式示例，如 `exec` 命令前缀、`fs.read` glob、`net` URL/主机）。严格对应 `parseRuleList` 的 `{action, resource, effect}`。
     - **规则试算预览**：输入一条示例动作（命令、文件路径或 URL）与效果参数，直接在宿主侧用 `parseRuleList` 解析当前草稿规则并与内置 floor 一起跑 core `decide()`（只读纯计算、不执行工具），显示最终判定 `allow`/`ask`/`deny` 及生效规则层级，让用户保存前就能看到规则是否按预期命中。
     - 下方只读展示项目层 `.cooper/permissions.json` 与 `.cooper/permissions.local.json` 是否检测到、贡献的有效规则数与告警（明确解释这两层只允许 ask/deny、allow 会被忽略），各配「打开文件」按钮（文件不存在时按钮写入模板 `{"permissions": []}` 前需用户确认，不静默建文件）。
  4. **上下文与压缩（`context`）**
     - 基础项：`context.window`（显示当前推算值与 `assumed` 标签，手填后覆盖）、`context.reserveOutputTokens`（显示默认 16,384）、`context.compact`（布尔开关，默认开）。标注 `/compact` 手动压缩命令入口（Desktop 支持情况见下方「斜杠命令与 `/status` 对齐」）。
     - 高级阈值折叠区（`level: "advanced"`）：本次正式开放的 `pruneAt`、`summarizeAt`、`targetAfterSummary`、`hardLimit`、`keepRecentToolResults`，每项显示默认值与迟滞关系说明，保存前做跨字段大小关系校验，提供「全部恢复默认阈值」按钮（只删这 5 个键，不动 `window` 等用户配置）。
  5. **运行与界面（`runtime`）**
     - `shell`：`kind` 枚举下拉（取自 `commandShellKinds`，按当前平台过滤不可用项或选中后内联提示平台限制，同步修正文档漏掉的 `git-bash`）+ 可选 `executable`（绝对路径校验），只读显示当前实际解析出的 shell 可执行路径。
     - `webSearch` 三态单选，彻底消除「以为配了搜索、结果静默关掉」：
       1. **默认免 Key 搜索（Tavily keyless）**：对应 JSON 中**不写 `webSearch` 键**；
       2. **使用自有 Tavily API Key**：写 `{provider: "tavily", apiKeyEnv}`，旁边输入环境变量名（默认 `TAVILY_API_KEY`），并由主进程/TUI 宿主**只返回布尔值 `envKeyPresent`**（不返回 key 内容）实时显示「已检测到该环境变量 / 当前环境未检测到有效 Key——选此项且未设置环境变量时搜索将被禁用（可在保存前改回免 Key 模式）」；若选了此项但环境变量缺失，保存给出明确二次确认或在界面显著位置保留警告（与 `settingsWarnings` 一致）；
       3. **关闭网页搜索**：写 `false`。
     - `maxOutputTokens`（显示协议相关默认说明与 64,000 兜底值）、`showReasoning`（说明各端实际效果：TUI 推理展示、Desktop 推理摘要与卡片默认展开行为）、`language`（枚举 `auto`/`zh`/`en`，即时生效）。
  6. **扩展与配置文件（`extensions`）——统一可观测，不改存储归属**
     - 该组不强迫 MCP、Skills、指令文件搬进 `config.json`（它们的信任与归属边界不同），而是做**统一诊断视图 + 显式重载动作 + 打开文件按钮**：
       - **MCP**：显示用户级 `mcp.json` 路径与「打开/新建 `mcp.json`」（新建模板 `{"mcpServers": {}}` 经确认后写入）；列出每个 server 的连接状态（`ok · N tools` 或 `failed · 错误`）与来源文件、`mcp.warnings`；若检测到 `<workspace>/.cooper/mcp.json` 但未加载，显著提示「工作区含项目级 MCP 配置，默认不加载（安全规则 Rule 17）」，CLI 说明需以 `--mcp-project` 启动并重启，Desktop 说明当前桌面端不加载项目级 MCP（**不**在本提案中改 `loadProject` 或绕过信任）。
       - **显式「重新加载扩展（MCP / Skills / 指令文件）」按钮**：仅在空闲时可用。执行时关闭旧 MCP `PreparedTools`（释放子进程与连接）、重新 `prepareTools`、重新 `discoverSkills` 与 `loadProjectInstructions`，原子替换宿主/运行时持有的工具集、`mcp` 报告、`skills` 目录与 `instructions` 文本，并用新工具与指令重建后续轮次的系统提示。TUI 当前把 `mcp`、`skills`、`instructions` 作为挂载时固定 props（`app.tsx`/`index.tsx`），需将其提升为可更新的 React state（仍保持已提交的 `<Static>` 历史行不重绘，符合 Rule 7）；Desktop 更新 `Workspace` 的 `tools`/`prepared`/`skills`/`instructions` 并同步后续 `snapshot`。界面在执行前明示：「重新加载会关闭并重启 MCP 服务进程，下一轮将使用新的工具列表与技能目录」。`/reload` 保持只重读用户配置与权限规则（不做隐式扩展重载），两者文案明确区分。
       - **Skills**：只读列出当前发现的技能（`project:`/`user:` 作用域、来源目录、名称与描述）与 `skills.warnings`，提供「打开项目 skills 目录」「打开用户 skills 目录」按钮；说明新增/修改后点击上方「重新加载扩展」或重启生效。
       - **项目与用户指令**：显示 `loadProjectInstructions` 实际加载的文件路径（`COOPER.md` 或 `AGENTS.md`、字符数、`truncated` 截断标记）与「打开文件」按钮（不存在时显示建议创建路径），并在 `USAGE.md` 补充 `COOPER.md`/`AGENTS.md` 说明。同时补齐 `USAGE.md` 中 `.cooper/permissions*.json` 的 `{"permissions": [...]}` 顶层包装示例、CLI 参数表遗漏的 `--allow`/`--allow-exec`、`shell` 的 `git-bash` 等文档缺口。

- **斜杠命令与 `/status` 对齐**：
  - `/config [设置项]` 保留参数跳转，但参数名从目录匹配（支持分组名或字段点路径，未匹配时在编辑器内提示可用分组名，而不是拒绝打开）；命令补全对 `/config` 的参数补全合法目录字段/分组名。TUI `/config` 打开分组设置界面；Desktop `/config` 描述从 `open model settings` 改为打开统一设置中心（仍保留「模型连接」分组为其默认首屏或原入口锚点，避免老用户找不到改模型的地方）。
  - Desktop 补齐 `/reload`（行为与 TUI 对齐：重读 `config.json` 与三层权限规则文件，保留当前会话 mode 与当前档位，不动 MCP/Skills）与 `/mcp`（只读状态弹窗，复用 G6 数据）；`/compact` 是否引入 Desktop 单独评估（Desktop 已有自动压缩与切换确认压缩，本提案不强制加 `/compact`，在 `/help` 中如实列出支持范围）。
  - TUI 与 Desktop 的 `/status` 共用 host 的格式化输入模型（放在 `packages/host`，两端只负责渲染容器），至少都展示：配置文件路径、当前模式与来源、当前档位/模型与来源、窗口与 `assumed`、输出预留、压缩开关、shell、webSearch 模式（不含 key）、`imageInput`、三项 `auxiliary` 生效目标、`settingsWarnings`、权限规则有效条数、指令来源；密钥一律只显示 `set/unset`。

### 5. 统一保存管线（TUI 与 Desktop 共用同一语义顺序）

把「保存表单草稿」与「重载外部文件」收敛到 host 定义顺序、两端各自执行的同一管线（TUI 的 `saveConfig`/`reloadConfig` 与 Desktop 的 `saveConnection`/`/reload` 都遵循，配跨端行为契约测试）：

1. **构造候选并离线校验（零副作用）**：基于 `document.raw` 应用草稿改动（辅助 key 留空复用与主 key `sameEndpoint` 判断都在此宿主层完成），运行 `parseSettings` → `resolveConfig`（含 `selectModelTier` 保留当前档位逻辑）→ `parseRuleList`（候选 `permissions` 与项目规则文件合并预检）。任何失败停止，文件与运行态都不动，错误内联显示字段路径。
2. **预构建易失败的运行时对象与预算确认（仍未写盘）**：若 provider 相关输入变化——判定键显式包含 `protocol`/`baseURL`/`model`/`apiKey` 变化、`maxOutputTokens`、有效 `modelSelection` 的 `model`/`reasoningEffort`/`maxOutputTokens`/`imageInput` 变化——先 `createProvider`；准备 `shell` 命令工具与 `webSearch` 工具替换；预解析权限规则列表（`reloadRules` 的纯解析部分）。若模型/窗口变化需要历史预算收敛，先跑预算估算与压缩确认：
   - 用户取消压缩 → **不写文件、不改运行态**，界面以普通提示（非红色错误）告知「已取消：未保存更改，对话保持不变」，设置面板按各端一致性规则保持打开供修改（两端统一为保持设置面板打开并显示中性取消提示）。
   - 预算确认通过 → 先在副本历史执行 `compactForModel` 验证可收敛（或沿用现有 `prepareModelHistory` 的副本预演），确认最终内存切换计划可执行后再进入写盘步骤，避免「文件已写但会话状态没落上」。
3. **原子写盘**：调 `writeSettingsDocument(document, mergedRawDraft)`；乐观锁冲突时报 `config.json changed`，界面提供「重新读取外部最新配置」按钮（Desktop 已有类似按钮，保留并纳入状态机显式状态而非正则匹配英文错误消息——同时修掉 `model-setup.ts` 靠英文错误正则判断显示 Reload 按钮的耦合，改用结构化错误 code）。
4. **一次提交运行态（原子激活）**：写盘成功后按固定顺序一次性替换内存引用——provider 与 `config`（含新 `auxiliaryRuntime`、`context`、`webSearch`）、shell 工具与 webSearch 工具、`permissionRules.current`（**修复当前 `/config` 保存不刷新权限规则**；项目 `.cooper/permissions*.json` 的磁盘重读若遇写后外部文件语法错误，因第 1 步已预检且第 3 步写盘成功，激活时使用第 1 步已解析好的规则列表快照，不再二次读盘失败导致半激活）、`language` locale 状态；会话 `model-selection`/`model-switch` checkpoint 若需追加，先准备好事件并在激活时写入。
   - 若写盘成功后会话持久化附加记录失败，返回**结构化部分成功结果**（而非普通异常字符串）：界面明确提示「配置已写入 config.json（下次启动生效），但当前会话切换未完成：{原因}」，并提供「重试应用到当前会话」按钮。不再出现「文件已改却像没保存」的误导。
5. **如实报告生效范围**：返回结果包含 `appliedNow: string[]` 与 `deferred: string[]`（基于各描述符 `scope` 与 diff 计算）。例如改了 `mode` 持久默认与 `defaultTier` 时提示：「已保存到 config.json：默认模式与默认档位将在下次启动或新会话（`/clear`）生效；当前会话设置未改动」，绝不笼统只说 `Configuration saved and applied`。

### 6. 首次引导与异常配置恢复

#### TUI onboarding（`apps/cli/src/onboarding.tsx` 重构）

- **本地化与导航**：所有文案接入 `t(locale, ...)`（初始 `locale` 取已有 `language` 或按系统 locale 经 `resolveLocale` 解析；与双语 Note 共享词典 key，见交叉关系）；Esc 返回上一步，首步欢迎页按 Esc/q 才退出，最后一步前都有返回路径。进入引导前先把 `IncompleteConfigError.warnings` 打印出来。
- **修复 `apiKey` 误清**：`keyScope` 初值直接用当前组件内已确认的 `protocol` 与 `baseURL`（或已预填值解析后的等价三元组），只在 `protocol` 或解析后 `baseURL` **相对于该 key 所属 scope 真正发生变化**时清空 `apiKey`；配置只有 `model/baseURL/apiKey` 缺 `protocol` 且用户选择与预填 `baseURL` 匹配的协议时不再清 key，若协议变化则明确提示「协议变更，需确认密钥仍适用于该端点」。
- **三步主流程 + 可跳过的一步推荐搭配**：
  1. **服务商与协议预设**：预设卡选择（自动带出 `protocol` 与建议 `baseURL`、对应示例模型 ID，如 DeepSeek/Kimi/OpenAI/Claude 各自真实示例，不再只给 `gpt-4o-mini`），可选界面语言（默认跟随系统/`auto`）。
  2. **密钥、连接验证与选模型**：先填 `baseURL` 与密钥 → 调 `listAvailableModels` 拉模型列表填充可筛选列表（也允许手输）→ 确认 `model` 与 `context.window`（placeholder 显示模型表推算值及是否 `assumed`，显式填写才写 `context.window` 覆盖）。探测失败可重试、修改或「跳过验证继续」（明确标注未验证，语义沿用现有 `c` 键跳过）。
  3. **保存基础连接（1 分钟完成）**：确认将写入的文件路径、非秘密字段摘要与 `settingsWarnings`，保存后进入主界面，并在首屏给一条可忽略的通知：「可在 `/config` 继续配置 fast/pro 双档、辅助模型分工与权限规则」。
  4. **可选「顺手配置标准工作流」（可一键跳过，默认焦点在「稍后配置，直接进入」以避免拖延新手）**：用户主动点进才展开三个简短选择——启动默认模式（`ask` 默认，说明 Plan/Ask/Accept edits 与会话内可随时 `/auto`）、是否设置双档（给一个 fast 模型 ID 输入，自动把当前模型建议为 pro，可改；跳过则不写 `modelTiers`）、标题辅助模型（默认跟随主模型，或绑定刚配的另一连接）。**只有用户在这一步显式选择的项才写入 JSON**。
- **对既有测试钉住行为的调整**：放弃 `mergeOnboardingConfig`「永远只产 4 键」的旧 `toEqual` 硬编码，改为断言「默认路径只写连接四元组与显式填写的可选字段（稀疏写盘），不注入未选择的默认键」；预设纯函数 `mergeOnboardingConfig` 扩展接受可选的显式 `settings` 补丁（`language`/`mode`/`modelTiers`/`auxiliary` 中用户显式选定的键）并在合并后走 `parseSettings` 校验。

#### Desktop 首次启动与设置弹窗状态机（`model-setup.ts` / `connection.ts`）

- **首次无配置（`incomplete`）**：仍强制先连主模型（保留 `data-required` 门禁，未配置主连接不能发对话），但弹窗升级为「模型连接」分步卡：首屏即显示配置文件路径、语言切换、服务商预设（点选即填 protocol 与 baseURL，地址可改）、模型 ID 带示例 placeholder 且支持拉取 `/models` 列表点选、密钥遮罩与留空复用提示。`Open config folder` / 打开配置目录按钮**所有状态都显示**。
- **保存后落地**：若保存前未打开工作区（首次配置），关闭弹窗后**自动触发一次系统工作区目录选择框**（用户取消则回到欢迎页）；同时修复欢迎页工作区胶囊按钮无文字的问题（初始显示本地化的「选择工作区 / Open workspace」，不依赖 `displayState` 才赋值）与侧边栏硬编码英文 `"Open workspace"`（纳入 `UI_TEXT_BINDINGS`）。欢迎页加一张「推荐下一步」卡（配双档、配辅助模型、了解权限模式），点击打开统一设置中心对应分组。
- **配置损坏/字段非法（`invalid`）不再一刀切隐藏表单**：
  - 区分两种错误：**JSON 能解析为普通对象但 schema/跨字段校验失败**（`kind: "invalid-schema"`，`connection.ts` 在 `readSettingsDocument` 成功后单独捕获 `parseSettings`/`resolveConfig` 错误归类）→ **仍显示设置表单**（预填 `document.raw` 里可识别的值）并内联列出具体字段路径错误，用户可直接在表单里改好保存，也可切到「JSON 源码」页手改。
  - **JSON 语法错误或根节点非对象**（`kind: "invalid-json"`）→ 显示**内嵌多行 JSON 编辑框**（预填从新增的 `readSettingsRawText(home)` 读到的原始文本；`readSettingsRawText` 只读文件字节与存在性、不解析 JSON，因此不会因语法错误抛错）+ 解析错误提示 + 「用系统编辑器打开」按钮 + 「校验并保存」。保存时先在主进程 `JSON.parse` → `parseSettings` → `resolveConfig` 全量通过，再构造 `SettingsDocument = { file, contents: 原始文本, raw: 解析出的对象 }` 调 `writeSettingsDocument`（**保留原 `contents` 作为乐观锁基准**，外部若已改动则拒绝覆盖并提示重读）。验证失败时原文件字节保持不变，弹窗保持打开显示内联错误。
  - 所有配置错误类型（zod 字段错误、`baseURL` 错误、`config.json changed`、压缩取消）改用结构化 `code` 字段经 IPC 传给 renderer（如 `SettingsIpcError { code, fieldPath?, message }` 或返回 `{ ok: false, code, message }` 结果对象替代跨 IPC 抛普通 Error 后正则匹配字符串），消除 `model-setup.ts` 对英文消息正则的耦合。

#### TUI 启动遇到非法配置时（`apps/cli/src/index.tsx`）

- 保持非交互/headless 直接失败退出（脚本契约不变，退出码 1）。
- 交互 TTY 下遇到非 `IncompleteConfigError` 的配置错误（JSON 语法或 schema 失败）不再立即退出进程，改为进入精简的终端修复菜单，显示脱敏后的错误详情与文件路径，给三个选择：`r` 重新加载外部已修复的文件（循环重试 `loadConfig` 直到通过，等价于给外部编辑器修复一个原地重试入口而不必先杀进程）、`o` 用系统默认编辑器打开 `config.json`（Windows `start "" <file>` / macOS `open` / Linux `xdg-open`，经 shell 转义调用并等待或提示修好后按 `r`）后按 `r` 重试、`q` 退出。不在 Ink 单行 `TextInput` 里硬塞大段多行 JSON 编辑（避免终端多行编辑与粘贴体验陷阱），而 Desktop 用原生多行文本域提供内嵌 JSON 编辑。

### 7. 权限规则与连接的文档/发现性补齐（低成本同批或先行项）

- `README.md` 快速开始与 `USAGE.md` 增加一个**带注释说明的标准完整示例**（文档代码块中列出四连接字段 + 可选 `fast`/`pro` + `auxiliary` + `language` + `context.window` + 一条 `permissions` 示例，并逐项标注哪些可省略及默认行为），让「仓库预期的标准用法」在文档首页和设置预设中一致。
- `USAGE.md` 修正已核实错漏：`/config` 可编辑字段清单、`--allow`/`--allow-exec` 参数表、`git-bash` shell 类型、`.cooper/permissions*.json` 的 `{"permissions": [...]}` 文件包装示例与 allow 限制、`COOPER.md`/`AGENTS.md` 指令文件说明、MCP 修改后如何生效（`/reload` 不重连 MCP，需「重新加载扩展」或重启）。
- `apps/cli/src/index.tsx` 的 `--help` Configuration 段补最小 JSON 示例与 `modelTiers`/`auxiliary`/`permissions` 指针（指向 `/config` 设置中心与 `USAGE.md`）。
- `buildSystemPrompt` **不**塞入整套配置手册（避免污染每次请求与系统提示前缀缓存）；只在系统提示的工具/环境说明保持原样的前提下，确认内置斜杠命令 `help` 文本（用户侧）包含配置分组指引。模型若被用户问「怎么配双档/辅助模型」，可通过读取仓库 `USAGE.md`（在工作区内时）回答，无需改系统提示常驻 token。

### 8. 实施分期与边界（每期独立可合并、不改变未到期部分的默认语义）

- **第一期：止错、打通警告与目录骨架**
  - 修 `saveConfig` 不重载规则与 `mode: "auto"` 写盘、引导 `apiKey` 误清与 warning 打印、TUI `imageInput` 变更不重建 provider、Desktop `saveConnection` 未捕获 `CompactCancelledError` 的一致处理（两端统一为第 5 节第 2 步语义）。
  - 建 `settings-catalog` 模块与 schema↔目录契约测试（覆盖现有 schema 字段与 `KNOWN_SHAPE` 派生、扩展 `ConfigKey`/`sources`）；Desktop 接 `settingsWarnings`、MCP `statuses`/`warnings`、Skills `warnings` 到设置页/`/status`；两端 `/status` 信息对齐（Desktop 加 `/reload`）。
  - 先修 `USAGE.md` 与 `--help` 的明确错漏。
- **第二期：统一设置中心与恢复通道**
  - TUI `/config` 改为目录驱动的分组可见列表 + 枚举/数字/布尔内联控件 + 内联错误区 + 行内真实默认值；废弃字段移出表单并提供一键迁移。
  - Desktop 模型弹窗升级为分组设置中心（含「模型连接」默认页），全状态显示配置路径与打开文件/目录按钮；`invalid-schema` 显示表单、`invalid-json` 提供内嵌 JSON 编辑器与乐观锁保护；统一第 5 节保存管线（含 provider 预构建、预算取消中性提示、结构化错误 `code` 与部分成功结果、辅助 key 主进程侧保留）；接入 `webSearch` 三态编辑器与 `envKeyPresent` 指示；补显式「重新加载扩展」动作与 TUI props → state 改造。
- **第三期：预设引导、模型列表点选与结构化高级编辑器**
  - `listAvailableModels` 与真实模型列表下拉（含可选最小对话验证按钮）、服务商预设卡；TUI onboarding 三步 + 可选推荐步重构与本地化（同步推进双语 Note 对应剩余项）、TUI 非 `Incomplete` 配置错误的 `r/o/q` 修复菜单。
  - `fast`/`pro` 结构化卡片、`auxiliary` 连接与三任务绑定编辑器（含 `resolveAuxiliaryTarget` 实时预览、一键预设）、`permissions` 规则列表编辑器与 `decide()` 试算预览；开放顶层 `reasoningEffort` 与 5 个压缩高级阈值键（含 schema 校验）。

每一期都保持 `config.json` 向后兼容：旧的最小 4 键配置在所有期次中打开设置中心都能正常显示真实默认值、无需被迫补齐高级字段；headless（`-p`）与脚本场景永远不进入交互引导。

### 交叉关系（supersession sweep 结果）

检索了 `.agents/notes/` 全树中涉及 `onboarding`、`config-editor`、`model-setup`、设置弹窗、配置编辑器的 Note，结论如下（相关交叉链接已同步写入旧 Note）：

- **部分取代（未来实施时生效，本 Note 当前为 `proposed`）**：[Reload User Configuration Between Turns](../../implemented/feature/2026-11-12-reload-user-config.md)。它继续拥有：原子写与乐观并发检查、密钥遮罩不传给渲染层、草稿暂存后整份校验再应用、不监听文件外部变化而由显式命令应用、权限模式不被重载切换、MCP 生命周期绑定信任边界。本提案在落地后取代其中「固定的一张 `/config` 字段表 + 拒绝一切 JSON 视图」与「重载范围边界只写在 Note 里、UI 只给统一 applied 提示」的部分：表单改由目录驱动，并提供受限的 JSON 源码修复视图（仅用于 `invalid-json` 或高级页，仍经同一原子写与整份校验，不是自由无校验文本保存）。
- **部分取代 UI 入口范围（不改其路由与参数隔离决策）**：
  - [Auxiliary Task Model Routing](../../implemented/architecture/2026-12-31-auxiliary-task-model-routing.md) 中「`/config` TUI 表单与 Desktop 模型设置弹窗暂不编辑 `auxiliary`」的 UI 排除条款在第三期落地后部分取代；其连接完整元组、保留名、`primary`/`auxiliary` 语义、参数隔离、fail-closed review 与 fallback 行为全部保留。同时勘误该 Note 第 110 行关于「旧 `reviewModel` 仍显示在旧字段中」的表述：实际 TUI `/config` 的 `FIELDS` 与 Desktop 弹窗均未显示 `reviewModel`，显示的是 `context.summaryModel`（本次一并修正事实描述，不改动历史 Alternatives）。
  - [Two-Tier Model Selection](../../implemented/architecture/2026-12-31-two-tier-model-selection.md) 与 [Experimental Model Tiers](../../implemented/feature/2026-11-14-experimental-model-tiers.md) 中「Desktop 弹窗只能改当前生效档位的 `model` / 只能切换不能定义档位」的 UI 限制在第三期部分取代；`fast`/`pro` 两档枚举、档位内禁写 `apiKey`、窗口校验、`tier: null` + `tierId` 持久化、下拉不含 `base` 项、预算确认压缩等规则**全部保留**。
- **保留为边界约束、不取代**：[Single Provider Configuration Source](../../implemented/architecture/2026-11-11-single-provider-configuration-source.md)（主连接与辅助连接元组来源、环境隔离）与 [Bilingual Product UI](../../proposed/feature/2026-12-31-bilingual-product-ui.md)。后者与双语提案是**协作而非取代**关系：双语 Note 继续拥有 `language` 字段、`t()`/`I18nKey` 词典约束、模型可见文本固定英文与 `<Static>` 不重译规则；本提案重构 onboarding 与 `settingsWarnings` 展示时直接使用该词典机制并就地回填其 `Current progress` 剩余项（若本提案先落地结构改造，新文案直接以 `I18nKey` 写入共享词典，不保留英文硬编码中间态）。
- 与 [Two-Tier Model Selection](../../implemented/architecture/2026-12-31-two-tier-model-selection.md) 一样需要向会话写模型选择的交互仍走 `model-transition` 预算检查与确认压缩，不在设置中心另造绕过预算的切模型路径。

## Alternatives considered

**只修已查实的 bug 并把 `auxiliary`/`modelTiers` 等名字手工追加进现有 `FIELDS` 数组。** 这是调查过程中讨论过的最小方案（选项 C）。它能止住 `summaryModel` 迁移误导和保存 bug，但否决作为唯一方案：① 已经存在 schema、`KNOWN_SHAPE`、`ConfigKey`、`FIELDS`、Desktop DOM、`/status` 六处手抄事实源，且 12 月 31 日同一天两个大功能都没同步进 `FIELDS`，继续手抄必然再次漂移；② 13→30 个平铺字段仍然解决不了「一次只显示 1 个字段」「用户不知道标准用法怎么组合」的问题——`auxiliary` 连接 + 任务引用和 `fast`/`pro` 卡片也不是几个平铺字符串输入框能安全表达的；③ 不解决 `mcp.json`/项目权限文件/Skills/指令文件完全不可见的问题。bug 修复被保留为本提案第一期的一部分，但不替代信息架构重做。

**让 `/config` 直接打开裸 JSON 文本编辑作为默认设置方式。** 这是 [Reload User Configuration Between Turns](../../implemented/feature/2026-11-12-reload-user-config.md) 曾明确拒绝、本次重新评估过的方案。重新评估后仍拒绝把它作为默认：裸 JSON 无法遮罩已保存密钥、不能给枚举下拉和真实默认值提示、没有辅助连接引用的结构化防错（拼错一个键名就因 `strictObject` 整份启动失败，这正是当前用户受伤的场景之一），且 TUI 单行输入组件不适合编辑大段多行 JSON。因此本提案只把 JSON 文本视图放在**明确的次级位置**：Desktop 的 `invalid-json` 恢复编辑器（此时文件本来就已经坏了，表单无法读取）与可选高级「JSON 源码」页，且保存前仍必须完整通过 `parseSettings`/`resolveConfig`、走同一原子写与乐观锁，绝非无校验直写文件。

**把所有配置（MCP 服务器、Skills 路径与启停、项目权限规则、指令文件路径）统一合并进 `config.json`。** 看似能让「一个文件管所有事」，但否决：① 项目 `.cooper/permissions*.json` 只能 ask/deny 是权限安全分层（防仓库自带配置给自己放行 allow），合并或错放会破坏 Rule 10/11 边界；② 项目 `.cooper/mcp.json` 默认不加载是 Rule 17 的信任门槛，塞进用户 `config.json` 的 UI 若顺手开启就绕过了启动信任语义；③ Skills 与 `COOPER.md`/`AGENTS.md` 是文件系统发现约定，强行改由配置数组枚举只会产生双份事实源与同步冲突。改为「存储归属不变、设置中心统一展示状态/警告/来源并提供打开文件与显式重载按钮」，成本更低且不触碰安全规则。

**把常用服务商的 `apiKey` 允许从环境变量读取（如 `OPENAI_API_KEY`、`MOONSHOT_API_KEY`）以降低首次配置摩擦。** 用户不必把 key 粘进表单的诱惑很大，且部分 CLI 用户习惯 export key。否决：这与 [Single Provider Configuration Source](../../implemented/architecture/2026-11-11-single-provider-configuration-source.md) 明确否决的逐字段环境来源拼装直接冲突——环境变量 key 可能属于另一个账号或网关，拼上 `config.json` 的 `baseURL` 会把 A 厂商的密钥发给 B 网关，而 SDK 环境隔离也正是为了防止这种隐式流动。本提案用服务商预设（免查 protocol/baseURL）+ `/models` 列表点选（免盲猜模型 ID）把手动输入压缩到「粘贴一次密钥」这一步，在不引入密钥来源歧义的前提下解决 90% 的首配摩擦。`webSearch` 的 `apiKeyEnv` 是既有例外且只发给固定 Tavily 端点（`web-search.ts` 硬编码 endpoint），UI 明确展示其环境变量读取状态，不扩大到主对话连接。

**在 `config.json` 允许持久 `mode: "auto"` 或允许把任意服务商默认 baseURL 静默当作最终配置（不显示给用户确认）。** 均否决：前者违反 Rule 11「Auto 只能来自显式 `--mode auto` 或界面选择，配置/环境变量都不能选 Auto」，后者违反现有「永不静默发明 baseURL、写盘值必须是用户可见确认过的具体 URL」原则（当前 `defaultEndpoint` 也特意只作 placeholder 并在用户按 Enter 后显式写入）。预设填地址是填入可见草稿输入框，保存前始终可见可改。

## Acceptance criteria

1. **目录与 schema 不再漂移**：自动测试遍历 `settingsSchema` 全部非废弃标量叶路径，断言在 `settings-catalog` 中各有且仅有一个非 `deprecated` 条目；`permissions`、`auxiliary.*`、`modelTiers.*` 等嵌套结构在目录中有对应的 `custom` 结构化描述符；反向断言目录标量路径全部合法；`KNOWN_SHAPE` 由目录派生且不存在第二份手维护键列表；`config.sources` 覆盖目录中的标量配置键。废弃键 `context.summaryModel` 与 `reviewModel` 不出现在 TUI 或 Desktop 的正常可编辑表单字段列表中。
2. **功能可发现、标准用法可创建**：全新最小 4 键配置启动后，用户在 TUI `/config` 和 Desktop 设置中心无需打开外部编辑器即可：看到真实默认值（不是裸 `default`）；定义/修改 `fast` 或 `pro` 档位（含 `reasoningEffort`、`contextWindow`、`imageInput`）；开启 `imageInput`；选择 `webSearch` 三态并看到环境 key 是否存在提示；配置 `auxiliary` 命名连接与 `title`/`summary`/`review` 目标并看到解析后的主机/模型/effort 预览；添加 `permissions` allow/ask/deny 规则并预览试算判定；查看 MCP 连接成败、`skills` 列表与警告、权限三层文件状态、`COOPER.md`/`AGENTS.md` 指令来源，并在所有状态下点击按钮打开 `config.json` 或配置目录。
3. **保存即正确生效且不混淆作用域**：
   - TUI 在 `/config` 保存修改后的 `permissions`（或外部修改后在 `/config` 改任意字段保存）后，下一轮 `runAgent` 立即使用新权限规则（行为与 `/reload` 一致）。
   - 任何路径都不能把 `mode: "auto"` 写入 `config.json`；设置中心持久默认 `mode` 只能选择 `plan`/`ask`/`acceptEdits`。
   - 仅改 `imageInput`、`reasoningEffort`（含新增顶层键）时下一次请求确实使用新的图片能力与思考参数（provider 正确重建）。
   - 未改动的默认值不被写进 JSON（保存后文件仍只含用户显式设置的键）；可选字段清空且父对象为空时删除空父对象；原本存在于文件中的其他合法未编辑块与未知键保留（与 `reload.test.tsx` 契约一致）；格式/类型非法的暂存输入在字段旁显示内联错误且不污染可保存 draft，Ctrl+S 失败时错误显示在设置面板内部而非仅 `<Static>` 历史行。
   - 修改 `mode` 持久默认或 `defaultTier` 时，保存结果明确提示「下次启动/新会话生效」，且当前会话模式与档位不被偷偷改变（保留 `reload.test.tsx` 中 `Mode: ask` 不被外部 `mode: "plan"` 改变的契约）。
4. **警告可见且不泄密密钥**：TUI 与 Desktop 在配置存在未知键、废弃迁移、`webSearch` 环境变量缺 key、`modelTiers` effort 回退时都能看到对应 `settingsWarnings`（Desktop 不再丢弃）。Desktop IPC 返回的 `ConnectionStatus`/`DesktopState`/设置状态与 `/status` 输出均不含主连接或任何辅助连接的明文 `apiKey`；辅助 key 留空保存能正确复用旧 key，改辅助连接 `baseURL`/`protocol` 后留空 key 按 `sameEndpoint` 规则要求重输，不会把旧 key 发到新主机。
5. **预设与模型列表可用**：TUI onboarding 与 Desktop 首次连接均可选择服务商预设自动填 `protocol`/建议 `baseURL` 与模型示例，点「拉取模型」后能从本地 HTTP mock 返回的真实 `/models` 列表选择模型 ID（列表接口 404 时允许手输继续，不卡死）；用户手输非默认 `baseURL` 后不会被预设强制改回。
6. **首次引导与异常恢复闭环**：
   - TUI 引导在 `language: "zh"` 或中文系统 locale 下显示中文文案；Esc 返回上一步而非退出进程；原文件有 `baseURL`/`apiKey` 但缺 `protocol` 时，若用户选择的协议未改变 `baseURL` 所属 key scope（或与原 `protocol` 一致场景），不误清 `apiKey`；进入引导前打印已有 warnings；默认「跳过高级步骤」完成时文件只含用户确认的连接字段（稀疏写盘），选择高级项时只多写显式选择的键。
   - TUI 交互启动遇 JSON 语法错误不再无提示直接退出，显示 `r`（重新检查磁盘文件）/`o`（打开外部编辑器）/`q` 菜单并能在外部修好后按 `r` 正常进入；headless 缺配置或配置损坏仍直接报错退出码 1 且不写文件。
   - Desktop 对「JSON 合法但字段非法/`strictObject` 多余键」显示表单及内联字段错误并可直接修好保存；对「JSON 语法损坏」显示预填原文的内嵌 JSON 编辑器，输入非法草稿点保存时原文件字节不变，输入修复后的合法 JSON 保存后原子替换成功（若编辑期间文件被外部改动则触发乐观锁拒绝并提示重读）。
   - Desktop 首次保存连接成功（尚未选工作区）后自动弹出目录选择框；取消时欢迎页工作区胶囊显示本地化「选择工作区」文字而非空白，侧边栏标题随当前语言本地化。
7. **扩展诊断与显式重载可用**：Desktop 能在一个界面看到 `mcp.json` 服务器的 `ok`/`failed` 与错误、工作区 `.cooper/mcp.json` 因项目级未信任而未加载的提示（**Desktop 仍不自动连接项目 MCP 服务器，测试验证 Rule 17 边界不破**）。点击「重新加载扩展」后：MCP 子进程旧连接被关闭并按最新 `mcp.json` 重连、工具列表与 `/mcp` 快照更新、Skills 新目录被扫出、修改后的 `COOPER.md`/`AGENTS.md` 进入后续请求系统提示，而 TUI `<Static>` 已提交历史行字节不变。
8. **设置与状态对齐**：Desktop `/reload` 与 TUI `/reload` 均重读用户配置与权限规则、不改变当前会话 mode/档位、不重连 MCP；两端 `/status` 均展示配置文件路径、窗口（含 assumed）、压缩开关、shell、webSearch 模式、imageInput 与三项 auxiliary 生效目标，且不泄露任何密钥。`USAGE.md` 不再遗漏 `--allow`/`--allow-exec`、`git-bash`、`COOPER.md`、`.cooper/permissions*.json` 包装格式，也不再声称 `/config` 编辑废弃的 `context.summaryModel`。
9. **门禁检查**：`npm run typecheck`、`npm test`（含 `npm run check:notes`）全部通过；新增测试覆盖上述 1–8 的可观察行为（Desktop 表单状态逻辑抽纯 TS reducer 测试，沿用仓库现有 Node + markup 测试风格，不为本提案强制引入 jsdom 依赖），并同步删除/改写原本钉死「恰好 4 键 `toEqual`」与「固定字段方向键顺序」的旧断言为新契约断言。相关落地 PR 把对应 Note 部分或全部从 `proposed/` 迁移到 `implemented/` 并改写对应段落（未完成的分期保留在 `proposed/` 跟踪）。

## Risks

- **元数据目录本身成为新的维护负担或过度抽象**：如果目录试图用声明式 DSL 描述所有条件逻辑（如 `sameEndpoint` 密钥复用、档位跨字段校验、`auxiliary` 引用完整性），DSL 会比代码更难懂。缓解：目录只描述**静态展示与基础输入约束**（标签、说明 key、枚举、默认值展示、分组、作用域、生效方式、是否废弃）；跨字段与条件校验继续放在 zod、`resolveConfig`、`validateAuxiliaryReferences` 与现有 `connection.ts` 规则中，结构化复杂块用 `kind: "custom"` 挂专用小组件，不强塞进通用标量渲染器。
- **设置中心信息量增加导致新手 overwhelm**：16 个顶层键展开加档位与辅助连接后可能有数十个控件，反而违背「让用户轻松配好环境」的初衷。缓解：严格执行三级 `level`（`basic` 首屏、`recommended` 推荐卡、`advanced` 默认折叠）与「当前会话」和「持久配置」分离；引导默认路径始终是一条可一键跳过的短线（连接 → 保存进入）；稀疏写盘保证界面显示的高级默认值不会变成 JSON 里删不掉的显式覆盖。
- **开放压缩阈值（`pruneAt`/`summarizeAt`/`hardLimit` 等）可能被用户调成不安全组合**：虽然加了大小关系与 `(0,1)` 校验，用户仍可能设成 `hardLimit: 0.99` 压缩几乎不触发、或 `targetAfterSummary` 紧贴阈值频繁摘要。缓解：这些键放在默认折叠的「高级阈值」区并显著标注「一般无需修改；本地超 hardLimit 只触发有界本地压缩，最终窗口仍由端点裁决」，提供一键恢复默认；默认路径不展示也不写入。
- **「保留未知键」与「清理废弃键」之间的张力**：为兼容比当前版本更新的配置文件与现有 `reload.test.tsx` 契约，表单保留 `document.raw` 中未编辑的未知键，这会让旧文件里的 `env` 等历史遗留键一直留在磁盘上（虽然加载忽略）。缓解：界面警告区把已知废弃/未知键明确列出，并提供显式「清理已废弃配置键」按钮（预览将删除的键名后执行），把「删数据」的决定权留给用户，既防静默丢配置又提供清理出口。
- **重新加载扩展（MCP/Skills/指令）改变后续轮次工具与系统提示**：重连 MCP 或重扫 Skills 后，下一轮发给模型的 `tools` 与系统提示中的技能目录会变化，使后续请求的前缀缓存从工具定义/系统提示处断开（成本增加一次缓存 miss），且正在后台运行的旧对话 `shell` 任务不受影响但若旧 MCP 工具调用仍在途则可能竞争（因此按钮强制 `requireIdle` 且不可用时不执行）。这是用户显式点击按钮换取代「必须退出整个进程重启」的收益，成本在按钮确认提示中写明；工具定义与提示词的更新只发生在用户显式触发时，不做文件 watcher 自动重载（延续 `reload-user-config` 防「外部一改文件就悄悄改下一轮去向」的原则）。
- **服务商预设与模型列表随时间过期**：第三方网关的 `/models` 列表可能不包含推荐模型、返回分页或格式略有差异（OpenAI 兼容非标准网关）；预设里的模型示例也可能随模型迭代过时。缓解：预设的 `baseURL` 永远可改、模型输入框永远允许自由输入，`/models` 只作快捷建议；解析模型列表对非数组/缺 `id` 项容错跳过而非整单报错；预设表集中放在 host 一处纯数据常量便于小步更新，不把预设绑定死为唯一可选值。
- **Desktop 新增 IPC 面扩大攻击面或泄露面**：打开任意文件路径若由 renderer 传路径给 `shell.openPath` 会变成危险的任意协议/路径打开接口（例如 `ms-settings:` 或 UNC 路径）。**明确约束**：打开配置/MCP/权限文件的 IPC **不接受 renderer 传入任意路径字符串**，只接受封闭的枚举标识（如 `{ kind: "config" | "mcp" | "permissions-project" | "skills-user" }`），由主进程根据 `cooperHome()` / 当前已打开工作区根自行解析受控绝对路径后调用 `shell.openPath` / `shell.showItemInFolder`；JSON 编辑保存 IPC 同样只针对固定的用户 `config.json`（或后续显式授权的已知配置文件），沿用现有 `main.ts` 的 sender/frame URL 校验。所有返回给 renderer 的配置快照与警告在序列化前经测试断言不含 `apiKey` 明文。
