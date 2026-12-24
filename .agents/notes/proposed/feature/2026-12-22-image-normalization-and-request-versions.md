# Agent Note: Image Normalization and Per-Route Request Versions

Status: proposed

## Problem

第一版图片输入（[Image Input for Tool Results](../../implemented/feature/2026-12-19-image-input.md)）不解码像素：只读文件头、做容器级去元数据、按宽高估算 token。这让模型能看自己截的图，但留下四个已知缺口：

- 不校验像素完整性，坏图要等 Provider 拒绝；EXIF Orientation 非 1 只能整张拒绝；不做 ICC/HDR 到 8 位 sRGB 的转换。
- 不能把大图缩到 Provider 的尺寸与字节限制内，只能报错让模型多跑一轮裁剪。
- 请求直接把 master 字节交给每个 Provider，没有“同一附件按目标路由生成确定性副本”的分层，也就没有可缓存的变体标识。
- 超预算时只用剪枝占位，没有记录哪些图片出现位置被省略；恢复或换模型时无法保持一致。

第二阶段确定要走向“解码 + 规范化 + 按路由请求副本”的路线。Codex 和 Crush 能直接链纯 Rust/Go 图像库，是因为项目本来就是编译型；Kimi Code 与 DeepSeek Harness 是 TypeScript 侧的近期实例，给出了 Node 生态里可落地的两条做法（见 Proposal 引用的来源），本决定记录 Cooper 选哪条、边界在哪。

## Proposal

沿用第一版的附件引用与 `view_image`、会话 v3 和 `imageInput` 路由声明，在其上增加两层：

1. **Provider 无关的规范化 master**：由 [`attachments.ts`](../../../../packages/core/src/attachments.ts) 在写入附件时完成完全解码与规范化——应用 EXIF 方向、移除元数据和色彩配置、转 8 位 sRGB/sRGBA、保持比例缩到像素预算内、按是否有 alpha 选择 WebP 或 JPEG 并走质量阶梯；规范化减少光栅时在引用里记录 `originalDimensions`。同一批任一张不合格则整次 `view_image` 调用失败，不发布部分引用。
2. **按路由的确定性请求副本**：每个支持图片的模型路由声明请求策略（最大像素、编码字节上限），附件服务从规范化 master 派生并缓存一个确定性的请求版本；缓存键包含附件摘要、变换版本与全部策略参数，命中时按文件头探针校验格式、尺寸、深度、色彩与 alpha，不符则重算。会话与消息只保存规范化附件引用，请求字节、data URL 和 Provider 文件 id 都是瞬时投影。

**依赖选择（Node/Electron 约束不变，不引原生模块）**：优先采用纯 JS 解码/缩放加少量 WASM 编解码的组合——Kimi Code 的 `agent-core-v2/package.json`（MoonshotAI/kimi-code `main` 分支）用 `jimp ^1.6.1` 加 `@jsquash/webp ^1.5.0`，在一个 TypeScript、Node ≥24、单二进制分发的 agent 里完成了缩放、压缩和格式选择，没有原生图像库。Cooper 采用同类组合并精确锁定版本；若其格式/ICC 能力不足，备选是把自写的叶子模块（例如用 Rust `image` crate）编译成 WASM 内联进 bundle，而不是原生依赖或整产品迁移。规范化器不可用或加载失败必须**明确失败**，不做静默透传——与 [OpenCode 文档](https://opencode.ai/docs/attachments)记录的“resizer 不可用时原样透传、配置只是处理上限不是安全边界”相反，Cooper 的引用元数据与摘要依赖规范化确实发生。

**限制与行为**：沿用第一版 5 MiB / 8192px 的源材料门槛并可配置；规范化目标默认长边 2048px、编码 4 MiB 量级（与 DeepSeek Harness 的默认值同一数量级），解压前先按文件头宽高与像素数拒绝压缩炸弹。无法安全解码的源直接失败并给出可执行提示（裁剪、转格式后重试）；不再用“放大不到限制内就省略文本”的路径——规范化失败不产生引用。仍然保持 v1 的容器级门槛作为快速拒绝，规范化是其后的完整验证。

**请求时的稳定句柄**：适配器在每个保留的图片前附上显示名或附件 id、实际请求尺寸与媒体类型，并说明“规范化或请求投影可能缩放或重编码过，不能据此推断原始属性”（与 [DeepSeek Harness 统一图片管线](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/.agents/notes/archived/feature/2026-08-20-unified-image-request-pipeline.md)的稳定句柄一致）。请求变体的缩放用 `min(1, sqrt(maxPixels / (width * height)))`，只缩小不放大。

**省略记录**：路由发现保留的图片出现位置超出请求版本预算时，不临时改历史；把最旧的一批出现位置记为一个确定的会话事件（类似 DSH 的 `image/offload`），适配器把被省略的出现位置渲染为带身份与当前可读路径的占位文本，原始消息事件保留引用。恢复、换更大路由或更大预算不会自动恢复旧出现；新附图是新的出现位置。

**能力与预检**：继续用 `imageInput` 声明路由能力，省略按仅文本处理；仅在文本路由上允许历史带图片，请求时给确定性占位。新图片（`view_image`）在仅文本路由上仍返回“图片未发送”文本。若将来加入用户消息附图，采纳 DSH “宿主在写入附件和事件之前用最新路由预检并在选择模型变更时串行化”的顺序约束。

**兼容**：规范化 master 放入新的内容寻址命名空间（例如 `attachments/v2/`），第一版已存的去元数据原样 master 保持可读；`ImageAttachmentRef` 仅新增可选字段，会话头部版本保持 3，旧构建读取新会话时沿用其版本检查。请求变体缓存不进入会话，可随时重建。

### 参考来源

- Kimi Code CLI（MoonshotAI/kimi-code `main` 分支，抓取时未固定 commit）：[内置工具](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/reference/tools.md)的 `ReadMediaFile`（`path`、`region`、`full_resolution`，100 MB 上限，原生图保留后再按模型收图方式缩放，超限省略并提示裁剪）、[配置说明](https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/configuration/config-files.md)的 `capabilities`（`image_in`/`video_in`）与 `[image]` 压缩参数、[agent-core-v2 依赖](https://github.com/MoonshotAI/kimi-code/blob/main/packages/agent-core-v2/package.json)（0.9.1：`jimp ^1.6.1`、`@jsquash/webp ^1.5.0`）。
- DeepSeek Harness（`9e7a0955611d0ce6ad198b8b750cbb90ee1d120b`）：[Durable Attachments](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/docs/subsystems/attachment.md)（引用、验证读取、限额、批量准入）、[初始图片输入与持久附件](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/.agents/notes/archived/feature/2026-07-22-web-multimodal-image-input-and-durable-attachments.md)（规范化、8-bit sRGB、去元数据、模型能力与预检）、[统一图片管线](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/.agents/notes/archived/feature/2026-08-20-unified-image-request-pipeline.md)（请求版本、缓存键、稳定句柄、`image/offload` 省略事件、16-bit 转换诊断）。
- OpenCode 图片附件与处理：[Attachments](https://opencode.ai/docs/attachments)（`auto_resize` 默认 2000px、`max_base64_bytes` 5 MiB、resizer 不可用时透传并声明不是安全边界）。

### 与现有实现的关系

- `view_image` 的工具签名、权限动作（`fs.read`）、`actionOf` 与 Plan 放行不变；变化发生在执行后的规范化与附件写入。
- `estimateImageTokens` 改为按规范化 master 的尺寸与实际估算规则计算，不再依赖原始宽高；token 估算继续不读 base64。
- `Chat Completions` 的 `role: "tool"` 仍只装文本，图片由已落地的组后合成 user 消息投影发送（见 [Chat Completions Tool Result Images via a Follow-up User Message](../../implemented/feature/2026-12-22-chat-tool-result-images.md)），仅文本路由给确定性占位；请求副本只解决“同一附件对不同路由给确定字节”，不改变该协议不能把图片放进 `role: "tool"` 的事实。
- 最终用户消息附图、MCP 图片、视觉摘要路由仍不在此决定范围。

## Alternatives considered

**继续只做文件头校验、不解码。** 改动最小，但无法去掉 EXIF/ICC/缩放缺口，模型遇到超限图只能多轮裁剪；第二阶段明确要尝试规范化路线，因此保留为第一版已实现状态，不再作为终态。

**引入原生图像库（sharp 等）。** 速度和质量最好，但每个平台一个预编译二进制，与 SEA 单文件、Desktop 只复制固定 JS 清单的分发冲突，也与第一版已经记录的反对理由一致。

**整产品迁到 Rust 以直接链 Codex 式纯 Rust 图像库。** 之前已经评估并否决：约 1.9 万行源码、1.3 万行测试和三个表面的直接 import 关系换来的只是图像库；仓库里的 Rust launcher 只说明叶子模块（WASM）是可选路径，不是核心迁移的入口。

**规范化失败时透传原图（OpenCode 的降级）。** 能让功能在 resizer 缺失时继续工作，但 ref 里记录的媒体类型、宽高和摘要会与 DSH 式规范化承诺不一致，且可能让 Provider 拒绝整条请求；Cooper 选择 fail-closed。

**只保留规范化 master，请求时直接发送（不做按路由请求版本）。** 少一层缓存和策略，但一个固定字节无法同时满足不同 Provider 的像素与字节限制，也无法解释“为什么这张图在另一个模型上被接受或拒绝”；DSH 与第一版提案都明确分开两层。

**把 Provider 文件上传（Files API / file_id）也纳入本轮。** DSH 对 `deepseek-official` 路由用 Files API 上传确定性请求版本并管理过期；Cooper 当前三个适配器都直接内联 data URL / base64，没有文件上传通道，留待有该能力的协议再接。

**只用 master 尺寸估算 token、不区分路由规则。** 不同模型视觉编码不同；第一版已按“保守上限”处理，第二阶段把路由声明纳入策略后再替换为按路由规则估算。

## Acceptance criteria

- `view_image` 读取的图片经完全解码后写入不可变规范化 master：EXIF 方向被应用、元数据与色彩配置被移除、输出为 8 位 sRGB/sRGBA、按像素预算等比缩小、按 alpha 选择 WebP/JPEG 并记录质量阶梯；同一输入在相同库版本下产生相同摘要与尺寸。
- 16-bit PNG、带 EXIF 方向、带 ICC、带 alpha、带元数据、超过像素预算的图片都有固定测试样本；坏数据、压缩炸弹、无法解码的源按可操作错误失败且不产生引用。
- 每个声明图片输入的路由按自己的像素/字节策略派生确定性请求版本；相同（附件、策略、变换版本）键命中缓存并做文件头探针校验，参数变化生成不同变体；缓存字节不含路径或 base64 残留。
- 附件不可用或规范化器加载失败时，`view_image` 明确失败，不静默透传原始字节。
- 超预算的图片出现位置被记录为会话事件；适配器按事件渲染占位并保留引用；`--resume` 后占位与省略集合一致，新附图是新位置。
- 请求句柄包含实际请求尺寸与“可能被缩放或重编码”的说明；token 估算按最终交付尺寸与路由规则计算，不读 base64。
- 会话文件、检查点和指标仍只含引用与正文；第一版附件与新命名空间附件都能加载；旧构建按会话版本检查拒绝而不是静默丢图。
- 测试覆盖规范化、变体缓存与探针、fail-closed、省略事件、恢复一致性，以及 Kimi Code 式纯 JS+WASM 依赖在 Windows/Linux、Electron 主进程与 SEA 单文件下的加载路径。

## Risks

- **依赖与打包。** 即使选纯 JS + WASM，WASM 初始化在 SEA/Electron 单文件分发下的加载路径、版本锁定和 bundle 体积都要处理和测试；选错库会在格式覆盖、ICC 处理与编码质量上返工。
- **解码本身的安全面。** 引入解码器就引入了畸形输入攻击面；必须在解码前按头部尺寸和像素上限拒绝，并给解码限时/限内存。
- **重编码损失与确定性。** 质量阶梯和缩放会损失小字截图细节；编码器升级改变输出字节，需要把变换版本纳入缓存键并接受历史变体不重算。
- **同步解码阻塞事件循环。** 纯 JS/WASM 解码在调用线程同步执行，大图可能卡住 TUI/主进程并无法响应中断；需要 worker 或分块方案，且要评估其打包路径。
- **请求变体缓存增长。** 多路由多策略会产生额外磁盘占用，需要容量上限与清理规则，同时不能删除被会话引用的 master。
- **省略事件改变历史前缀。** 记录省略会打断缓存，且用户需要理解某张图为何变为占位；策略必须确定、批量、可恢复且避免抖动。
