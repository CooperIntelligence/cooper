# Agent Note: Continue Settled Durable CLI Sessions

Status: implemented

## Problem

图片输入把 CLI TUI、headless 新建的会话从 v1 改为 v3，v3 与 v2 共用持久运行日志（[Image Input for Tool Results](../feature/2026-12-19-image-input.md)）。CLI 的 `requireReadySession()` 却只把最近一次运行为 `completed` 的会话当作可继续。于是用户在 TUI 里按 Esc 后，`run-end` 如实记为 `stopped`，收尾重载检查却判定会话不可继续并关闭写入器；下一条消息只得到「Recover the last turn in Cooper Desktop, then use /resume」。达到轮次上限或提供方报错同样会把 TUI 锁在自己的会话外。v1 的 TUI 会话不走这条检查，因此在切换到 v3 前没有这个回归。

## Decision

TUI 和 headless 恢复会话后都允许直接继续对话，而不是把非 `completed` 终态当作回到另一宿主的理由。原本允许直接继续的已观察终态是 `completed`，或 `source: observed`、`phase` 已记录且不是 `storage` 的 `stopped`、`limit-reached`、`failed`——这些终态由进程实际观察并写入，正常退出路径已经让工具调用与结果成对（[Close an Unfinished Tool-Call Group](2026-12-22-close-interrupted-tool-group.md)）。

当时附带的「`damaged` 为假、`needsReview` 为假、非待确认核对」条件，以及把其余情况交给只读核对或拒绝的逻辑，已被 [Prefix-Truncated Session Recovery and Synthetic Tool Closure](../simplification/2026-12-28-prefix-truncate-and-synthetic-tool-results.md) 取代：CLI 在持锁准备写入前用 `prepareCliSession()`（内部走 `writer.recover()`）统一收尾缺失终态和未配对工具结果，随后正常继续；权限审批按当前模式照常执行。

## Alternatives considered

**继续只接受 `completed`，停在 TUI 里就一律转到另一个宿主。** 这曾是 v2 的边界，但 v3 让 CLI 自己新建的每个会话都落入持久运行检查；一次普通的 Esc、达到轮次上限或提供方报错都会永久失去在 TUI 继续的入口，直到用户打开另一个应用。

**把 CLI 新会话改回 v1。** v1 不写运行日志，也不能携带工具结果图片；这会把整个图片输入退回原状，并丢掉 v2 的崩溃恢复证据。

**把结果未知的会话直接静默当正常历史追加，不做任何补齐与说明。** 这是真正要防的坏形态；新策略并非放任，而是由 `writer.recover()` 先补齐带「结果未知」警告的合成工具结果并写入闭合终态再追加（见新 owner Note），而不是靠拒绝继续来防。

## Consequences

被用户停止、达到轮次上限或提供方报错的 TUI/headless 会话可以在当前进程内继续，也能在持有会话锁时用 `--resume` 或 `/resume` 重新打开；不必绕道 Desktop。崩溃中断或存储失败后留下的未闭合运行与未配对工具结果在持锁写入前统一由 `writer.recover()` 收尾（见 [CLI Owns Interrupted-Session Recovery](2026-12-23-cli-owns-interrupted-session-recovery.md) 保留的本地恢复所有权与 [新 owner Note](../simplification/2026-12-28-prefix-truncate-and-synthetic-tool-results.md)），不再有单独的只读核对阶段。

验证：[session-stop 测试](../../../../apps/cli/test/session-stop.test.tsx) 覆盖 TUI 中 Esc 后继续对话以及已观察终态在恢复准备中不被改写。
