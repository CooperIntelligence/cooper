# Agent Note: Chat Completions Tool Result Images via a Follow-up User Message

Status: proposed

## Problem

OpenAI Chat Completions 的 `role: "tool"` 消息只能装文本：`ChatCompletionToolMessageParam.content` 是 `string | Array<ChatCompletionContentPartText>`，而 `ChatCompletionContentPartText` 只有 `{ type: "text", text }`；带图的 content parts（`ChatCompletionContentPartImage`）只出现在 `ChatCompletionUserMessageParam.content` 这类消息内容上（本地 `openai` 7.53.0 类型定义）。Anthropic 的 `ToolResultBlockParam.content` 与 OpenAI Responses 的 `function_call_output.output` 都原生接受图片块，所以只有走 `openai-chat` 协议的路由会丢图。

结果是：在 [Image Input for Tool Results](../../implemented/feature/2026-12-19-image-input.md) 与 [Image Normalization and Per-Route Request Versions](2026-12-22-image-normalization-and-request-versions.md) 之后，使用 OpenAI-compatible 网关（DeepSeek、Kimi、GLM 等走 chat-completions 形状接口的实现）的路由调用 `view_image` 时仍只得到 `[image: 名称 类型 宽×高] — not sent` 占位，模型看不到截图。记录这里的协议事实与可选方案，避免后续重复调查。

## Proposal

不在 `tool` 消息里塞非标准字段，也不改写会话消息；在 `openai-chat` 适配器里做**确定性请求投影**：

- 连续的 `role: "tool"` 工具结果组结束后（组内不插入消息，保持工具结果连续），若其中有带图片的结果且路由声明 `imageInput: true`，追加一条由适配器合成的 `role: "user"` 消息：文本说明“以下是工具调用 `<id>` 返回的图片”，随后是对应图片的 `image_url` content parts（`data:` URL，由附件引用解析，和原生协议同一份校验路径）。
- 这条合成消息只存在于线上请求，不进入消息数组、会话文件、UI 历史或指标；重放确定性来自附件摘要，同一历史每次得到同一投影。若一张图片都没有，投影与现在完全一致。
- 仅文本路由仍给占位；附件缺失或校验失败时按现有规则明确失败，不降级为占位。
- 多个工具结果带多张图时按 assistant `tool_calls` 顺序排列图片，并在文本里给出每组 `tool_call_id` 与显示名/宽高映射；占位行只留给真正未发送的图。
- token 估算沿用图片宽高规则并计入这条合成消息；Chat 的续传是消息级锚点，不受这条附加消息影响。

这条决定不改变 `view_image` 的签名、权限、附件存储和会话 v3；也不处理 Chat 协议的用户消息附图入口（那是另一条未决路径）。

## Alternatives considered

**保持现状：Chat 路由永远占位。** 改动为零且协议最干净，但使用 OpenAI-compatible 网关的用户永远看不到工具返回的图片；既然已经确认这是协议形状差异而不是模型能力缺失，就应给出一条可行路径。

**把图片塞进 `role: "tool"` 的字符串或非标准字段。** SDK 类型与协议只接受 text part，非标准字段依赖网关宽容度，属于把图片塞进只接受字符串的字段；网关一旦忽略或报错，行为不可预测且不可移植。

**在会话里直接存一条 user 图片消息。** 会把工具结果图片伪装成用户输入，污染历史与 UI、改变续传锚点；合成消息只在适配器投影里生成才能保证“同一历史、同一消息数组、同一会话文件”。

**改用 Responses 或 Anthropic 协议。** 用户可自行切换路由得到原生工具结果图片，但这不解决固定使用 OpenAI-compatible 网关的场景；两种原生协议也不受影响。

**在工具结果后立即插入 user 消息（不等待整组工具结果结束）。** 会破坏 Chat 协议要求的工具结果连续性（多个 tool 消息应对同一 assistant `tool_calls`），因此按整组结束后合并成一条。

**用辅助视觉模型转写成文字。** 只需文本也能用，但布局、颜色和细节丢失，且多一次外部调用与隐私暴露；不适合作为图片输入的替代。

## Acceptance criteria

- `openai-chat` 路由且 `imageInput: true` 时，带图的工具结果组之后生成一条确定的 user 消息，包含 `image_url`（data URL）content parts 与工具调用 id/显示名/尺寸文本；真实请求里模型能回答图片内容。
- 无图片的对话、仅文本路由、以及 Anthropic / Responses 路由的请求字节与现在完全一致（回归测试钉住）。
- 合成消息不写入消息数组、会话 JSONL、checkpoint 或 UI 事件；`--resume` 后由同一引用确定地重新生成相同投影。
- 多工具、多图、单图、嵌套/重复引用都有固定测试；图片顺序与 assistant `tool_calls` 顺序一致。
- 附件缺失或校验失败明确报错；估算包含图片 token；日志与指标不出现 data URL。

## Risks

- **依赖网关对 user 消息 `image_url` 的支持。** OpenAI-compatible 实现与各模型是否接受 user content parts 里的图片取决于网关；不支持时请求会失败，错误会回到模型/用户。需要文档说明这是路由能力的一部分，而不是 Cooper 能单方面保证的。
- **历史形状变化。** 同一段工具结果在 Chat 与原生协议下呈现给模型的消息数不同，模型对“谁给了图”的理解略有差异；说明文本必须清楚标明图片属于哪个工具调用。
- **与提示缓存的交互。** 合成消息会出现在前缀中段，但它是确定性的；真正变化的是与占位版请求相比的缓存键，升级后原有会话的缓存会失效一次。
- **工具结果组边界的维护成本。** 投影依赖 `groupMessages` 式的分组不变式（assistant 工具调用 + 连续工具结果）；将来若在工具结果之间允许插入其他消息，需要同步更新分组与投影。
