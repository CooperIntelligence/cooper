# Agent Note: CLI Owns Interrupted-Session Recovery

Status: implemented

## Problem

[Core Turn Interruption and Recovery](../../proposed/architecture/2026-11-18-desktop-turn-interruption-and-recovery.md) 的第一阶段只给 Desktop 做了「继续」和只读核对交互，CLI 对未完成或有待核对证据的持久会话只检查后就拒绝：`requireReadySession()` 报「Open this conversation in Cooper Desktop to recover its last turn」，TUI 也会关闭写入器并提示「Recover the last turn in Cooper Desktop, then use /resume」。v3 让 CLI 自己新建的会话也写持久运行日志后，CLI 的中断、崩溃和不确定工具结果都落到这条跨宿主边界上：CLI 自己的问题必须在另一个应用里处理，否则无法恢复。

## Decision

CLI 持有并回收自己的持久会话，不再把任何会话交给 Desktop，也不再把 CLI 会话导向 Desktop 才能恢复。`apps/cli/src/session-run.ts` 的 `prepareCliSession()` 在写入锁下加载会话并调用 `writer.recover()` 收尾前一进程留下的未闭合运行、物理修复截断尾部并写入恢复检查点；headless 与 TUI 在持锁后都能走同一条本地恢复入口。

原 Decision 中的 `ready`/`review`/`reviewed`/`blocked` 四态门控、`reviewOnly`/`recoveryReadOnly`/`reviewConfirmed` 只读核对回合，以及 `damaged` 日志拒绝继续和「headless 只接受 `ready` 会话」，已被 [Prefix-Truncated Session Recovery and Synthetic Tool Closure](../simplification/2026-12-28-prefix-truncate-and-synthetic-tool-results.md) 取代（该 Note 拥有当前完整的日志完整性、截断和合成补齐规则）。本 Note 保留的独立决策是：CLI 在本地持锁完成自己的会话恢复，而不是跨宿主转交。`prepareCliSession()` 现在返回 `{ session, notice? }`，不返回 `state`/`reviewTurnId`/`message`。

## Alternatives considered

**继续让 Desktop 做唯一的恢复宿主。** 这是 2026-11-18 提案第一阶段的边界。它要求 CLI 用户为了 CLI 自己写出的 `stopped`、崩溃日志或未知工具结果打开另一个应用；v3 之后连普通的 CLI 会话都受影响，因此被推翻。

**强制先跑一次只读核对并显式确认后再让用户消息生效。** 当时用「避免模型把合成结果当事实、重复执行副作用」作为理由；后来在五家外部项目的对照中发现没有任何一家采用强制核对回合，它们都用合成结果中的「结果未知、先核实外部状态」模型可见警告加权限审批兜底。按「选择甲」推翻该核对硬门（详见新 owner Note），本 Note 不再为它辩护。

**让 CLI 新会话退回 v1，绕开持久运行日志。** v3 的图片工具结果和持久运行证据对 CLI 同样必要；退回旧格式只是隐藏问题。

## Consequences

CLI TUI 对 `--resume`、`/resume` 和当前进程会话都在本地持锁完成收尾与修复，不需要打开 Desktop；恢复提示只作为非阻塞 `notice` 告知实际补齐或截断的内容。headless 也可在持锁时恢复并继续这些会话，无需交互核对界面。具体日志截断、合成文案、`.bak` 备份与幂等约束以 [新 owner Note](../simplification/2026-12-28-prefix-truncate-and-synthetic-tool-results.md) 为准。

验证：[session-stop 测试](../../../../apps/cli/test/session-stop.test.tsx) 与 [headless 测试](../../../../apps/cli/test/headless.test.ts) 固定本地恢复、合成警告结果进入模型历史与直接续跑的行为。
