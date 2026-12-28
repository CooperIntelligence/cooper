# Agent Note: Web Fetch and Web Search

Status: implemented

## Problem

Cooper 能检查工作区，但依赖升级、外部 API 参数或已知报错往往要到官方文档、issue 和发布说明核对。用 `shell` 联网会把网络请求、命令解释和输出处理都交给通用 shell。模型既能读取工作区，又能生成 URL 和查询词，因此网页读取也需要明确数据发给谁、发了什么。

## Decision

Cooper 内置 `web_fetch` 和 `web_search`，搜索默认使用 Tavily 的免费免 Key 接口。抓取读取已知公开 URL，搜索从索引发现候选来源。客户端工具与模型供应商解耦，沿用 CLI 和桌面端共用的 `Tool`、权限引擎（`decide()`）、上下文和会话路径。

### 逐次审批外发参数

两种工具都声明 `net` 动作。TUI `ask` 展示完整规范化 URL 或后端和查询词。URL 的路径和查询参数能携带本地数据，搜索词也可能包含内部包名、仓库路径或报错；因此授权以主机为资源键（`net:主机`），不会按工具名放行未来所有目标，不同主机仍需重新批准。预览阶段只格式化参数，批准后才解析域名和请求。

`plan` 和 headless `ask` 拒绝网页工具。显式 `auto` 交给独立 reviewer 审查，工具仍执行各自的网络校验。模式通知沿用 `<cooper-runtime>` 追加机制。网页内容和摘要属于工具数据，无法改变宿主的执行权限。 [运行时权限模式](2026-11-09-runtime-permission-modes.md) · [交互式工具审批](2026-11-11-interactive-tool-approvals.md) · [Permission Action Model](../architecture/2026-11-26-permission-action-model.md)

### 限制抓取目标和响应

`web_fetch` 对公网 HTTP(S) 直连发 GET。每次请求都检查目标 IP，连接只使用已校验的 DNS 结果，以防主机名在检查后重新解析到内网。HTTPS 使用原域名进行 TLS 校验。同源跳转逐次校验，跨源跳转返回新链接，后续调用重新走权限判断。工具限时、限制响应与解压体积，并接入用户中断信号。HTML 经过静态解析，保留标题、链接、代码和表格。非 HTML 文本分类对齐 DSH `policy.ts` 的 `classifyContentType`：所有 `text/*` 及 `application/json`、`application/xml`、`*+json`、`*+xml` 都作为原文文本放在 `content` 中返回（`title` 为空），不做 `JSON.parse` 后重序列化，以保留 64 位整数等原始字面量（也与 OpenCode `webfetch.ts` 对非 HTML 直接返回解码文本一致）。字符集默认 UTF-8；畸形 `charset=utf-8,gbk` 类含 UTF-8 标签的声明按 DSH `decoderForCharset` 回退为严格（`fatal`）UTF-8 解码，非法字节返回 `unsupported_charset` 而非抛出未捕获异常。16,000 字符截断和响应体积上限对所有非 HTML 类型一致。 [OWASP SSRF 防护指南](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)

### 搜索后端与会话记录

选择 Tavily，依托现有网页索引和搜索 API。免 Key 接口让用户可以直接查询公开资料，服务商和当前额度类型在工具摘要和审批中可见。两种额度使用同一接口和结果格式。Cooper 只发查询和结果数等搜索参数，只返回标题、URL 和摘要。Tavily 允许保留摘要和元数据，符合 Cooper 将工具结果写入会话并在恢复时重放的行为。 [Tavily 免 Key 接口](https://docs.tavily.com/documentation/keyless) · [Tavily 结果保留说明](https://help.tavily.com/articles/1612400809-storing-caching-retaining-output) · [会话记录实现](../../../../packages/core/src/session.ts)

用户显式选用 Tavily 密钥额度时，从配置指定的环境变量读取 Key，并且只发给固定的 Tavily 地址。密钥不可用或搜索配置无效时停用搜索，避免在用户选择的额度不可用时转用免费额度。`webSearch: false` 也会停用搜索。空闲 TUI 的 `/reload` 会重新应用搜索配置。

## Alternatives considered

**按 `read` 自动放行。** 这样 `plan` 也能查文档，交互成本最低。代价是用户无法在模型发送工作区数据前查看目的地和内容。

**通过 `shell` 联网。** 现成的 shell 命令可以发请求。Cooper 只能按通用命令审批，难以统一限制目标、重定向、凭证和响应。

**使用模型供应商托管的网页工具。** 供应商可提供内置索引或引用，但请求在供应商的模型调用期间执行，本地权限引擎无法逐次核对出站参数，工具可用性也取决于模型和协议。 [OpenAI Web Search](https://developers.openai.com/api/docs/guides/tools-web-search) · [Anthropic Web Fetch](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool)

**要求用户先注册搜索账号。** Tavily 免 Key 接口可以处理初次查询，密钥额度留给需要更多用量的用户。

## Consequences

搜索后逐个阅读来源会多次询问。显式 `auto` 适合用户已授权的无人值守调用。静态抓取覆盖公开 HTML、所有 `text/*` 文本类型、JSON 和 XML 家族，登录页面、PDF、依赖浏览器渲染的内容以及仅能通过代理访问的环境需要不同的实现。内容类型覆盖以 DSH `web-fetch-http` 的分类标准（`text/html`/`xhtml`、`text/*`、`application/json|xml` 与 `+json`/`+xml`）为对齐基准；`web_fetch` 保持只收 `url` 参数、不加 DSH 同样明确暂缓的 `format`/`prompt` 参数。

查询会发给 Tavily，抓取目标会收到 URL 和请求来源。返回正文和摘要进入模型上下文与本地会话。搜索结果提供候选来源，具体版本和参数可以进一步打开原文核对。

免费搜索受 Tavily 的额度限制，直连可用性取决于用户网络和上游服务。达到额度时返回限流提示，供用户决定何时重试或配置自己的额度。

## Verification

回归测试覆盖模式矩阵、按主机的会话授权、TUI 预览、默认搜索、配置关闭与重载、DNS 固定、内网地址和重定向拦截、取消和解压上限。Tavily 的免 Key、密钥请求和限流处理使用模拟响应验证。真实 HTTPS 抓取验证了 Example Domain 和 RFC 9110。
