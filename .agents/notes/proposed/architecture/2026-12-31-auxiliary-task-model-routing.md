# Agent Note: Cross-provider auxiliary task model routing

Status: proposed

## Problem

Cooper 目前非主对话的模型调用各自为政，且与主对话模型档位互相干扰：

- Auto reviewer 由顶层 `reviewModel?: string` 配置，在
  `apps/cli/src/app.tsx`、`apps/cli/src/headless.ts`、`apps/desktop/src/runtime.ts` 三处
  分别写 `config.reviewModel ?? config.model`；它只能是同一连接上的模型 ID 字符串。由于
  `selectModelTier()` 会覆写 `config.model`，未显式配置 `reviewModel` 时审批模型随切档
  隐式变化，并非显式声明的策略。
- 上下文压缩摘要由 `context.summaryModel?: string` 在
  [budget.ts](../../../../packages/core/src/context/budget.ts) 中单独处理：
  `summaryModel ?? options.model` 配合 `useBaseModelOptions: summaryModel !== undefined`。
- 底层请求契约无法表达逐请求的推理强度与输出预算。
  [provider/types.ts](../../../../packages/core/src/provider/types.ts) 的 `ChatRequest`
  只有 `purpose?: "summary"`，`modelOptionsForRequest` 用
  `request.purpose !== "summary" && options?.model === request.model` 决定是否套用适配器
  构造时的 `modelOptions`。由此产生三个已核实的后果：
  1. [reviewer.ts](../../../../packages/core/src/reviewer.ts) 发请求未传 `purpose`，只要
     `reviewModel` 未设或恰好等于当前档位模型 ID（包括两档同模型不同 effort 的情况），
     reviewer 就继承该档位的 `reasoningEffort` 与 `maxOutputTokens`——高 effort 思考去跑
     30s 超时、限 1024 字符纯 JSON 的审批，容易超时/截断后按 `ask` → `deny` 处理。
  2. `purpose: "summary"` 生效时（显式配置了 `summaryModel`），适配器退回构造器默认输出
     上限（Anthropic 常为 `maxTokens` 64K，OpenAI Chat 干脆省略上限字段），且
     [anthropic.ts](../../../../packages/core/src/provider/anthropic.ts) 对支持的模型
     不看 `purpose` 仍强制开启 `thinking: { type: "adaptive" }`。而 `summaryModel` 未设时，
     摘要反而继承当前档位的高 effort 与大输出上限。两个方向都不符合“低预算摘要”的直觉。
  3. `openai-responses.ts` 在 `requestReasoningSummary`（`showReasoning`）开启时会把
     reasoning summary 参数加到非 `modelOptions` 匹配的请求上。
- 团队希望辅助任务能使用**跨厂商的独立低价模型**（例如标题用 MiMo 的低价 Flash 模型，
  不去烧高价主模型的输出 token），而不是局限在主对话的同一条连接里。

DeepSeek Harness 在 `deepseek-ai/deepseek-harness` commit
`c66d0951286d8351e85186dc50d660ae2703ba4c` 落地了可参照的一手设计：
[2026-12-20 auxiliary-models Note](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/.agents/notes/implemented/architecture/2026-12-20-auxiliary-models.md)、
[`packages/llm/auxiliary-model`](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/packages/llm/auxiliary-model/src/index.ts)
与 [`docs/subsystems/session-title.md`](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/docs/subsystems/session-title.md)。
其核心决策是：每个调用方声明稳定任务名与默认模型来源；内置任务中标题/翻译默认走共享辅助
模型且用最低思考强度，而 **auto-review 默认跟随 `primary`（主模型），因为审批能授权高权限
操作，不能让更换便宜模型顺带改变审批者**；适配器或推理错误直接终止操作而不切换账号/provider
重试（切换会改变输入接收方与付费方）；显式指定的 effort 不受支持时在派发前失败。

## Proposal

### 配置模型（仅用户级 `config.json`）

在 `~/.cooper/config.json` 引入 `auxiliary` 配置块，采用“命名完整连接 + 任务引用”的形状：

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

- **命名连接** `auxiliary.connections.<name>` 是完整不可拆的连接元组，首版只收三个必填字段：
  `protocol`（`openai-chat` / `anthropic-messages` / `openai-responses`）、`baseURL`、`apiKey`。
  连接对象用 strict 校验拒绝未知字段，不支持连接内额外的隐式字段覆盖。
- **共享辅助默认** `auxiliary.model`：可选，取值为 `{ "model": "<id>", "connection"?: "<name>" }`
  或 `"primary"`；`connection` 省略表示使用主连接（仅换模型 ID），指定 `connection` 时引用
  `auxiliary.connections` 中的名字。`auxiliary.model` 省略即表示未配置共享辅助模型。
- **任务绑定** `auxiliary.tasks.{title, summary, review}`：每项可写
  `{ "model": "primary" | "auxiliary" | { "model": "...", "connection"?: "..." }, "reasoningEffort"?: ... }`。
  不使用 `"provider/model"` 形式的字符串切分（模型 ID 本身可能含 `/`）。
- 显式引用不存在的 `connection` 名属于配置错误，在配置解析时直接报出字段路径（不静默回退
  到主模型烧高价 token）。只有“用户根本没配置 `auxiliary.model`”才按任务默认值规则回退。
- 显式配置的 `reasoningEffort` 在配置加载时通过 `validateModelRequest` 预检；`title`、
  `summary` 等默认推断出的 effort 若目标不支持，回退该模型支持的最低合法档并 warning 一次。
- 本期**不做 `apiKeyEnv`**（环境变量引用方式留待后续单独讨论）；密钥只通过 `apiKey` 写入
  `~/.cooper/config.json`（沿用 `writeSettingsDocument` 的 `0600` 原子写入）。
- 旧键 `reviewModel` 与 `context.summaryModel` 在 `parseSettings` 中保留兼容读取并产生
  迁移 warning（内部归一化为对应 `auxiliary.tasks` 覆盖；新键显式设置时优先于旧键并提示），
  同时同步 `KNOWN_SHAPE`、`/status`、USAGE 与 `docs/`。`/config` 嵌套表单 UI 本期不做：
  v1 辅助连接与任务覆盖都通过编辑 `config.json` + 配置重载生效，`/status` 只读显示每个辅助
  任务实际解析出的连接名/baseURL 主机名与模型 ID（绝不打印 `apiKey`）。
- 扩展 `settings.ts` 的 `collectUnknownKeys`/`KNOWN_SHAPE` 以支持 `connections` 下用户
  自定义名字的动态 map，避免把每个连接名误报为 `unknown setting`，且所有 warning 不引用
  字段值。辅助连接与任务配置**绝不从工作区 `.cooper` 配置、MCP 或 Skill 输入读取**。

这与 [Single Provider Configuration Source](../../implemented/architecture/2026-11-11-single-provider-configuration-source.md)
的关系：该决策防止的是“逐字段从不同来源拼装出未整体配置过的连接”和“环境变量隐式覆盖”。
命名辅助连接全部来自同一个用户级 `config.json` 中的完整元组，任务只引用连接名与模型 ID，
不会跨连接拼凑 `baseURL` 与 `apiKey`，延续而非违背其安全理由。实现落地时同步更新该
implemented Note，写明用户级文件中存在主连接与若干显式命名辅助连接的事实。

### 任务默认值与回退策略

其中 `"primary"` 明确定义为**当前会话主请求生效的模型与主连接**（主对话切档后，`primary`
跟随新的会话模型，与 DSH 对 `primary` 的定义一致）：

| 任务 | 默认 `model` | 未配置 `auxiliary.model` 时的回退 | 默认 effort / 输出预算原则 | 运行时失败 / 超时 / 空结果降级 |
| --- | --- | --- | --- | --- |
| `title` | `"auxiliary"` | 回退 `"primary"`（会话模型）生成标题 | 目标模型支持的最低合法思考档；任务内置输出预算（给思考留少量余量） | 落回首条用户消息截断的 `preview` 兜底标题，不换模型/provider 重试 |
| `summary` | `"primary"`（会话模型） | 即 `"primary"` | 任务显式低/中档 effort（不盲目继承主档位的 `xhigh`），显式输出上限 | 保持现有本地截断兜底，绝不阻塞请求（硬规则 12） |
| `review` | `"primary"`（会话模型） | 即 `"primary"` | 任务自带独立 effort（不继承主档位 effort）与充足 verdict 输出上限 | 保持 fail-closed：`ask`/超时/解析失败一律 `deny`（硬规则 18） |

- `summary` 默认 `"primary"` 的理由是前缀缓存经济性：能触发上下文压缩说明历史前缀很长，
  换到另一个模型/provider 会失去已有前缀缓存命中，未命中输入成本甚至可能高于节省。用户
  若想把摘要移到辅助模型，可在 `auxiliary.tasks.summary.model` 显式改为 `"auxiliary"` 或
  具名目标；当摘要目标模型窗口小于主模型时，摘要分块 `chunkTokens` 上限必须按目标模型窗口
  计算，不能继续按主模型的 `usable` 计算（`summarize.ts` 已支持按 group 边界切分块）。
- `review` 用户愿意切到辅助模型时，改 `config.json` 里 `auxiliary.tasks.review.model` 即可，
  与 DSH 的做法一致；配置说明与 `/status` 提示审批模型负责放行命令/网络/MCP 的权限含义。
- 所有任务在**每次操作开始时解析一次目标**，操作中途不随配置重载漂移。

### 逐请求参数与 `Provider` 实例契约

- `ChatRequest` 增加可选 `reasoningEffort?: ReasoningEffort`、`maxOutputTokens?: number`，
  `purpose` 扩展为 `"summary" | "review" | "title"`（缺省即主对话请求）。
  - `purpose` 有值时：适配器**不使用**构造器 `modelOptions`，也不附带 `showReasoning` 的
    reasoning summary 参数，只看请求显式携带的 `reasoningEffort` / `maxOutputTokens`（由
    host resolver 保证补齐具体值）。
  - `purpose` 缺省时：主循环保持现有行为完全不变（含 `modelOptions` 套用规则），不改写
    系统提示、工具定义或历史顺序，主对话前缀缓存零影响（硬规则 18 同理）。
  - `anthropic-messages` 适配器在 `purpose` 有值时不再无条件附加
    `thinking: { type: "adaptive" }`，按任务显式思考/effort 策略生成该协议合法参数
    （Anthropic 下 `none`/`minimal` 仍按 `validateModelRequest` 视为不支持）。
- 辅助 `Provider` 实例复用 `createProvider` 的连接构造逻辑创建（保留 `OPENAI_*`/`ANTHROPIC_*`
  环境变量隔离），按连接身份（主连接或 `auxiliary.connections.<name>` 的内容哈希/名称）在
  host 层缓存复用，不写入 `modelOptions`。
- 所有辅助请求 `tools: []`，不带 `continuation`，不写入主对话 `messages` 历史，不触发
  continuation 跨模型/跨端点重放问题（硬规则 15）。reviewer 证据继续保持纯文本（含
  `summarize()` 的稳定文本摘要），标题与摘要输入也只做纯文本投影。

### 失败、隐私与成本纪律

- **不跨 provider / 跨模型故障转移**：`automatic` 式的多候选目录探测本期不做（首版用户直接
  配置具体辅助模型）；适配器错误或推理失败直接终止本次任务调用，由表中的任务本地兜底接管，
  绝不自动换账号、换连接或改派主模型重审一次（review 尤其如此，避免审批判定随重试漂移）。
- 跨厂商连接意味着用户消息片段（标题）、会话历史摘要片段（摘要）或审批证据（review）会
  发往非主连接的服务并产生费用。配置这些目标本身是用户在 `config.json` 的显式 opt-in；
  `/status` 展示解析后的目标主机与模型便于核对。reviewer 的英文 `reason` 继续拼入模型可见
  拒绝消息（`agent.ts`），账本沿用 `metrics.ts` 已有的 `reviewer.completed` 分账，标题与
  摘要调用的 usage/cost 在会话/run 账本中有明确归属字段（不混成主模型普通对话轮）。

### 与 `provider-routes` 提案的关系

本方案不依赖 [Provider Routes 提案](2026-11-13-provider-routes-key-the-llm-adapter.md)
落地：辅助连接首版仍按显式 `protocol` 选择现有三个适配器之一。连接通过名称间接引用，未来
厂商 route 适配器落地后可在连接对象内增加 `provider`/`route` 字段而无需修改任务绑定格式。
审核策略、证据组织与逐调用审核的后续改进仍归 [Auto Mode Tool Review](../feature/2026-11-20-auto-mode-tool-review.md)
跟踪，本 Note 只决定辅助任务的模型路由与请求参数契约。主对话档位已按
[Two-Tier Model Selection](../../implemented/architecture/2026-12-31-two-tier-model-selection.md)
收敛为 `fast`/`pro`，与本提案的任务槽位相互独立（两者共用 `selectModelTier` 的会话生效模型作为
`"primary"` 的定义）。

## Current progress

批次 2（2026-12-31）已落地本提案的**逐请求参数地基与现有 reviewer/摘要隔离**部分（本 Note 仍保持 `proposed`，因为命名连接与任务槽位尚未实现）：

- `ChatRequest` 新增可选 `reasoningEffort?: ReasoningEffort`、`maxOutputTokens?: number`，`purpose` 扩展为 `"summary" | "review" | "title"`。`modelOptionsForRequest` 在 `purpose` 有值时返回请求显式携带的参数（未带则为 `undefined`），完全忽略构造器 `modelOptions`；`purpose` 缺省的主循环请求保持原匹配逻辑不变。
- `openai-chat` 按上述 `model` 参数发送 `max_completion_tokens` 与 `reasoning_effort`；`openai-responses` 在辅助请求上只发请求自带的 `max_output_tokens`（不回落构造器 `maxOutputTokens`）且不带 `summary: "auto"`（也不触发 summary 拒绝重试）；`anthropic-messages` 辅助请求不再附带 `display: "summarized"` 的无条件 adaptive thinking，只有显式 `reasoningEffort` 存在时按 effort 发送（`none`/`minimal` 映射为 Anthropic 最低合法档 `"low"`）。
- `createAutoReviewer` 现发送 `purpose: "review"`，默认 `reasoningEffort: "low"`、`maxOutputTokens: 4096`（`DEFAULT_REVIEWER_REASONING_EFFORT` / `DEFAULT_REVIEWER_MAX_OUTPUT_TOKENS`），新增可选第 4 参数 `options` 覆盖。这修复了 reviewer 继承主档位 `xhigh`/`high` effort 和 64K 输出预算导致超时或截断拒绝的问题。
- `summarizeMessages` 始终发送 `purpose: "summary"` 与显式 `reasoningEffort`（默认 `"low"`）和 `maxOutputTokens`（默认 `4096`），不再因 `summaryModel` 未配置而继承主档位高 effort，也不再因 `summaryModel` 配置而退回 64K 与 Anthropic 无约束 adaptive thinking；`useBaseModelOptions` 保留为 deprecated 忽略字段以免外部类型破坏。
- 尚未实现（留待批次 3）：`auxiliary.connections` / `auxiliary.model` / `auxiliary.tasks` 配置块与动态 map 未知键检查、按完整元组缓存跨厂商 `Provider` 实例、host 任务槽位 resolver 与 effort 最低档推断、三处 `reviewModel` 拼装收口与 `context.summaryModel` 迁移、目标窗口驱动的摘要 `chunkTokens` 计算、辅助任务 `/status` 展示与账本归属细分。

## Alternatives considered

**首版辅助模型只支持同连接模型 ID（不配独立 baseURL/apiKey）。** 这是讨论中曾推荐的稳妥
v1，被用户明确否决：引入辅助模型的主要动机就是跨厂商接入低价模型（如 MiMo Flash），只做
同连接会让主模型厂商缺少低价模型时无法受益。纯文本、无 `continuation` 的请求形态使跨厂商
路由可以安全先行。

**让 reviewer 默认跟随共享 `auxiliary` 模型。** 被否决：审批能放行高权限命令/网络/MCP
操作，用户改便宜辅助模型时不应顺带换掉审批者（DSH `auto-review` 默认 `primary` 的理由），
用户也明确选择与 DSH 一致——默认主模型，愿意改的人自己去改配置文件。

**`summary` 默认走共享 `auxiliary` 模型。** 讨论中提出过，被用户否决：能触发上下文压缩
说明上下文已经很长，换到另一个模型缓存不命中，输入成本反而可能更高；故 `summary` 默认
`primary`（会话模型），允许用户显式改配辅助模型。

**辅助请求失败后自动切换到下一个候选模型或回退主模型重试。** DSH 明确禁止因适配器/推理
错误切换 provider；跨厂商切换会改变用户数据接收方与付费方，review 换模型重审也会改变安全
判定的一致性。改为每个任务定义固定的本地兜底（标题用 `preview`、摘要用本地截断、review
fail-closed deny）。

**每个任务内联完整 `protocol`/`baseURL`/`apiKey`（不设命名连接），或用字符串 `"provider/model"`
引用。** 内联会让同一连接的密钥在 `config.json` 里重复出现多份、轮换麻烦；字符串切分与本身
含 `/` 的模型 ID 冲突。命名连接一次配置、多处按名字引用，也杜绝了跨字段拼装端点和密钥。

**首版同时支持 `apiKeyEnv`。** 讨论中作为可选便利项提出（仓库 `webSearch.apiKeyEnv` 有
先例），用户明确决定暂不做 env 部分、后续再讨论；首版只收文件内 `apiKey`。

## Acceptance criteria

- `auxiliary.connections` 中的每个连接作为完整元组独立构建并缓存 `Provider`（构造时不
  带主连接 `modelOptions`，且 SDK 环境变量被隔离）；任务只能引用存在的连接名，引用不存在的
  `connection` 在配置加载时报出明确字段错误，不会静默打到主模型。
- 三个任务默认值符合表格：`title` 默认 `auxiliary`（未配 `auxiliary.model` 回退会话模型）、
  `summary` 默认 `primary`、`review` 默认 `primary`；用户把 `tasks.review.model` 改为
  `"auxiliary"` 后 reviewer 使用共享辅助模型。`reviewModel` 与 `context.summaryModel`
  旧配置仍可用并给出迁移 warning。
- mock 端点 wire 测试证明：review 与 summary 请求携带任务自身的 `reasoningEffort` 和
  `maxOutputTokens`，不受当前主对话档位 effort 影响（包括两档同模型 ID 不同 effort、以及
  `reviewModel` 等于当前档位模型 ID 的场景）；Anthropic 辅助请求不再被无条件附加 adaptive
  thinking，Responses 辅助请求不带 `showReasoning` 触发的 summary 参数。
- 主对话请求（`purpose` 缺省）的 wire 请求体、系统提示、工具列表与改造前一致；辅助请求不
  携带 `continuation`、不写入主会话 `messages`、不修改主会话文件历史。
- 辅助请求超时/报错/返回空文本时不发生第二次跨连接或换模型请求：title 使用 `preview`，
  summary 走本地截断，review 返回拒绝且不向用户发起人工审批。
- `config.json` 中 `auxiliary` 配置错误与 warning 文本不包含 `apiKey`；`/status` 显示各
  辅助任务解析后的目标主机与模型。`npm run typecheck` 与 `npm test` 通过。

## Risks

- 跨厂商辅助调用会把部分用户内容发往第三方 endpoint：虽由用户显式配置启用，仍需在
  USAGE 和 `/status` 中清楚标明哪个任务的数据发往哪个主机；主连接 API key 只会发往其自身
  `baseURL`（完整元组杜绝了跨连接误发 key）。
- 小窗口辅助模型承担长上下文摘要时可能分块过多、延迟和总开销上升；通过按目标窗口收窄
  `chunkTokens` 与文档提示缓解，`summary` 默认保持 `primary` 也降低了默认踩坑概率。
- 适配器对自定义低价端点的字段兼容性（如 `max_completion_tokens` vs `max_tokens`、
  effort 支持范围）仍取决于端点校验；配置加载预检与 mock wire 测试只能覆盖已知规则，文档
  需标注自定义端点兼容性边界。
- 同时引入显式逐请求参数后，若后续有人绕过 resolver 直接给辅助请求传 `purpose` 却不传
  `maxOutputTokens`，适配器仍会退回构造器默认上限；因此 resolver 输出类型把
  `reasoningEffort`/`maxOutputTokens` 设计为已解析的具体值而非可选透传。
