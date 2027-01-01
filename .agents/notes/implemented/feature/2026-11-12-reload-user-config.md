# Agent Note: Reload User Configuration Between Turns

Status: implemented

## Problem

Updating a model, endpoint, or credential during a conversation previously required restarting Cooper and resuming the session. Applying a partial edit would risk combining connection settings from different saves.

## Decision

The idle TUI reads and validates the entire user configuration when the user invokes `/reload` or saves a draft in `/config`. The editor changes fields in a copy of the saved document, with masked input for the API key. It uses the same atomic file writer as onboarding. Saving checks that the file still matches the editor's starting version, then replaces it with the validated draft. The TUI prepares the provider and command tool before saving and activates them after the write succeeds. The current permission mode stays in force because `mode` sets the startup default; permission rules reload together with the applied configuration at the activation commit point below. MCP connections follow the startup trust configuration and lifecycle.

Anthropic tags signed continuation data with the originating endpoint and model. A replacement adapter accepts matching data and skips older records that lack that identity. Conversation text and tool results remain available across provider changes.

权限规则与配置/模型在激活点原子提交，规则如下：

- 权限规则拆分为纯加载与提交两步。纯加载函数调用 `loadPermissionRules`（用户层取 `config.permissions`，工作区读 `.cooper/permissions.local.json` 与 `.cooper/permissions.json`）并返回 `{ rules: [...loaded.rules, ...(flagRules ?? [])], warnings }`，从不改写 `permissionRules.current`。命令行 `--allow`/`--allow-exec` 的 `flagRules` 始终保留在末尾；内存 `SessionGrants` 与持久规则分离，重载或保存配置不清空用户已授权的会话 grants。
- 统一提交点位于 `applyModelConfig` 的激活段（`saveModelSelection` 成功之后、`history.current = effective` 与 `activateConfig(next)` 同一同步代码块内）：调用方传入 `candidateRules` 时在此一次性写入 `permissionRules.current`。取消压缩（`effective === null`）、压缩抛错、provider 构建失败、候选规则解析失败或 `saveModelSelection` 失败时，`active.current`、`history.current` 与 `permissionRules.current` 三者都保持原值。`/fast`、`/pro` 切档复用 `applyModelConfig` 但不传候选规则，保持当前权限规则不变。启动首次挂载（`start()`）属于初始化，仍直接加载并提交初始规则并提示初始规则 warnings，行为不变。
- `/reload`（`reloadConfig`）先纯加载候选规则，再执行 `applyModelConfig(prepareConfig(config), undefined, candidate.rules)`；只有成功激活后才显示 `config.reloaded` 并逐条提示规则 warnings。失败或取消时既不换规则也不打印重载成功或规则 warnings。
- `/config` 保存（`saveConfig`）同样先基于 `resolveConfig` 后的 `config.permissions` 与 `config.settingsFile` 纯加载候选规则，再复用 `applyModelConfig`（在 `beforeApply` 中写盘后随激活一并提交 `permissionRules.current`）。成功报告 `config.savedAndApplied` 并输出规则 warnings。注意 `/config` 的 `beforeApply` 特殊分支：写盘成功后若 `saveModelSelection` 失败，现有逻辑保留旧模型与旧权限规则并提示配置已保存但运行会话沿用旧模型与权限规则（返回 `false`），此时也不提交新权限规则、不报告保存并应用成功、不输出规则 warnings。候选规则若解析失败（例如非法 `permissions` 规则）发生在写盘前，磁盘文件不会被改写。
- `mode: "auto"` 永不作为持久默认模式（Rule 11）：编辑器 `mode` 提示只列 `plan, ask, or acceptEdits`；`saveConfig` 写盘前另做防御性底线清洗——构造 `cleanedValues = { ...values }`，若 `cleanedValues.mode === "auto"` 则删除该键，`parseSettings(cleanedValues, ...)` 与 `writeSettingsDocument(document, cleanedValues)` 都使用 `cleanedValues`。本地化的「已清理 `auto`」提示只在 `beforeApply` 回调内 `writeSettingsDocument` 成功写盘之后才发出：取消压缩（`beforeApply` 不执行）或 `parseSettings`/`writeSettingsDocument` 失败时磁盘文件不变、`<Static>` 也不出现该提示；写盘成功但随后 `saveModelSelection` 失败时磁盘确实已清掉 `mode`，提示仍属实。因此即使 `document.raw` 原本手写有 `"mode": "auto"`、用户只改别的字段保存，成功落盘的 JSON 也不含 `mode`（更没有 `mode: "auto"`），且不丢其他未编辑字段；其它非法 `mode` 值由 `settingsSchema` 的枚举校验硬拒绝并提示保存失败，不会写盘。
- provider 复用判定包含 `imageInput`（按 `modelSelection?.imageInput === true` 归一化比较）：只切换图片输入开关保存或重载也会重建 provider，使 OpenAI 兼容适配器的图像投影与 token 估算立即采用新开关。配置编辑器对未设置的字段显示由 host/core 默认解析得出的真实默认值（如 `maxOutputTokens` 默认上限、按当前草稿 `model` 经 `resolveContextWindow` 推导的 `context.window` 默认窗口、`context.reserveOutputTokens`、`context.compact`、`showReasoning`、`language: auto`、`mode` 启动默认 `ask` 与平台默认 shell），数字与布尔字段在暂存确认时校验正整数或 `true|false`，非法输入留在当前输入框内提示，不写入草稿也不推错误行进 `<Static>` 历史。

## Alternatives considered

**Watch the config file or reread it before every turn.** Either approach would let a save redirect the next request and its conversation history without an explicit action in Cooper. A command gives the user control over when the new endpoint starts receiving requests.

**Open the raw JSON in the TUI.** A field editor can mask the saved key and keep intermediate values in a draft until the whole configuration passes validation.

**在 `loadPermissionRules` 返回后立即改写 `permissionRules.current`。** 代码更直接，但 `/reload` 在后续 `prepareConfig`（`createProvider` 抛错）、预算确认压缩（用户取消或压缩失败）或 `saveModelSelection` 写盘失败时无法完成激活，会留下模型与提示仍是旧配置、权限规则却已切到新文件的半应用状态，且取消分支还会误打印规则 warnings 或重载成功。

**只依赖 `parseSettings` 对 `mode: "auto"` 的 warning 清洗。** `parseSettings` 仅在内存解析结果里删除 `mode` 并告警，而 `writeSettingsDocument` 写的是传入的原始 draft；若不先清洗 `cleanedValues`，`mode: "auto"` 仍会被写回 `config.json` 并在每次启动/重载时重复告警。

## Consequences

The user can save and apply settings directly in Cooper or use `/reload` after editing the file elsewhere. The next turn can send the existing conversation history to a different endpoint. `/status` reports the applied configuration and standing rule count, which now match the rules enforced by `runAgent`. `/reload` 与 `/config` 的权限规则要么与模型/工具一起生效、要么完全不生效，代价是规则解析（异步读工作区规则文件）必须放在写盘与激活之前完成；会话 grants 跨保存保留意味着旧的会话内放行不会被权限规则重载撤销（如需清空仍需 `/clear` 或 `/resume`）。

The [single configuration source](../architecture/2026-11-11-single-provider-configuration-source.md) and [process-scoped mode/authorization rules](2026-11-11-per-process-auto-authorization.md) still apply.

在 [配置体验与统一设置目录（Settings Catalog、分层状态与预设引导）](../../proposed/feature/2026-12-31-config-experience-and-settings-catalog.md)（`proposed`，尚未落地）中提出了对本 Note 的部分取代方案：落地后由目录驱动的分组设置表单取代固定的一张 `/config` 字段编辑表，并把重载范围与生效时点在 UI 中显式说明。原子写与乐观并发检查、密钥输入遮罩、草稿暂存后整份校验再应用、不监听文件外部变化而由显式命令应用、`mode` 仅作启动默认、MCP 生命周期绑定启动信任配置仍归本 Note 所有（配置异常 JSON 的恢复在该提案中也采用系统外部编辑器修复后显式重读，不开无遮罩裸 JSON 直写通道）。 其中桌面端「配置警告与扩展警告可见、配置路径与封闭枚举文件入口、`invalid-schema` 表单恢复与 `invalid-json` 脱敏恢复（明文密钥与原文不进 renderer）」及 TUI 引导止错已先以局部修复落地，见 [配置恢复与首次引导的密钥安全及止错边界](../bug-fix/2027-01-01-config-recovery-and-onboarding-safety.md)；该 Note 同时承接跨 IPC 警告字段的密钥脱敏与缓存边界，不取代本篇的原子写、乐观并发与显式重载所有权。目录驱动的完整设置中心表单取代仍为 `proposed` 未落地。
