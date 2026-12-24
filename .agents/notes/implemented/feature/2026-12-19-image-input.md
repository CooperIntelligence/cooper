# Agent Note: Image Input for Tool Results

Status: implemented

## Problem

Cooper 之前只能把文字发给模型。[`Message`](../../../../packages/core/src/types.ts) 和 [`ToolResult`](../../../../packages/core/src/tools/tool.ts) 的正文都是字符串，Provider 只构造文本请求，[token 估算](../../../../packages/core/src/context/estimator.ts)按字符计算，[会话读取](../../../../packages/core/src/session.ts)只接受字符串内容。

模型能自己截图（shell 脚本、浏览器工具、桌面抓取）把 PNG 写到磁盘，却无法看到它：图片一旦进入对话，模型能力、上下文预算、压缩和恢复都不知道它存在。只在某个 Provider 请求里临时放一块 base64 不能解决问题：大段媒体会在会话、重试和每次请求中重复，也无法做确定的预算、压缩和恢复校验。

## Decision

第一版只打通**工具结果图片**：模型通过只读工具 `view_image` 把工作区内的图片文件带入对话，声明支持视觉输入的模型实际收到图片块。用户消息附图（输入框拖入、粘贴截图）不在范围内。截图/抓取的生产者是 shell、脚本或浏览器工具，Cooper 不内建截图工具。

首版**不解码像素**：只做文件头校验、容器级去元数据和不可变快照。保持 Node.js 与 Electron，不引入原生图像库或 WASM。

### 入口：`view_image` 工具

- [`packages/core/src/tools/image.ts`](../../../../packages/core/src/tools/image.ts) 定义 `view_image`，输入只有 `path`，按 workspace root 解析并做包含检查；`capabilities: ["read"]`，`actionOf` 返回 `fs.read`，Plan 模式作为只读动作放行，不新增权限种类。工具内部不调用外部 CLI 或 Electron API。
- 校验失败、超限或方向异常都作为工具结果文本明确失败，不附加图片块；文案给出可执行的下一步。超过 5 MiB 或单边 8192px 时要求模型用普通 shell 工具（受现有 exec 权限约束）裁剪或缩小后再次调用。
- 仅文本路由（`ToolContext.imageInput !== true`）返回确定性文字说明“图片未发送”，不报错、不产生附件引用。
- 图片是不可信输入：图中文字不能授权工具或改变系统提示；图片字节会发送到所配置的模型端点。

### 内容模型和附件

- 工具结果的正文仍是字符串，图片作为 `Message.images` 里的 `ImageBlock` 引用紧随其后；系统提示与 assistant 输出只有文本。只关心文字的消费者（估算、压缩、摘要、日志）读取文本投影与占位，不自行拼 base64。
- 图片块只携带稳定附件引用（SHA-256 id、媒体类型、字节数、宽高）和显示名称。Provider 的 `image_url`、`input_image`、Anthropic `image` source 都由适配器从引用生成，base64 不进入 core 消息或会话。
- master 是去掉容器元数据后的原始图片字节，存在 `~/.cooper/attachments/`，按 SHA-256 寻址和去重，写入后不可变。读取时重新验证摘要、格式、长度和尺寸，缺失、损坏或被替换明确失败。
- 会话 JSONL、压缩检查点和指标只保存引用与正文，不保存 base64、原始临时路径或 EXIF；上下文淘汰不删除 master；附件不自动回收。

### 不解码的校验和元数据处理

[`packages/core/src/attachments.ts`](../../../../packages/core/src/attachments.ts) 按内容识别 PNG、JPEG、WebP、GIF，从文件头读取宽高并检查上限；EXIF Orientation 非 1 的图片直接拒绝（去掉 EXIF 后方向会错，修正方向需要重编码）。

容器级去元数据：PNG 删除 tEXt/iTXt/eXIf 等非白名单辅助块，JPEG 删除 APP1/COM/APP13 及非 ICC 的 APP2 段、保留 APP0/APP2(ICC)/APP14，WebP 删除 EXIF/XMP chunk 并清除 VP8X 的对应标志位，GIF 删除注释、应用扩展和纯文本扩展；颜色配置与透明度相关块保留。不解码意味着不校验像素完整性、不做 8 位 sRGB/ICC/HDR 转换、不自动缩放。

### 模型路由和请求

- 模型路由通过配置声明图片输入能力：顶层或 `modelTiers.<tier>` 的 `imageInput: true`，随 `ModelSelection.imageInput` 传到各表面并进入 `ToolContext.imageInput`；省略或未知按仅文本处理。仅文本路由遇到历史中的图片时适配器保持原引用，工具结果文本已带“未发送”说明。
- Anthropic `tool_result` 内容为文本块 + `image` base64 块；Responses `function_call_output.output` 为 `input_text` + `input_image`（data URL）数组；Chat Completions 的 tool 消息只能装文本，`imageInput: true` 的路由在整组工具结果后通过投影里的合成 user 消息发送图片（仅线上请求，不改历史），仅文本路由追加确定性占位行（`[image: 名称 类型 宽×高] — not sent: …`），见 [Chat Completions Tool Result Images via a Follow-up User Message](2026-12-22-chat-tool-result-images.md)。
- 图片 token 由 `estimateImageTokens()` 按文件头宽高估算（每像素 1/750，下限 256、上限 8192），不按 base64 字符数；进入上下文预算与压缩。三个适配器的 `estimateInputTokens()` 都以不含图片数据的请求形状估算。
- 上下文预算投影沿用现有压缩：超过阈值时 `pruneToolOutputs` 把带图片的旧工具结果替换为文本占位并移除图片块；`summarizeMessages` 只渲染 `[image: …]` 占位，不把图片送进摘要请求，检查点仍是纯文本。
- 图片块改变可见前缀，沿用 continuation owner/history hash 规则；前缀变化后不重放旧续传数据。

### 会话格式

[`session.ts`](../../../../packages/core/src/session.ts) 新增版本 3：与 v2 共用持久运行日志、锁和 meta，并允许工具消息带 `images`。v1/v2 会话仍可读；v2 及更早文件里出现 `images` 字段视为非法消息并计数。CLI TUI、headless 与 Desktop 新建会话写 `version: 3`；旧 Cooper 遇到 version 3 以「Unsupported session version」拒绝整个会话，而不是静默丢图。恢复后生成请求时重新校验附件，缺失或不符明确报错。

### 展示

工具结果文本本身带文件名、格式、宽高和字节数，以及“未发送/未附加”状态；TUI 与 Desktop 渲染这段文本即可，日志、诊断和指标不出现 base64 或 data URL。

## Testing

[`packages/core/test/images.test.ts`](../../../../packages/core/test/images.test.ts) 覆盖四种格式的头部与尺寸读取、容器级去元数据、超限与方向拒绝、附件去重与摘要复核、`view_image` 的路径包含/动作/文本路由回落、agent 工具消息与事件携带图片、Anthropic/Responses 图片块映射与 Chat 的占位/合成 user 消息投影、估算与剪枝/摘要占位、会话 v3 往返以及 v2 拒绝图片字段。CLI 工具清单测试更新为包含 `view_image`；`apps/cli/test/chat-images.test.ts` 覆盖 `createProvider` 的 Chat 图片请求透传。

## Deferred

- 用户消息附图（Desktop/TUI 文件选择、拖拽、剪贴板、草稿、IPC）。
- MCP 图片与独立读图/截图工具。
- 视觉摘要路由接收图片副本。
- 像素解码、缩放、方向修正、ICC/HDR 转换与按路由请求版本：见第二阶段的 [Image Normalization and Per-Route Request Versions](../../proposed/feature/2026-12-22-image-normalization-and-request-versions.md)。
- 附件回收。

## Alternatives considered

**把 data URL 直接写进内容字符串或会话 JSONL。** 看似改动最小，但图片会混进文本 token 估算、摘要、UI 和每次 Provider 请求，数 MB base64 还会被压缩检查点反复保存；也无法做确定的预算和恢复校验。

**解码像素并规范化（WASM 图像库、原生 sharp、纯 JS 解码库）。** 能自动缩放、修正方向、转 8 位 sRGB，但这些都要吃一个新依赖：原生库重新引入每平台预编译二进制，和 SEA 单文件、Desktop 只复制固定 JS 清单的分发冲突；WASM 库要解决内联加载、同步阻塞事件循环、格式覆盖与色彩管理能力，且多数不处理 ICC；纯 JS 解码慢且缺 WebP 解码。首版靠文件头校验、容器级去元数据和可操作错误即可覆盖“模型看自己的截图”，接口不变，将来换实现仍可升级到这一项。

**把产品核心迁到 Rust 以复用 Codex 的纯 Rust 图像库。** Codex 和 Crush 的图像处理是语言自带的编译型库，它们本来就是 Rust/Go 项目；Cooper 的核心和两个界面（Ink TUI、Electron 桌面）是直接 import 关系，换语言要重写约 1.9 万行源码和 1.3 万行测试并新造 IPC 边界，为一张图片付不起。仓库已有 Rust launcher，将来最多保留“叶子模块编译成 WASM”的选项。

**让 `view_image` 内部调用外部 CLI（ImageMagick、sips、PowerShell）或 Electron `nativeImage` 做解码。** 只读工具内部起子进程绕过了 exec 审批，违反工具权限边界；Electron `nativeImage` 只有桌面主进程可用，同一张图在 TUI 和 Desktop 会得到不同结果，破坏附件契约的一致性。需要裁剪时由模型用受审批约束的普通 shell 工具执行。

**内建截图工具。** 截屏读取整个屏幕，是否还能算只读放行是个新的权限问题；主流 agent 也没有内建截屏工具，图片读取是 read/view 工具，截屏由浏览器、computer-use 或脚本产生文件后经路径读取。第一版沿用分工。

**只做 OCR，或让辅助模型写文字描述后交给主模型。** 成本低，仅文本模型也能用，但布局、颜色、图表和视觉比较会丢失，还多一次外部调用和隐私暴露。它可以作为未来明确标注的降级，不应冒充图像输入。

**在 core 和会话中直接存各 Provider 的原生图片块。** URL、file id、base64 和保留规则会绑定某一家协议，换模型或恢复时无法统一处理；统一附件引用加适配器才能保证跨 Provider 的确定性。

**每超一次预算只删最旧的一张图，或超限就直接报错。** 只删一张会让每张新图都修改早期前缀并破坏缓存，直接报错则很快让多截图会话无法继续。沿用批量、确定且记录的旧工具输出省略，同时保留 master，用户仍能在历史看到原图。

## Consequences

- **不解码的代价。** 不校验像素完整性，坏图要等 Provider 拒绝；不做 ICC/HDR 到 sRGB 的转换，宽色域图片颜色可能偏移；EXIF Orientation 非 1 只能拒绝；不能自动缩放到 Provider 尺寸限制，大图需要模型多一轮裁剪，可能影响体验和成功率。
- **容器级去元数据的覆盖面。** 每种格式维护删除/保留块清单；漏删一类元数据就违反隐私保证，误删颜色或透明度相关块会改变图片外观；GIF 注释位和 WebP 扩展 chunk 由测试钉住。
- **跨层改动。** 工具结果、消息类型、估算、剪枝、摘要、三个适配器、会话版本和三个表面的 `ToolContext` 都已迁移；会话格式升级使旧版 Cooper 拒绝新会话（无法只对新会话静默兼容）。
- **Chat Completions 图片依赖合成 user 消息投影。** 未声明 `imageInput` 的路由仍只得到占位；声明了 `imageInput` 的路由通过只读投影发送图片（[对应决定](2026-12-22-chat-tool-result-images.md)），历史本身保持协议无关。
- **token 估算有误差。** 不同模型视觉编码不同，小图、细字体和截图未必符合简单公式；用下限/上限保守处理并依赖真实 usage 校准。
- **自动省略改变历史和缓存。** 模型可能突然看不到早先的截图；剪枝占位明确写出省略的图片数量，master 保留。
- **隐私与磁盘增长。** 图片字节会离开本机交给模型服务，本地长期保留也会增长；当前没有回收策略。
