# Agent Note: 配置恢复与首次引导的密钥安全及止错边界

Status: implemented

## Problem

Issue #81 与配置体验调查暴露了多处会让配置问题变成「死胡同」或「静默丢密钥/丢上下文」的缺陷：

- Desktop 丢弃 `parseSettings`/`resolveConfig` 产出的配置警告（`settingsWarnings`），MCP 加载警告、连接失败服务器与 Skills 扫描警告在界面上也不可见，用户改了键名拼错或缺少 `webSearch` 环境变量时毫无反馈。
- Desktop 遇到 `config.json` JSON 语法错误时隐藏整个表单，只给「打开配置目录」，不显示配置文件路径，也没有「用系统默认编辑器直接打开文件」入口；正常态同样没有文件入口，改 `modelTiers`/`auxiliary` 等表单未覆盖字段只能去文件管理器翻目录。`invalid` 状态与字段级 schema 错误混为一谈，本可在表单里修好的非秘密字段错误也无法在表单里修。
- 若为了修死胡同而把 `config.json` 原文或原生 `JSON.parse` 的 `SyntaxError.message` 发给 renderer，会把主连接与辅助连接的明文 `apiKey` 暴露给渲染层（V8 新版本的解析错误消息会直接截取文件原文片段）。
- Desktop `saveConnection` 在模型/窗口变更需要超预算压缩且用户取消确认时抛出未捕获的英文 `CompactCancelledError`（而 `setModelTier`/`newChat` 已按取消处理）。
- TUI 首次引导在 `config.json` 已有 `baseURL`/`apiKey` 但缺 `protocol` 时把 `keyScope.protocol` 初值设为 `undefined`，用户走到 baseURL 步按回车即误判「协议已变」清空预填密钥；任意步按 `Esc` 直接退出引导进程，无返回上一步路径；交互 TTY 进入引导前不打印 `IncompleteConfigError.warnings`（警告要么随进程重绘丢失，要么根本没打印）。

## Decision

Desktop 与 TUI 遵循同一条安全底线：密钥明文与配置文件原文只属于宿主进程，渲染层只见非秘密投影；外部高级编辑统一走「系统默认编辑器打开固定路径 + 显式只读重新读取」，不监听文件变化也不隐式写盘。本决策承接 [Reload User Configuration Between Turns](../feature/2026-11-12-reload-user-config.md) 的原子写、`document.contents` 乐观并发检查、密钥遮罩输入、草稿整份校验后提交、不监听文件外部变化与 MCP 启动信任生命周期，并落实 [Single Provider Configuration Source](../architecture/2026-11-11-single-provider-configuration-source.md) 的完整主连接四元组来源约束。

**Desktop 非秘密状态投影与恢复状态机**（`apps/desktop/src/connection.ts`、`ipc.ts`、`config-recovery.ts`）：

- `ConnectionStatus` 细分为 `ready`/`incomplete`（原语义不变，补 `file`/`fileExists`/`settingsWarnings`/`mcpWarnings`/`skillWarnings`）、`invalid-schema`（`readSettingsDocument` 成功但 `parseSettings` 或非 `IncompleteConfigError` 的 `resolveConfig` 失败）和 `invalid-json`（JSON 语法失败、根节点非普通对象、文件读取失败，附脱敏类别 `reason` 与固定通用文案）。`DesktopConnection.read()` 仍是纯只读管线，重新读取入口直接复用它。
- `invalid-json` 返回绝对文件路径、`reason` 和静态通用英文说明，绝不返回 `SyntaxError.message`、原生 fs 报错原文、`raw` 或 `contents`；界面用 `t(locale, ...)` 按 `reason` 渲染本地化通用错误与文件路径。
- `invalid-schema` 仍显示表单：从解析结果（或原始 JSON 的安全字符串白名单提取）预填 `protocol`/`baseURL`/`model`；密码输入框 DOM `value` 永远是 `""`，仅用 `hasKey` 布尔值驱动占位提示与「留空保留密钥」说明。内联错误列表给出 `path` 与期望类型/约束（zod v4 消息描述期望类型与枚举候选而不含收到的字符串值），并额外用 `collectConfigSecrets` 收集的主/辅助连接 `apiKey` 做脱敏与 C0/C1 控制字符清洗：统一脱敏函数 `redactSecretsForIpc` 同时覆盖 `issue.path`、`issue.message`、`prepare()` 错误以及 `ConnectionStatus` 与 `DesktopState` 的全部 `settingsWarnings`/`mcpWarnings`/`skillWarnings`：长度 ≥8 的密钥做全文本裸子串替换并清洗 C0/C1 控制字符；长度 <8 的短密钥不按分隔符切 span，而是用 `indexOf` 定位每次完整出现并只检查紧邻前后字符是否落在键名槽位（`auxiliary.connections.` 动态连接名槽位、`Unrecognized key(s)` 引号列表项槽位、`unknown auxiliary connection "`/`unknown setting "`/`server name "` 引号槽位与 `" looks like a secret` 前导键名槽位），命中区间统一替换为 `[redacted]` 后再做 ≥8 全文本替换——因此密钥本身含 `; `、空格、引号或换行也能整体遮蔽，同时不误遮枚举候选、类型名、`modelTiers.fast` 路径与 `Unrecognized key: ` 标签。此外 `DesktopState` 的三类警告数组预先脱敏并缓存于 `Workspace.warningCache`（仅在 `prepareWorkspace` 与 `saveConnection` 提交配置时各算一次），`snapshot()` 只展开这份内存缓存，不为警告新增读盘或 `resolveConfig` 调用，且保留原有全部校验错误字符串（不改动连接校验英文消息契约）。
- `apiKey` 留空复用仍在主进程完成（`prepare()` 的 `sameEndpoint` 判断 + `settings.apiKey` 回填），renderer 从不接收已保存密钥再回传。修正后保存沿用 `prepare` 离线校验 + `runtime.saveConnection` / `writeSettingsDocument(document, values)` 原子写与乐观锁，第二参始终是合并后的原始对象。

**封闭枚举文件 IPC 与可信 sender 校验**（`apps/desktop/src/config-ipc.ts`、`ipc-guard.ts`）：

- 打开入口只接受 `{ target: "config-file" | "config-dir", action: "open" | "reveal" }` 且严格只允许两个自有键（拒绝任何字符串路径、未知枚举、额外 `path`/`home` 字段及不支持的组合，如 `config-dir` + `reveal`）。主进程用 `userConfigFile()`/`path.dirname` 自行解析字面绝对路径；文件尚不存在时「打开文件」退化为打开所在目录，绝不隐式创建或覆盖 `config.json`。`shell.openPath` 与 `shell.showItemInFolder` 只在主进程执行。
- `main.ts` 的 `ipcMain.handle` 包装提取为 `createTrustedHandle`（逻辑与原内联版本逐条一致：窗口未销毁、`event.sender === window.webContents`、`event.senderFrame === mainFrame` 且 `senderFrame.url === pageUrl`），供全部 IPC 与单元测试共用同一守卫。

**配置与扩展警告可见**（`runtime.ts`、`model-setup.ts`、`renderer.ts`）：

- 配置警告来自 `resolveConfig` 的 `config.settingsWarnings`（覆盖未知键、废弃迁移、疑似密钥字段名、`webSearch` 环境变量缺有效 key、档位默认 effort 回退等）及 `IncompleteConfigError.warnings`。
- MCP 警告来自 `PreparedTools.mcp.warnings`（配置解析告警、重复工具名、检测到项目 MCP 未加载等）加上 `mcp.statuses` 中连接失败服务器的名称摘要；**刻意不把 `status.error` 的 stderr 尾部拼进警告**（子进程 stderr 可能回显环境变量或凭据），完整 stderr 仍留在宿主侧原状态。Skills 警告来自 `SkillCatalog.warnings`。权限规则警告（`permissionWarnings`）保持在原有独立区域展示，不与配置/扩展警告混排。
- 模型设置弹窗在所有状态（含 `invalid-json`）以及主窗口底部都有「配置与扩展警告（{count}）」折叠列表，条目带来源标签（配置 / MCP / Skills），标题走 `t(locale, ...)`，警告正文沿用现有英文约定。MCP/Skills 警告反映当前工作区打开时的加载快照（不在保存模型配置时重建 MCP 子进程或重扫 Skills）。

**Desktop `saveConnection` 压缩取消一致性**（`runtime.ts`、`model-setup.ts`）：

- `saveConnection` 与 `setModelTier` 一样在 `trackOpening` 内捕获 `CompactCancelledError` 并返回 `null`。现有代码顺序本就是先 `fitMessagesToConfig`（在 `!confirmed` 处抛 `CompactCancelledError`）再 `writeSettingsDocument` 和会话 checkpoint 持久化，因此取消时磁盘配置、会话 JSONL 与内存中的 `messages`/`provider`/`chat.config` 全部未变，无需回滚。
- 为区分「未打开工作区的首次配置保存成功返回 `null`」与「已打开工作区时取消压缩返回 `null`」，弹窗通过 `hasWorkspace()` 判断：有工作区时保持弹窗打开并在 `role="status"` 区域显示 `t(locale, "setup.saveCancelled")` 中性提示（非红色错误），不关闭弹窗也不触发 `onReady` 假装已保存。`model-setup.ts` 同时移除了对英文错误消息做正则匹配来决定按钮显隐的逻辑（冲突重读统一由常驻的「重新读取」按钮承担，有未保存草稿时先弹内联确认条，不用阻塞式 `window.confirm()`）。

**TUI onboarding 止错**（`apps/cli/src/onboarding.tsx`、`index.tsx`）：

- `keyScope` 初值改为 `{ protocol: existing.protocol ?? 初始选定协议, baseURL: existing.baseURL }`。`protocol` 步回车或 `baseurl` 步回车时，只在 `protocol` 与已记录 scope 不同、或 `keyScope.baseURL` 原本存在且规范化（`trim` + 去尾部斜杠）后与提交 URL 不同时才清空 `apiKey`；补全原本缺失的 `protocol`/`baseURL`、回车接受原值都保留预填密钥。`baseurl` 提交先做 http(s) 绝对 URL 校验，非有效 URL 不推进也不清密钥。`key` 步文案明确提示有预填密钥可直接回车。
- 非首步 `Esc` 返回上一步（`protocol`→`welcome`、`model`→`protocol`、`context`→`model`、`baseurl`→`context`、`key`→`baseurl` 等），React 状态中的模型、窗口、地址与密钥原样保留。首步欢迎页单次 `Esc` 只显示提示文案，3 秒内两次**独立** `Esc` 事件（间隔 ≥30ms 且 ≤3s）才走 `finish(null)` 取消引导；`key.meta`（Ink 把 20ms 内两个 `\x1b` 字节合成一个 `meta+escape` 事件）在首步只记为一次按下，绝不直接退出。离开欢迎页或按其他键会重置连按计时。`q`（非文本输入步）与 `Ctrl+C` 行为不变。
- `runOnboardingWithWarnings` 在 `process.stdout.isTTY`（与 `index.tsx` 现有进入引导的 TTY 判断一致）为真时先用 `console.error` 逐行打印 `warning: <warning>`，随后才调用 `runOnboarding`（内部才调 Ink `render`），让警告留在终端 scrollback；headless/非 TTY 的原有失败退出与打印路径不变。`mergeOnboardingConfig` 未改动，从零新建配置仍只写连接四元组（及显式填写的 `context.window`）。新引导提示沿用文件现有英文最小风格（向导整体本地化仍归双语提案，见 [Bilingual Product UI](../../proposed/feature/2026-12-31-bilingual-product-ui.md)）。

## Alternatives considered

**在 Desktop `invalid-json` 界面内嵌 `config.json` 原文多行编辑器，或提供「JSON 源码」页签。** 该方案在配置体验提案初稿中提出，已在 PR #85 评审中否决并撤回（见 [配置体验与统一设置目录](../../proposed/feature/2026-12-31-config-experience-and-settings-catalog.md) 的 Alternatives considered）：原文含主连接和 `auxiliary` 连接明文 `apiKey`，下发 renderer 直接破坏「密钥不进渲染层」边界；也不提供读取/返回 `config.json` 原文的 IPC。本 Note 采用对称替代「系统默认编辑器打开固定路径 + 显式只读重新读取」，与 [Reload User Configuration Between Turns](../feature/2026-11-12-reload-user-config.md) 拒绝「Open the raw JSON in the TUI」的安全模型一致。

**直接把 `error.message` 原样跨 IPC 显示，或只显示 `parseSettings` 拼接后的完整字符串不做处理。** 被否决：原生 V8 `SyntaxError.message` 在新版本会引用出错位置附近的源码摘录，可能带出 `apiKey`；而 `strictObject` 的未识别键报错会引用键名，若键名恰好是密钥字符串也会泄露。因此 `invalid-json` 只给固定类别与 `t()` 本地化文案，`invalid-schema` 与 `prepare()` 错误一律过密钥子串清洗。

**允许 IPC 接收 renderer 传入的文件路径字符串（或 `path.join` 后的自由路径）调用 `shell.openPath`，或在前端直接调 Node `shell`。** 被否决：renderer 开了 `sandbox: true`、`contextIsolation: true`，任意路径打开会把主进程文件/程序启动能力暴露给渲染层输入；封闭枚举 + 严格双键校验把可触达目标收敛为固定的 `config.json` 与其父目录。也不在 `open` 文件不存在时用 `fs.writeFileSync` 创建 `{}` 占位（会绕过原子写并在并发下覆盖用户刚写入的内容）。

**`saveConnection` 取消压缩时返回专用对象或关闭弹窗后只发 toast 提示。** 保留 `Promise<DesktopState | null>` 返回类型与 `setModelTier`/`newChat` 的 `null` 取消约定一致（不破坏现有 API 形状与测试），同时用 `hasWorkspace()` 区分首存 `null` 并在弹窗内给中性状态提示——关闭弹窗会让用户误以为新模型已经生效。

**首步按 Esc 立即取消退出，或无间隔/无时间窗地累计两次 Esc 即退出。** 前者仍是用户误触即杀进程的缺陷本身；后者会被 Ink 的 20ms 输入缓冲坑害——两次快按 `\x1b` 在终端里常被合并成一个 `\x1b\x1b` 数据块解析为单个 `meta: true` 的 `escape` 事件，若当成两次按键会一按就退。因此要求两个间隔 ≥30ms 的独立非 meta `escape` 事件且在 3 秒窗口内，并测试钉住 `\x1b\x1b` 单块不退出。

**借本次修复一并把 TUI `/config` 和 Desktop 弹窗重构为目录驱动的六组设置中心、全量翻译向导或拉取 `/models` 预设。** 留待 [配置体验与统一设置目录](../../proposed/feature/2026-12-31-config-experience-and-settings-catalog.md)（`proposed`）按阶段实施：本次只做止错与既有结构的非秘密恢复，避免重写 `prepareTools`、改动 `settings.ts` 或与并行 PR 冲突。也不做档位 `modelTiers`/`auxiliary` 结构化编辑器与服务商预设。

## Consequences

- Desktop 用户在任何配置状态下都能看到 `config.json` 路径、系统编辑器打开入口、打开目录和只读「重新读取」，并能看到配置/MCP/Skills 警告；`invalid-json` 不再白屏或只能去文件管理器找目录，且测试断言整个 IPC 序列化 payload 不含故意写入坏 JSON 的敏感 token。`invalid-schema` 的非秘密字段可直接在表单修正保存（保留原密钥），表单外的嵌套字段错误可外部修复后重读，表单未保存草稿在重读前需内联确认放弃。
- 换取这些能力的成本：保留了 `model-setup.ts` 对 `ConnectionStatus` 多种形态的渲染分支和少量新增 DOM/CSS；`issues` 的字段路径从 `parseSettings` 的格式化文本中按边界正则解析（未改 `settings.ts` 导出 zod schema），上限 50 条并清洗控制字符与密钥，若未来 `settings.ts` 导出结构化 `safeParse` 错误可替换该解析器而不改 IPC 形状。
- MCP 连接失败只展示服务器名与失败事实（不含 stderr 尾部），排查具体子进程报错仍需看 MCP 服务端自身日志或 TUI `/mcp`；MCP/Skills 警告不在保存配置时自动重扫，要刷新扩展加载结果需重开工作区或重启（与现有生命周期一致）。未给 Desktop 新增 `/reload` 或 `/mcp` 斜杠命令（归后续统一设置中心提案）。
- `saveConnection` 取消压缩在磁盘、会话日志和内存三处保持一致，用户可在弹窗内继续调整参数重试；`hasWorkspace()` 分支保证首次未开工作区的配置保存行为不变。
- TUI 引导在补全缺失 `protocol`/`baseURL` 时不再误清密钥；`Esc` 导航变成可预期的分步返回，首步需明确双击确认才取消。新建 `config.json` 仍只含原有 4 键（或显式 `context.window`），不注入额外默认键。全向导 `t()` 本地化与 `r/o/q` 非法配置修复菜单仍由 [配置体验与统一设置目录](../../proposed/feature/2026-12-31-config-experience-and-settings-catalog.md) 与双语提案承接。

取代关系排查：本 Note 与 [Reload User Configuration Between Turns](../feature/2026-11-12-reload-user-config.md) 是互补承接（其原子写、乐观锁、密钥遮罩、显式应用原则全部保留；其 Note 原文不改动，可在其跨链接段补充指向本 Note 的 Desktop 密钥边界说明）。对 [配置体验与统一设置目录](../../proposed/feature/2026-12-31-config-experience-and-settings-catalog.md) 第一期/第二期中「Desktop 警告接入、`saveConnection` 压缩取消、引导止错与密钥保留、Desktop `invalid-json`/`invalid-schema` 非裸 JSON 恢复」属于提前落地并保持一致，完整设置中心、目录单一事实源与 TUI `/config` 重构仍由该提案拥有，不部分取代其决策。[Two-Tier Model Selection](../architecture/2026-12-31-two-tier-model-selection.md) 的档位选择与预算确认规则不变。
