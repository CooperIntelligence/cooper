# Agent Note: Chat Completions Tool Result Images via a Follow-up User Message

Status: implemented

## Problem

OpenAI Chat Completions 的 `role: "tool"` 消息只能装文本：`ChatCompletionToolMessageParam.content` 是 `string | Array<ChatCompletionContentPartText>`，而 `ChatCompletionContentPartText` 只有 `{ type: "text", text }`；带图的 content parts（`ChatCompletionContentPartImage`）只出现在 `ChatCompletionUserMessageParam.content` 这类消息内容上（本地 `openai` 7.53.0 类型定义）。Anthropic 的 `ToolResultBlockParam.content` 与 OpenAI Responses 的 `function_call_output.output` 都原生接受图片块，所以只有走 `openai-chat` 协议的路由会丢图。

结果是：在 [Image Input for Tool Results](2026-12-19-image-input.md) 之后，使用 OpenAI-compatible 网关（DeepSeek、Kimi、GLM 等走 chat-completions 形状接口的实现）且声明了 `imageInput: true` 的路由调用 `view_image` 时仍只得到 `[image: 名称 类型 宽×高] — not sent` 占位，模型看不到截图——`view_image` 工具在这类路由上的能力因此受损，而占位不是单纯的格式偏好。

## Decision

不在 `tool` 消息里塞非标准字段，也不改写会话消息；[`openai-compatible.ts`](../../../../packages/core/src/provider/openai-compatible.ts) 在构建线上请求时做**确定性请求投影**（`projectOpenAIMessages`）：

- **能力门控与注入**：`createProvider` 从 `config.modelSelection?.imageInput === true` 读取路由能力传给 `OpenAICompatibleOptions.imageInput`，与 `view_image` 工具写不写 `Message.images` 的门控表达式完全一致。`toOpenAIMessages` 的第三参数 `OpenAIMessageOptions` 显式接收 `imageInput`、`includeImages` 与 `attachmentHome`（默认省略时保持仅文本行为）。
- **组后合成一条 user 消息**：`role: "tool"` 的工具结果在 `wire` 中保持原顺序连续排列，紧跟在对应 assistant `tool_calls` 之后；整组结束后，若路由 `imageInput` 为 true 且组内有带图片的工具结果，追加**一条**合成的 `role: "user"` 消息。组内按前一条 assistant `tool_calls` 的声明顺序排序各工具结果的图片（结果在消息数组里乱序也按声明顺序），同一工具结果内多图按 `images` 顺序排列。
- **文本映射与图片块交替**：对每条带图工具结果先放一段 `{ type: "text" }`（`Images returned by tool call <id>:` 加每张图的 `imagePlaceholder` 行，给出 `tool_call_id` 与显示名/媒体类型/宽高映射），随后紧跟该结果各图片的 `{ type: "image_url", image_url: { url } }` part，`url` 为 `imageAttachmentDataUrl` 解析出的 `data:` URL（走与原生协议相同的 `readImageAttachment` 摘要/尺寸复核路径）。已被随附发送的图片不再在 `role: "tool"` 文本后追加 `not sent` 占位；`role: "tool"` 的 `content` 保持 `message.content`。
- **仅请求内存投影，不落盘**：合成消息只存在于 `wire` 数组，不写回 `messages`、会话 JSONL、checkpoint 或 UI 事件；日志与指标不接触 data URL。`--resume` 或恢复后由同一批 `ImageAttachmentRef` 引用重新投影出完全相同的字节。
- **仅文本路由与无图对话零变化**：`imageInput` 未开时所有图片沿用原有确定性占位行（`[image: ...] — not sent: this protocol cannot attach images to tool results`），不生成合成消息；被剪枝移除 `images` 的旧结果也只保留剪枝文本。无图片的对话投影与旧实现逐字节一致。Anthropic / Responses 投影不读这段逻辑，也不受 Chat 合成消息影响（它们的前缀哈希与 owner 锚点只按自己的 wire 计算）。
- **附件异常明确失败**：`imageInput: true` 投影时附件缺失、SHA-256/长度或宽高元数据不符直接抛错，不降级为占位。
- **token 估算不含 base64 长度**：`estimateInputTokens` 用 `includeImages: false` 做投影——不读磁盘字节、保留合成 user 消息的文本部分、不在 tool 消息加占位，并把每张发送图片的 `estimateImageTokens`（按宽高、每像素 1/750、256～8192 区间）单独加回。

这条决定不改变 `view_image` 的签名、权限、附件存储和会话 v3；也不处理 Chat 协议的用户消息附图入口（仍是未决路径）。

## Alternatives considered

**保持现状：Chat 路由永远占位。** 改动为零且协议最干净，但使用 OpenAI-compatible 网关的用户永远看不到工具返回的图片；既然已经确认这是协议形状差异而不是模型能力缺失，就应给出一条可行路径。

**把图片塞进 `role: "tool"` 的字符串或非标准字段。** SDK 类型与协议只接受 text part，非标准字段依赖网关宽容度，属于把图片塞进只接受字符串的字段；网关一旦忽略或报错，行为不可预测且不可移植。

**在会话里直接存一条 user 图片消息。** 会把工具结果图片伪装成用户输入，污染历史与 UI、改变续传锚点；合成消息只在适配器投影里生成才能保证“同一历史、同一消息数组、同一会话文件”。

**改用 Responses 或 Anthropic 协议。** 用户可自行切换路由得到原生工具结果图片，但这不解决固定使用 OpenAI-compatible 网关的场景；两种原生协议也不受影响。

**在工具结果后立即插入 user 消息（不等待整组工具结果结束）。** 会破坏 Chat 协议要求的工具结果连续性（多个 tool 消息应对同一 assistant `tool_calls`），因此按整组结束后合并成一条。

**用辅助视觉模型转写成文字。** 只需文本也能用，但布局、颜色和细节丢失，且多一次外部调用与隐私暴露；不适合作为图片输入的替代。

## Consequences

- 声明了 `imageInput: true` 的 `openai-chat` 路由（网关本身支持 user `image_url` 时）调用 `view_image` 后模型能收到图片，Chat 路由的工具读图能力与 Anthropic/Responses 对齐；同时切换协议往返时统一 `Message` 历史不被改写，切回 Anthropic/Responses 的 wire 字节和 `historyHash` 保持原样。
- **网关能力依赖**：OpenAI-compatible 实现与各模型是否接受 user content parts 里的 `image_url` 取决于网关和模型本身；不支持时上游请求报错并回到现有错误处理。`imageInput: true` 声明了路由接受图片输入，但 Cooper 无法单方面保证每个网关的实现质量。
- **呈现差异**：同一段工具结果在 Chat 下比原生协议多一条 user 消息，模型看到的图片归属依赖文本里的 `tool_call_id` 与顺序说明。
- **提示缓存的一次性变化**：相对旧的占位投影，带图前缀在工具结果组后多了一段确定性的合成消息；升级后首次请求的缓存键与旧占位版不同，之后重放由确定性保证同一历史得到同一投影。

## Testing

- [`packages/core/test/images.test.ts`](../../../../packages/core/test/images.test.ts) 新增投影测试：整组结束后单条合成 user 消息、按 `tool_calls` 顺序排序、多图/重复引用/分组边界、仅文本与无图投影回归、Anthropic/Responses 字节与 `historyHash` 不变、附件缺失与篡改报错、`estimateInputTokens` 按宽高计入图片 token 且不含 base64、会话 v3 JSONL 无合成消息与恢复后一致投影。
- [`apps/cli/test/chat-images.test.ts`](../../../../apps/cli/test/chat-images.test.ts) 用本地 HTTP SSE 服务验证 `createProvider` 把配置中的 `imageInput` 透传到 Chat 适配器，线上请求体包含合成 user 消息与匹配摘要的 `data:` URL，省略 `imageInput` 时仍为占位。
