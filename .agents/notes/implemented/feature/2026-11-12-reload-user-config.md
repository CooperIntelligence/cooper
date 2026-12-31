# Agent Note: Reload User Configuration Between Turns

Status: implemented

## Problem

Updating a model, endpoint, or credential during a conversation previously required restarting Cooper and resuming the session. Applying a partial edit would risk combining connection settings from different saves.

## Decision

The idle TUI reads and validates the entire user configuration when the user invokes `/reload` or saves a draft in `/config`. The editor changes fields in a copy of the saved document, with masked input for the API key. It uses the same atomic file writer as onboarding. Saving checks that the file still matches the editor's starting version, then replaces it with the validated draft. The TUI prepares the provider and command tool before saving and activates them after the write succeeds. The current permission policy stays in force because `mode` sets the startup default. MCP connections follow the startup trust configuration and lifecycle.

Anthropic tags signed continuation data with the originating endpoint and model. A replacement adapter accepts matching data and skips older records that lack that identity. Conversation text and tool results remain available across provider changes.

## Alternatives considered

**Watch the config file or reread it before every turn.** Either approach would let a save redirect the next request and its conversation history without an explicit action in Cooper. A command gives the user control over when the new endpoint starts receiving requests.

**Open the raw JSON in the TUI.** A field editor can mask the saved key and keep intermediate values in a draft until the whole configuration passes validation.

## Consequences

The user can save and apply settings directly in Cooper or use `/reload` after editing the file elsewhere. The next turn can send the existing conversation history to a different endpoint. `/status` reports the applied configuration.

The [single configuration source](../architecture/2026-11-11-single-provider-configuration-source.md) and [process-scoped mode/authorization rules](2026-11-11-per-process-auto-authorization.md) still apply.

在 [配置体验与统一设置目录（Settings Catalog、分层状态与预设引导）](../../proposed/feature/2026-12-31-config-experience-and-settings-catalog.md)（`proposed`，尚未落地）中提出了对本 Note 的部分取代方案：落地后由目录驱动的分组设置表单取代固定的一张 `/config` 字段编辑表，并把重载范围与生效时点在 UI 中显式说明。原子写与乐观并发检查、密钥输入遮罩、草稿暂存后整份校验再应用、不监听文件外部变化而由显式命令应用、`mode` 仅作启动默认、MCP 生命周期绑定启动信任配置仍归本 Note 所有（配置异常 JSON 的恢复在该提案中也采用系统外部编辑器修复后显式重读，不开无遮罩裸 JSON 直写通道）。
