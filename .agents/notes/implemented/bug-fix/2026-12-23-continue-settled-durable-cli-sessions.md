# Agent Note: Continue Settled Durable CLI Sessions

Status: implemented

## Problem

图片输入把 CLI TUI、headless 新建的会话从 v1 改为 v3，v3 与 v2 共用持久运行日志（[Image Input for Tool Results](../feature/2026-12-19-image-input.md)）。CLI 的 `requireReadySession()` 却只把最近一次运行为 `completed` 的会话当作可继续。于是用户在 TUI 里按 Esc 后，`run-end` 如实记为 `stopped`，收尾重载检查却判定会话不可继续并关闭写入器；下一条消息只得到「Recover the last turn in Cooper Desktop, then use /resume」。达到轮次上限或提供方报错同样会把 TUI 锁在自己的会话外。v1 的 TUI 会话不走这条检查，因此在切换到 v3 前没有这个回归。

## Decision

`apps/cli/src/session-run.ts` 的就绪检查区分「证据仍需核对」与「终态不是 `completed`」。最后提交对应的运行只要有一个已观察到的终态且不在存储阶段失败，就允许 CLI 继续：`completed`，或 `source: observed`、`phase` 已记录且不是 `storage` 的 `stopped`、`limit-reached`、`failed`。同时仍要求会话未损坏、`needsReview` 为假，且最后一次运行不是待确认的恢复核对。

这些终态由当前进程实际观察并写入；正常退出路径已经让工具调用与结果成对（[Close an Unfinished Tool-Call Group](2026-12-22-close-interrupted-tool-group.md)）。缺失终态、由 `recover()` 推断的 `interrupted`、存储阶段失败、损坏的日志和有待核对副作用的工具结果不在这条就绪判断里直接放行；它们由 CLI 自己的恢复流程收尾和核对（[CLI Owns Interrupted-Session Recovery](2026-12-23-cli-owns-interrupted-session-recovery.md)）。

## Alternatives considered

**继续只接受 `completed`，停在 TUI 里就一律转到另一个宿主。** 这曾是 v2 的边界，但 v3 让 CLI 自己新建的每个会话都落入持久运行检查；一次普通的 Esc、达到轮次上限或提供方报错都会永久失去在 TUI 继续的入口，直到用户打开另一个应用。

**把 CLI 新会话改回 v1。** v1 不写运行日志，也不能携带工具结果图片；这会把整个图片输入退回原状，并丢掉 v2 的崩溃恢复证据。

**去掉就绪检查，所有会话都直接追加。** 崩溃后缺少终态或工具结果未知的会话需要先做只读核对；直接继续会把缺失的结果当事实发给模型，或在不完整历史后继续写入。

## Consequences

被用户停止、达到轮次上限或提供方报错的 TUI/headless 会话可以在当前进程内继续，也能在持有会话锁时用 `--resume` 或 `/resume` 重新打开；不必绕道 Desktop。存储失败、崩溃中断与有待核对工具结果的会话由 CLI 自己写入恢复检查点并完成只读核对与确认；审查边界没有被取消，只是由 CLI 自己执行（见 [CLI Owns Interrupted-Session Recovery](2026-12-23-cli-owns-interrupted-session-recovery.md)）。

验证：[session-stop 测试](../../../../apps/cli/test/session-stop.test.tsx) 覆盖 TUI 中 Esc 后继续对话、重开就绪检查、`limit-reached`/`failed` 的已观察终态，以及有待核对证据的停止回合进入 CLI 只读核对流程。
