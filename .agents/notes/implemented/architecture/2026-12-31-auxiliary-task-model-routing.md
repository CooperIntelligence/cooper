# Agent Note: Cross-provider auxiliary task model routing

Status: implemented

## Problem

Cooper 原先的非主对话模型调用各自为政，且与主对话档位互相干扰：

- Auto reviewer 由顶层 `reviewModel?: string` 在 `apps/cli/src/app.tsx`、`apps/cli/src/headless.ts`、`apps/desktop/src/runtime.ts` 三处各自拼 `config.reviewModel ?? config.model`。由于 `selectModelTier()` 覆写 `config.model`，未显式配置 `reviewModel` 时审批模型随切档隐式变化；且 reviewer 请求没有独立预算，容易继承主档位的高 `reasoningEffort` 和大输出上限，在 30s 审核超时内跑不完而按 `ask` → `deny` 拒绝。
- 压缩摘要由 `context.summaryModel` 在 `packages/core/src/context/budget.ts` 里单独处理，未配置时继承档位高推理参数，显式配置时退回构造器默认输出上限（Anthropic 64K 或无上限）且分块大小只按主模型窗口估算，换成小窗口摘要模型会溢出。
- 辅助调用只能发在主对话连接上，团队无法把标题、摘要等轻量任务放到跨厂商的低价模型（例如 MiMo Flash）上执行。

DeepSeek Harness 在 `deepseek-ai/deepseek-harness` commit `c66d0951286d8351e85186dc50d660ae2703ba4c` 提供了可参照的一手设计（`.agents/notes/implemented/architecture/2026-12-20-auxiliary-models.md` 与 `packages/llm/auxiliary-model`）：内置任务中标题默认走共享辅助模型且用最低思考强度；`auto-review` 默认跟随 `primary`（主模型），因为审批能授权高权限操作，不能因为换便宜辅助模型顺带换掉审批者；适配器或推理错误不跨账号/provider 重试。

## Decision

### 配置模型（仅用户级 `config.json`）

`~/.cooper/config.json` 支持 `auxiliary` 块，采用“命名完整连接 + 任务引用”的形状：

```jsonc
{
  "auxiliary": {
    "connections": {
      "mimo": {
        "protocol": "openai-chat",
        "baseURL": "https://api.example.com/v1",
        "apiKey": "..."
      }
    },
    "model": { "connection": "mimo", "model": "mimo-flash-model" },
    "tasks": {
      "title":   { "model": "auxiliary" },
      "summary": { "model": "primary" },
      "review":  { "model": "primary" }
    }
  }
}
```

- 命名连接 `auxiliary.connections.<name>` 是完整连接元组：`protocol`（`openai-chat` / `anthropic-messages` / `openai-responses`）、`baseURL`（绝对 http/https URL）、`apiKey` 三个必填字段，`z.strictObject` 拒绝未知字段。连接名匹配 `/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/`，且 `"primary"` 与 `"auxiliary"` 为保留字不能用作连接名。
- `auxiliary.model`（可选）：`"primary"` 或 `{ "model": "<id>", "connection"?: "<name>" }`（不能是 `"auxiliary"` 自引用，schema 直接拒绝）。`connection` 省略表示使用主连接（仅换模型 ID）；指定 `connection` 时引用 `auxiliary.connections` 中的名字。
- `auxiliary.tasks.{title, summary, review}` 每项为 `z.strictObject`：`{ "model"?: "primary" | "auxiliary" | { "model": "...", "connection"?: "..." }, "reasoningEffort"?: ReasoningEffort }`。不使用 `"provider/model"` 字符串切分（模型 ID 本身可能含 `/`）。
- 引用校验在 `parseSettings`（`validateAuxiliaryReferences`）和 `resolveConfig`（`validateAuxiliaryConfig`）双层执行：显式引用不存在的 `connection` 名、显式写 `tasks.*.model: "auxiliary"` 但未配置 `auxiliary.model`、非法 `baseURL` 都在配置加载时抛出带字段路径（如 `auxiliary.tasks.review.model.connection`）的错误，**绝不静默回退到主模型烧高价 token**。只有“任务未显式指定 model 且规则要求走 `auxiliary`、而用户没配置 `auxiliary.model`”（即 `title` 默认）才按默认回退规则回退 `"primary"`。
- 密钥与敏感信息边界：
  - `resolveConfig` 把连接 `apiKey` 只存进 `AuxiliaryRuntime` 的私有字段 `#connections`；`Config.auxiliary`（类型 `PublicAuxiliaryConfig`）只保存非敏感元数据（连接名、`protocol`、`baseURL`、任务引用），`ResolvedAuxiliaryTarget` 也不含 `apiKey` 字段，因此 `JSON.stringify(config)`、`JSON.stringify(config.auxiliary)` 与 `/status` 都不会带出辅助密钥。
  - `parseSettings`/`validateAuxiliaryReferences` 的错误与 warning 只包含字段路径、连接名与固定说明文字，不包含字段值或 `apiKey`。`collectUnknownKeys` 扩展为递归 `ShapeNode` 支持 `{ dynamic: ... }` 动态 map，自定义连接名不会误报为 `unknown setting`。
  - 本期不支持 `apiKeyEnv`，密钥只通过 `apiKey` 写入用户级 `config.json`；辅助配置不从工作区 `.cooper` 配置、MCP 或 Skill 读取。`/config` TUI 嵌套表单不编辑 `auxiliary` 块，v1 通过编辑 `config.json` + `/reload`（或重启）生效。

### 旧键迁移与兼容

`parseSettings` 在 zod 解析前归一化旧键并保留旧字段可读（`Config.reviewModel` 与 `config.context.summaryModel` 仍保留兼容值，但生产路径统一走任务槽位解析器）：

- `reviewModel` 未与显式 `auxiliary.tasks.review.model` 同时设置时，迁移为 `auxiliary.tasks.review.model = { model: "<reviewModel>" }`（无 `connection`，即**主连接上的指定模型 ID**，即便配置了共享 `auxiliary.model` 也不会跑去辅助连接），并写迁移 warning（`reviewModel is deprecated; migrated to auxiliary.tasks.review.model ...`）。
- `context.summaryModel` 同理迁移为 `auxiliary.tasks.summary.model = { model: "<summaryModel>" }` 并写迁移 warning。
- 新旧同时设置时新键优先，旧键忽略并写 warning（`... is ignored because auxiliary.tasks.*.model is set`）。

### 任务默认值与目标解析

`"primary"` 明确定义为**当前会话主请求生效的模型与主连接**（切档后 `selectModelTier` 更新 `config.model`/`context.window`，`primary` 跟随新会话模型）。`resolveAuxiliaryTarget(config, task, primary?)` 在每次操作开始时解析一次，返回具体值（非可选透传）：

| 任务 | 默认 `model` | `auxiliary.model` 未配置时 | 默认 `reasoningEffort` | 默认 `maxOutputTokens` | 失败/超时/空结果本地兜底（不跨模型/provider 重试） |
| --- | --- | --- | --- | --- | --- |
| `title` | `"auxiliary"` | 回退 `"primary"`（会话模型） | `lowestSupportedEffort`：按 `["none","minimal","low","medium"]` 顺序取第一个通过 `validateModelRequest` 的档（自适应 Anthropic 为 `"low"`，规则允许的 OpenAI 端点为 `"none"`）；**全部不支持时返回 `null` 省略参数，不再硬编码回退 `"low"`** | `1_024`（`DEFAULT_TITLE_MAX_OUTPUT_TOKENS`） | 保留 `preview`（见 [Experimental Session Title](../feature/2026-12-31-experimental-session-title.md)） |
| `summary` | `"primary"`（会话模型，保前缀缓存经济性） | 即 `"primary"` | `"low"`（不支持则按 `minimal`/`medium`/最低支持档尝试；全部不支持返回 `null` 省略参数） | `4_096`（`DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS`） | 跳过本次模型摘要，先无模型剪枝并照常发送主请求（摘要熔断不阻塞对话，硬规则 12） |
| `review` | `"primary"`（会话模型；不随 `auxiliary.model` 改变审批者） | 即 `"primary"` | `"low"`（同 `summary` 回退顺序，全部不支持返回 `null` 省略参数） | `4_096`（`DEFAULT_REVIEWER_MAX_OUTPUT_TOKENS`） | fail-closed `deny`，绝不把问题退回人工审批（硬规则 18） |

- 显式配置的 `auxiliary.tasks.<task>.reasoningEffort` 在 `resolveConfig` 加载时即通过 `validateModelRequest` 预检（错误含 `auxiliary.tasks.<task>.reasoningEffort` 字段路径）；若目标为 `"primary"` 且运行时切档后的模型不接受该显式 effort，`resolveAuxiliaryTarget` 在**派发前**再次 `validateModelRequest` 并抛错：
  - `createAuxiliaryReviewer` 捕获解析错误后返回直接 `deny` 的 `AskResolver`（不发起模型请求，理由固定英文且不泄露密钥），`runAgent` 对 `ask`/异常同样映射为 `deny` 且不调用人工 `approve`；
  - `resolveSummaryTarget` 捕获后返回 `null`（`PrepareContextOptions.summarizer = null` 跳过模型摘要，走本地无模型剪枝与仅超硬限时的本地兜底，不盲目换参数重试）；
  - 标题调度器捕获后不调用模型、保留 `preview` 且不自动重试。
- 所有任务默认请求都走 `ChatRequest.purpose`（`"title" | "summary" | "review"`）：适配器忽略构造器 `modelOptions` 与 `showReasoning` 的 `summary: "auto"`，Anthropic 不附带 `display: "summarized"`（且 `none`/`minimal` 映射到 `"low"`），只看请求显式 `reasoningEffort` / `maxOutputTokens`。请求 `tools: []`、无 `continuation`、纯文本输入、绝不写入主会话 `messages`。
- **省略 effort 语义（PR #82 评审后修正）**：`ResolvedAuxiliaryTarget.reasoningEffort` 与 core `SummaryTarget.reasoningEffort` / `SummarizeOptions.reasoningEffort` / `createAutoReviewer` 的对应参数允许 `null`，表示「显式省略该参数，交由端点默认」；`undefined` 在 core 直接调用方中仍表示内置默认 `"low"`。host 在构造 `ChatRequest` 时把 `null` 转成**不带 `reasoningEffort` 字段**（适配器收到 `undefined` 即不发 `output_config` / `reasoning_effort`，Responses 也不加 `effort`）。这修掉了「`claude-sonnet-4-5`/`claude-haiku-4-5` 在 `api.anthropic.com` 上所有显式 effort 都过不了 `validateModelRequest`、默认却硬发 `output_config.effort: "low"` 且用户无法自救」的问题（主对话对这类模型同样省略 `output_config`）。`/status` 与 `describeAuxiliaryTarget` 对 `null` 显示 `effort=provider-default`；目标来自用户配置的共享 `auxiliary.model` 时 `source` 标为 `"config"` 而非 `"default"`。
- **摘要目标窗口配置**：`auxiliary.tasks.<task>` 额外接受可选正整数 `contextWindow`（非未知键），覆盖 `resolveContextWindow` 推断值作为该任务目标窗口（供 `summary` 分块上限收窄），未配置时仍按模型窗口表推断；`resolveSummaryTarget` 的 legacy `context.summaryModel` 直接构造兜底分支也改用该摘要模型自己的窗口而非主模型窗口。

### Provider 实例与缓存

- `AuxiliaryRuntime` 持有两个 JS `#` 私有字段：`#connections`（连接名 → 含 `apiKey` 的完整元组）与 `#providers`（连接元组序列化 key → `Provider` 实例）。`resolveConfig` 每次新建一个 `AuxiliaryRuntime`，`selectModelTier` 通过 `{ ...config }` 引用传递同一个实例，因此切档不会重建辅助 `Provider`。
- 命名连接（`connection` 指向 `auxiliary.connections.<name>`）通过 `AuxiliaryRuntime.providerFor()` 调用 `createAuxiliaryConnectionProvider()` 创建 `Provider`：复用 `provider.ts` 中主 `createProvider` 相同的 OpenAI/Anthropic SDK 环境变量隔离，不带 `modelOptions`、`requestReasoningSummary` 或 `imageInput`。相同连接元组（即使模型 ID 不同或任务不同）共享同一个 `Provider` 实例。
- 解析到**主连接**的任务（`connectionLabel === "primary"`）在调用方传入会话当前 `primary.provider` 时复用该会话 `Provider` 实例（主连接身份一致；`purpose` 保证线上参数仍是任务自己的，同时让宿主注入的 provider/测试替身一致生效）；未传 `primary.provider` 时回退到 `AuxiliaryRuntime` 按主连接元组缓存的实例。

### 三个内置任务的调用方收口与账本归属

- **review**：`apps/cli/src/app.tsx`、`apps/cli/src/headless.ts` 与 `apps/desktop/src/runtime.ts` 三处统一改为 `createAuxiliaryReviewer(config, boundary, { model, contextWindow, provider })`，不再手写 `reviewModel ?? model`。每次 `runAgent` 开始时解析一次目标。账本继续沿用 `metrics.ts` 的 `reviewer.completed` / `reviewDetails`（`model` 字段记录实际目标模型 ID，`usage`/`cost` 分账在 `reviewDetails` 和 `run.finished.reviewer.tokens`）。
- **summary**：三处 `runAgent` 调用传入 `summarizer: resolveSummaryTarget(...)`；TUI `compactNow`（`prepareContext`）和 `compactForModel`（切档/恢复压缩）同样传入解析后的 `summarizer`。`summarizeMessages` 始终使用传入的具体 `reasoningEffort` 与 `maxOutputTokens`。当目标摘要模型 `contextWindow` 小于主窗口时，`chunkTokens` 上限按目标窗口输入预算（`targetBudget * 0.8`）收窄（不再用主模型 60K 分块撑爆小窗口模型）；目标窗口不小于主窗口时保持原 `min(60_000, max(8_000, usable × 0.5))` 不变。`ContextAction`、`context-compacted` 事件、`ContextCompactedRecord` 和 `RunMetricsCompaction`（`compactionDetails`）新增可选 `model` 字段记录实际摘要模型 ID，摘要 `usage`/`cost` 继续放在 `context.compacted`/`compactionDetails` 中，不混进 `requestDetails` 主循环明细。
- **title**：`title` 槽位在后台会话级调度器使用，在 run 之外异步运行，usage/cost 记录在 `<id>.title.json` sidecar 的 `usage`/`cost` 字段中（见标题 Note）。
- **`/status`**：`formatStatus` 新增只读行 `auxiliary.title`、`auxiliary.summary`、`auxiliary.review`，格式为 `connection · host · model · effort=<effort> · maxOut=<tokens>`（`host` 为 `new URL(baseURL).host`，绝不显示路径中的密钥或 `apiKey`），并附一行说明 `Auxiliary review target approves or denies command, web, and MCP actions in auto mode.`。

### 与相关决策的关系

延续 [Single Provider Configuration Source](2026-11-11-single-provider-configuration-source.md)：命名辅助连接全部来自同一个用户级 `config.json` 中的完整元组，不会把不同来源的 `baseURL` 与 `apiKey` 逐字段拼成未配置过的连接。主对话档位体系见 [Two-Tier Model Selection](2026-12-31-two-tier-model-selection.md)，旧三档事实更新见 [Experimental Model Tiers](../feature/2026-11-14-experimental-model-tiers.md)。`summary` 失败与 `summarizer: null` 的本地兜底细节部分取代自 [上下文压缩死锁与 wire 预算对齐修复](../bug-fix/2026-12-31-compaction-livelock-and-wire-budget-alignment.md)：低于硬限时不再因摘要失败强制丢组截断。`auxiliary` 不依赖 [Provider Routes 提案](../../proposed/architecture/2026-11-13-provider-routes-key-the-llm-adapter.md)（仍为提案），后续若有厂商 route 适配器可在连接对象内扩展字段而不改任务引用格式。

## Alternatives considered

**首版只支持主连接上的辅助模型 ID，不支持跨厂商 `baseURL`/`apiKey`。** 被用户明确否决：主要动机就是接入跨厂商低价模型（如 MiMo Flash）；纯文本、无 `continuation` 的辅助请求使跨厂商先行是安全的。

**让 reviewer 默认跟随共享 `auxiliary` 模型。** 被否决：审批能放行高权限命令/网络/MCP，换便宜模型不应顺带换审批者；`review` 默认 `primary`，需要改的人显式改 `auxiliary.tasks.review.model`。

**`summary` 默认走共享 `auxiliary` 模型。** 被否决：触发压缩时上下文通常很长，换连接/换模型导致前缀缓存失效，输入成本反而更高；默认 `primary`，允许显式改配并收窄分块。

**辅助任务失败后自动切换候选模型或改派主模型重试。** 被否决：跨厂商故障转移会改变用户数据接收方与付费方；review 换模型重审会改变安全判定一致性。采用各任务固定的本地兜底（title 用 `preview`、summary 本地剪枝且不阻塞请求、review `deny`）。

**`summary` 目标窗口在任意情况下都用 `usable*0.5` 替代原有 `8K` 下限。** 实现时发现这会让主窗口本身较小（例如 11.5K 窗口）的压缩把原本一个分块能装下的前缀拆成多段，平白多付多次摘要调用；最终只在目标摘要模型窗口小于主窗口时才按目标窗口收窄分块。

**把 `apiKey` 同时保留在 `Config.auxiliary` 与 `AuxiliaryRuntime` 中。** 虽然 `AuxiliaryRuntime` 用了私有字段，但 `Config.auxiliary` 若保留 `apiKey`，`JSON.stringify(config)` 仍会带出辅助密钥；改为 `Config.auxiliary` 只存非敏感元数据、密钥只存 `AuxiliaryRuntime` 私有 map，兼容字段仅在调用方手工构造旧形状 `Config` 时作回退读取。

## Consequences

- 用户可通过一个共享 `auxiliary.model`（或逐任务具名目标）让标题（以及可选的 summary/review）在跨厂商低价模型上运行；不配 `auxiliary` 时默认行为也已有收益：review 固定 `low` effort + 4096 输出，不再受切到 `pro` 档高 effort 影响。
- 跨厂商 `title`（默认）会把首条用户消息前 4,000 字符发往配置的非主主机并产生费用；用户若把 `summary` 或 `review` 改到非主连接，也会把相应摘要片段或审批证据发往该主机。这是用户在 `config.json` 中的显式 opt-in，可通过 `/status` 核对各任务实际目标主机与模型。
- 自定义低价 OpenAI 兼容端点对 `reasoning_effort`（尤其是 `"none"`）或 `max_completion_tokens` 的支持取决于端点自身；配置预检与已知规则（`validateModelRequest`）不能保证所有第三方网关接受每一个枚举值。若目标端点拒绝默认 effort，任务走各自的本地兜底（如标题回退 `preview`），用户可在 `auxiliary.tasks.<task>.reasoningEffort` 显式改为端点支持的档位。
- `/config` TUI 表单与 Desktop 模型设置弹窗暂不编辑 `auxiliary` 命名连接与任务绑定；当前 TUI `/config` 的固定字段表仍保留已废弃的 `context.summaryModel`（编辑/重载会产生迁移 warning），`reviewModel` 不在 TUI `/config` 或 Desktop 弹窗的字段表中。结构化辅助连接与任务设置入口的提案见 [配置体验与统一设置目录](../../proposed/feature/2026-12-31-config-experience-and-settings-catalog.md)（`proposed`，尚未落地）。

## Verification

- [Auxiliary routing tests](../../../../apps/cli/test/auxiliary-routing.test.ts) 覆盖：自定义连接名不误报 unknown setting、strict 字段拒绝且不泄露 `apiKey`、未知 `connection` 引用与自引用/保留连接名/非 HTTP URL 报字段路径错误、显式不支持 effort 加载期预检报错、`reviewModel`/`context.summaryModel` 迁移到新键及新键优先 warning、`title`/`summary`/`review` 默认表与切档独立性（`pro` `xhigh` 下 review 仍 `low`/4096 并跟随会话模型）、跨档位 `Provider` 实例缓存且 `JSON.stringify(config)` 不含辅助密钥、真实本地 HTTP wire 测试确认命名连接收到自己的 `Bearer` key 与低 effort/4096 预算而不带主 key、review 派发前解析失败直接 `deny` 且 `runAgent` 在 reviewer 502 失败时不调用人工 `approve`、小窗口摘要目标分块收窄且 `model`/`usage` 分账、`summarizer: null` 跳过模型摘要走本地压缩、`generateSessionTitle` 超时/报错/空结果只调用一次不换模型、迟到结果不覆盖用户改名、`.jsonl` 删除后不写孤儿 sidecar、`/status` 显示目标且无密钥。
- [Core auxiliary wire tests](../../../../packages/core/test/auxiliary-params.test.ts) 覆盖三协议 `purpose` 请求忽略 `modelOptions`、Responses 不带 `summary: "auto"`、Anthropic 不强制 `display: "summarized"` 且 `none`/`minimal` 映射为 `low`。
- [TUI session title UI tests](../../../../apps/cli/test/session-title-ui.test.tsx) 与 [Desktop session title tests](../../../../apps/desktop/test/session-title.test.ts) 另覆盖 reviewer 与标题共用底层参数隔离端到端不被主档位影响。
