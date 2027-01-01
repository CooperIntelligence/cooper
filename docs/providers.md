# 模型协议与档位

[源码文档](README.md)

这一页面向改动代码的读者：Provider 接口、三个协议适配器、协议续传的身份与前缀校验、模型档位的切换流程。协议选择与档位配置见 [使用参考](../USAGE.md)。

## Provider 接口

[`Provider`](../packages/core/src/provider/types.ts) 只有一个必需成员和一个可选成员：

- `stream(request)`：输入模型 ID、共享消息、工具定义与取消信号，产出 `text` / `reasoning` 增量和一条 `done`（含完整 assistant 消息、用量）。序列化与流解析全部由适配器负责，Agent 循环因此保持厂商无关。
- `estimateInputTokens?()`：按**真实请求格式**估算输入（含符合重放条件、实际会上 wire 的续传数据，以及按文件头宽高计算的图片几何 token）。默认在压缩与 `model-attempt` 预算估算中启用（`useProviderEstimate !== false` 且适配器实现了该方法时使用），不再只在配置了模型档位时启用；档位切换预算检查也一直优先使用它。压缩不再调用或依赖任何 `protectedToolHistoryLength` 式前缀锁。

[`createProvider()`](../packages/host/src/provider.ts) 按显式 `protocol` 构造适配器。

`TokenUsage` 的 input 桶是互斥的：`inputTokens` 只含未命中缓存的输入，`cacheReadTokens` 与 `cacheWriteTokens` 单独报告；`inputTokenCount()` 返回三者之和，供上下文校准使用。`reasoningTokens` 已包含在 `outputTokens` 内，不再二次相加。Chat Completions 从 `prompt_tokens_details` 拆出 cache read/write；Responses 从 `input_tokens_details` 拆分；Messages 直接使用 `cache_read_input_tokens` / `cache_creation_input_tokens`。端点不报告缓存时，缓存字段省略而不是写成 0。

## 三个协议适配器

| `protocol` | 适配器 | 工具对齐与请求要点 |
| --- | --- | --- |
| `openai-chat` | [Chat Completions](../packages/core/src/provider/openai-compatible.ts) | 用 `tool_calls` / `tool_call_id` 对齐结果；配置了模型选项时发送 `reasoning_effort` 与 `max_completion_tokens`；兼容端点可续传 `reasoning_content`、`reasoning` 或 `reasoning_details`（数组块按 `index` 合并以保持顺序） |
| `openai-responses` | [Responses](../packages/core/src/provider/openai-responses.ts) | `store: false` + `include: ["reasoning.encrypted_content"]`，按顺序回放输出 items，工具结果映射为带 `call_id` 的 `function_call_output`；工具 `strict: false`；发送 `max_output_tokens`，模型选项可设 `reasoning.effort` |
| `anthropic-messages` | [Messages](../packages/core/src/provider/anthropic.ts) | 内容块承载调用与结果，`max_tokens` 默认 64,000；主对话（无 `purpose`）在支持的模型上发 adaptive thinking（`display: "summarized"`）与 `output_config.effort`（`none` / `minimal` 不发）；辅助请求（有 `purpose`）只在显式给了 `reasoningEffort` 时发 `output_config.effort`（`none`/`minimal` 映射为 `low`），不发 `display` |

各自的降级与防御行为：

- Chat Completions 对不接受 `stream_options.include_usage` 的端点（400/422 且报错提到该字段）重试一次并记住不再发送；用量只是校准手段，不能让它打断 Agent。工具调用的 `finish_reason` 与实际调用是否出现必须一致。拼完所有分片后，空串或纯空白的 `arguments` 按 `{}` 处理。缺少 `arguments`、`id` 或 `name`，以及 `id` 重复时仍会抛错。
- Responses 用 `baseURL` 作为 API 根路径（SDK 拼接 `/responses`）；主对话开启推理显示时请求 `summary: "auto"`，端点拒绝摘要参数时去掉该参数重试一次；辅助请求（`purpose` 有值）不请求 `summary: "auto"`、`max_output_tokens` 只用请求显式值、不套构造器 `modelOptions`；**必须等到 terminal `response.completed` 才把工具调用交给循环**，进行中的响应不算完成。
- **主对话与辅助请求的参数来源**：`ChatRequest.purpose` 缺省表示主对话请求，适配器按 `modelOptions` 的模型匹配规则套用 `reasoningEffort`/`maxOutputTokens`；`purpose` 为 `"summary"`、`"review"` 或 `"title"` 时忽略构造器 `modelOptions` 与 `showReasoning` 的 `summary` 参数，只看请求自带的 `reasoningEffort` 与 `maxOutputTokens`。内置任务由 host 的 `auxiliary` 任务槽位解析器（`packages/host/src/auxiliary.ts`）统一提供具体参数：review 默认 `low` + `4096`（目标模型取 `auxiliary.tasks.review`，默认 `primary`）、summary 默认 `low` + `4096`（目标取 `auxiliary.tasks.summary`，默认 `primary`）、title 默认目标支持的最低合法 effort + `1024`（目标取 `auxiliary.tasks.title`，默认 `auxiliary`，未配共享辅助模型时回退 `primary`）。各任务显式 `reasoningEffort` 在配置加载与派发前都会经 `validateModelRequest` 复核；适配器线上行为本身不自动换参重试，由任务本地兜底接管（见下文「辅助任务模型路由」）。
- Messages 把连续的工具结果合并成一条含多个 `tool_use` 的消息；`stop_reason` 不是 `tool_use` 却带工具调用、参数 JSON 不完整或 id 重复时抛错。被 `max_tokens` 或窗口截断的响应**不生成续传**——半截的 thinking 不能进下一次请求。
- **非档位 Anthropic 的 `max_tokens` 与预算输出预留对齐（含 25% 窗口预算封顶）**：非实验非档位（`experimental === false`，`tier` 为 `null`）主对话在 `createProvider` 中不带 `modelOptions`，线上 `max_tokens` 取构造器 `maxTokens`（`fallback.maxOutputTokens ?? config.maxOutputTokens`，默认 64,000 或顶层显式 `maxOutputTokens`）。`host/src/config.ts` 的 `selectModelTier` 在预算侧把非档位 `anthropic-messages` 的 `context.maxOutputTokens` 设为 `nonTierBudgetMaxOutput(window) = min(wire max_tokens, floor(window × 0.25))`（`snapshotOnly` 在快照 `maxOutputTokens` 缺省时同此回退），既让预算输出预留贴近实际 `max_tokens`（默认 200,000 窗口预算扣 50,000、`inputLimit` 138,000，1,048,576 窗口扣满 64,000），又避免 core `max(heuristic, maxOutputTokens)` 不吃 25% 封顶导致小窗口（如 32,768）预算塌缩到 `usable=1`/`inputLimit=0`（32,768 默认预留保持 `inputLimit` 22,609）。core `contextInputBudget` 与 experimental 分支 `base.maxOutputTokens` 均不改，wire `max_tokens` 仍是构造器值。`openai-chat` 非档位的 `context.maxOutputTokens` 仍保持 `undefined` 以免开启 `modelOptions` 在 wire 上多发送 `max_completion_tokens`。此修改只动预算预留，三协议请求体 JSON 逐字节不变。
- Chat Completions、Responses 与 Messages 三个适配器都显式设置了 `maxRetries: 0`，关闭 SDK 内建重试；模型请求级重试统一由上层 `runAgent()` 的 `providerRetryDelay` 策略决定（仅对临时性状态码/连接错误且非配额耗尽类错误生效，受剩余累计等待预算约束，且只在尚未输出回答正文等可安全重试条件下发起，最多 3 次尝试）。
- 请求级重试只在尚未输出可见正文（`text`）前发生。CLI（TUI 与 headless）默认开启 `retryAfterReasoning`：仅收到推理（reasoning）增量后的断流或瞬时错误照常按退避重试（推理是临时的，不进入消息历史；重试在生成新的 assistant 消息前触发，不会把两次尝试拼进 `messages`）。Desktop 显式传 `retryAfterReasoning: false`（渲染器不支持推理卡片分段重置），一旦展示过推理即不重放。

## 工具结果图片

工具消息的图片是 `Message.images` 里的附件引用（`ImageBlock`），消息与会话里不含 base64。适配器在构造请求时通过 [`attachments.ts`](../packages/core/src/attachments.ts) 按引用读取并复核 master 字节：

- **Messages**：`tool_result` 的 `content` 变成文本块 + `image` base64 块（`media_type` 取引用记录的媒体类型）。
- **Responses**：`function_call_output.output` 变成 `input_text` + `input_image`（data URL）数组。
- **Chat Completions**：协议只允许 `role: "tool"` 装文本 part（`ChatCompletionToolMessageParam.content` 只接受字符串或 text part）。路由声明 `imageInput: true` 时，适配器在整组连续工具结果之后于请求投影里追加**一条**合成的 `role: "user"` 消息发送图片（按 `assistant.tool_calls` 顺序，文本标明 `tool_call_id`、显示名与尺寸，随后是 `image_url` data URL），只存在于线上请求、不写回消息或会话；仅文本路由仍把确定性占位行（`[image: 名称 类型 宽×高] — not sent: …`）附在工具文本后。见 [已落地的投影决定](../.agents/notes/implemented/feature/2026-12-22-chat-tool-result-images.md)。
- `estimateInputTokens()` 以不含图片数据的请求形状估算（图片 token 由 [估算](context-and-sessions.md)按文件头宽高计入），不会把 base64 长度当 token。

模型路由的图片输入能力来自配置：`imageInput: true` 写在顶层或 `modelTiers.<tier>`，随 `ModelSelection.imageInput` 传到各表面；省略或未知按仅文本处理。仅文本路由上工具返回文字说明而不是图片块，历史里的图片由适配器保持原引用、由宿主在工具结果处给出“未发送”状态。

相关测试：[图片附件与工具图片](../packages/core/test/images.test.ts)。

## 展示与协议续传

`reasoning-delta` 只用于当轮展示，生命周期随终端输出结束；`Message.continuation` 才是下次请求必须重放的原始协议数据。[`continuation.ts`](../packages/core/src/provider/continuation.ts) 定义它的身份与锚点：

- **所有者** = 协议 + 端点（`baseURL` 的 sha256，绝不含密钥）+ 实际模型 ID。三者不全等就不重放，档位名和显示名只供宿主使用。协议枚举里还有 `gemini`，仓库暂无对应适配器，只是为续传预留的命名空间。
- **作用域**：`message` 只依赖所在消息（前缀改动无关）；`prefix` 依赖此前的全部请求内容（Anthropic 的签名 thinking 属于此类）；`response` 依赖整次响应（Responses / Gemini 的 items 属于此类）。
- **锚点**：`messageAnchor` 是 assistant 可见字段（正文 + 工具调用）的规范化 JSON 哈希，`historyAnchor` 是请求前缀的滚动哈希（种子包含系统提示与工具列表）。锚点不匹配就丢弃依赖该前缀的部分，保留可见内容与工具调用。
- 压缩编辑历史后，[`invalidatePrefixContinuations()`](../packages/core/src/provider/continuation.ts) 把非 `message` 作用域的续传标记为 `stale`，载荷本身保留——可见块仍然精确。过期后各适配器只丢弃依赖前缀的部分：Messages 过滤 `thinking` / `redacted_thinking`，Responses 过滤 `reasoning` 项并保留 `function_call`，Chat Completions 整体不再回放推理字段；旧式 `providerData` 形状由 Provider 自有，直接删除。
- 重放前还要校验载荷与可见字段的一致性：Messages 逐个核对 `tool_use` 的顺序、数量与参数 JSON，Responses 用 zod 校验 items 并回算锚点，对不上就丢弃载荷、按可见内容重建，绝不把不匹配的续传发出去。
- 签名 thinking 的前缀有效性**只在 wire 投影层处理**：压缩或其他前缀编辑导致 `stale` 或 `historyAnchor` 失配时，`toAnthropicMessages` 直接剥掉该 assistant 的 `thinking` / `redacted_thinking` 块、保留可见 `text` 与 `tool_use`（与配对的 `tool_result` 一起发送）。压缩层不需要、也不允许通过锁死前缀来保护这些哈希；进行中的多步工具轮在工具边界切开后照常可压缩。
- 会话回放与 TUI 历史只呈现可见内容，续传载荷由适配器消费，从不渲染。

相关测试：[续传锚点](../packages/core/test/continuation.test.ts)、[Messages](../packages/core/test/anthropic.test.ts)、[Chat Completions](../packages/core/test/openai-compatible.test.ts)、[Responses](../apps/cli/test/responses.test.ts)。

## 辅助任务模型路由（Provider 与任务槽位）

配置形状与使用说明见 [使用参考](../USAGE.md#辅助任务模型路由)，决策与边界见 [Cross-provider auxiliary task model routing](../.agents/notes/implemented/architecture/2026-12-31-auxiliary-task-model-routing.md)。Provider 与适配器侧的实现约束：

- `AuxiliaryRuntime`（随每次 `resolveConfig` 创建，`selectModelTier` 浅拷贝共享引用）用两个 JS 私有字段保存连接 `apiKey`（`#connections`）与按完整连接元组缓存的 `Provider` 实例（`#providers`）。`Config.auxiliary` 只持有不含 `apiKey` 的元数据，序列化 `Config` 不会泄露辅助密钥。
- 命名辅助连接经 `createAuxiliaryConnectionProvider()`（与 `createProvider` 共用 `withIsolatedSdkEnvironment` 隔离同步构造期的 `OPENAI_*`/`ANTHROPIC_*` 环境变量）构造，构造时不带 `modelOptions`、`requestReasoningSummary` 或 `imageInput`；同连接不同模型/任务共享该实例。解析到主连接的任务在宿主传入会话当前 `provider` 时直接复用它（`purpose` 已保证线上参数独立）。
- `resolveAuxiliaryTarget` 每次操作开始时解析一次目标，返回已解析的具体 `provider`、`model`、`reasoningEffort`、`maxOutputTokens` 与 `contextWindow`，操作中途不因 `/reload` 漂移；适配器内部不做跨模型或跨 provider 故障转移。
- 会话标题（`title` 槽位）在 `packages/host/src/session-title.ts` 后台执行，不进入 `runAgent`，也不修改会话 `.jsonl`。

## 模型档位

两档为 `fast`（日常便宜模型，未指定时的默认档）与 `pro`（重大规划与高难问题模型）。配置结构见 [使用参考](../USAGE.md)，决策与兼容理由见 [Two-Tier Model Selection](../.agents/notes/implemented/architecture/2026-12-31-two-tier-model-selection.md)。实现侧的约束与流程：

- [`config.ts`](../packages/host/src/config.ts) 按「档位 `contextWindow` → 顶层 `context.window` → 模型窗口表」依次确定窗口；不设 256K 窗口下限，`maxOutputTokens` 必须小于对应窗口。
- [`validateModelRequest()`](../packages/core/src/provider/model-request.ts) 校验显式配置的 `reasoningEffort`（例如 Anthropic 官方端点上的 `none` / `minimal` 不支持）；未显式配置时暂定默认 `"high"`，若默认档不被目标支持则回退 provider 默认并写 `settingsWarnings`。
- 选择顺序：`--tier fast|pro` > 会话保存的有效选择 > `defaultTier` >（配置了档位项时的隐式默认）`fast`；选中的档位缺少独立配置时回退顶层模型。旧 `modelTiers.sera`/`cher`/`thr` 键与旧 `defaultTier` 值在 `parseSettings` 阶段 warning 并删除，不做猜测映射。
- 入口：TUI 与 Desktop 均用 `/fast`、`/pro` 或 `--tier`；Desktop 输入框旁下拉只列已配置的 `fast`/`pro`（无 `base` 项，未配档位时不显示下拉）。旧 `/sera`、`/cher`、`/thr` 不在补全中，手动输入返回迁移提示而不改模型。模型设置弹窗在命名档位生效时编辑 `modelTiers.<tier>.model` 并保留顶层 `model`。
- 会话 JSONL 中 `ModelSelection` 以 `tier: null` 加可选 `tierId`（内存 `tier` 为任意非空标签时写入 `tierId`，含 `"fast"`/`"pro"`、旧档名与未来未知标签；仅 `tier: null` 省略）写入，兼容只认 `sera/cher/thr` 枚举的旧二进制；读取时优先 `tierId` 再回退 `tier`。恢复旧档名（如 `"sera"`/`"cher"`）或当前配置缺失的档位时，`selectModelTier(config, tier, saved)` 使用 `saved` 里的模型、窗口、输出与 effort 快照恢复（`modelSnapshot: true`），`createProvider` 对快照仍传 `modelOptions`；多次持久化再恢复仍还原同一 `tierId` 标签并命中同一快照，不退回 `tiers.fallback`。
- [`model-transition.ts`](../packages/host/src/model-transition.ts) 用目标适配器的 `estimateInputTokens` 对比 `contextInputLimit()`：预算不足时 TUI 与 Desktop 显示估算与上限并要求确认（Desktop 为原生确认框），确认后 `compactForModel()` 在副本上压缩（保留最新可见消息），成功并写入 `model-switch` checkpoint 后才提交切换；取消时 Desktop 不改当前模型/档位或会话，配置保存本身也不落盘；无头模式直接报告原因、以退出码 1 结束，不发请求也不改会话文件。
- 恢复会话时只要任一端有档位、或新 `inputLimit` 小于保存值，就触发同样的预算检查；切回大窗口则继续使用当前有效历史。

相关测试：[档位与切换](../apps/cli/test/model-tiers.test.tsx)（含三个协议的请求参数、JSONL 兼容与无头超限保护）、[辅助请求参数](../packages/core/test/auxiliary-params.test.ts)、[配置解析](../apps/cli/test/config.test.ts)。
