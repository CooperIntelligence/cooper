# Agent Note: CLI Owns Interrupted-Session Recovery

Status: implemented

## Problem

[Core Turn Interruption and Recovery](../../proposed/architecture/2026-11-18-desktop-turn-interruption-and-recovery.md) 的第一阶段只给 Desktop 做了「继续」和只读核对交互，CLI 对未完成或有待核对证据的持久会话只检查后就拒绝：`requireReadySession()` 报「Open this conversation in Cooper Desktop to recover its last turn」，TUI 也会关闭写入器并提示「Recover the last turn in Cooper Desktop, then use /resume」。v3 让 CLI 自己新建的会话也写持久运行日志后，CLI 的中断、崩溃和不确定工具结果都落到这条跨宿主边界上：CLI 自己的问题必须在另一个应用里处理，否则无法恢复。

## Decision

CLI 持有并回收自己的持久会话，不再把任何会话交给 Desktop。`apps/cli/src/session-run.ts` 的 `prepareCliSession()` 在写入锁下加载 v2/v3 会话；前一进程留下的未闭合运行或需要修复的工具组由 `writer.recover()` 写入恢复检查点与 `interrupted` 终态。`recoveryStateOf()` 再把会话分成：

- `ready`：没有待核对证据，下一条消息正常开始。
- `review`：有待核对证据。下一条消息不发送给模型，先在同一逻辑回合内追加 `runtime: "recovery"` 的提示，用 `reviewOnly: true` 和 `recoveryReadOnly: true` 运行一次只读核对；用户输入留在输入框里，核对结束后再按 Enter 才发送。
- `reviewed`：只读核对已完成。下一条消息作为显式确认，写带 `reviewConfirmed: true` 的新运行记录后正常继续。
- `blocked`：会话日志损坏，只报告 CLI 本地错误并建议 `/clear` 或换一个会话。

确认之后，`loadSession()` 的 `reviewEvidence` 被新的 `reviewConfirmed` 截断，`needsReview` 才会变回假；未知工具结果不会在没有用户确认的情况下进入正常工具回合。TUI 的 `submit` 负责 `review` 与确认两种状态，恢复期间的新用户提交不会生成假的 `submission` 记录。headless 没有交互的核对界面，仍只接受 `ready` 会话并提示到交互式 CLI 里恢复，也不导向 Desktop。

## Alternatives considered

**继续让 Desktop 做唯一的恢复宿主。** 这是 2026-11-18 提案第一阶段的边界。它要求 CLI 用户为了 CLI 自己写出的 `stopped`、崩溃日志或未知工具结果打开另一个应用；v3 之后连普通的 CLI 会话都受影响，因此被推翻。

**恢复后直接让用户的下一条消息发出去。** 有副作用的工具结果未知时，需要先让模型只读检查当前状态，再由用户确认；否则模型可能把合成结果当作真实结果并重复操作。沿用现有的 `needsReview` 证据和只读运行约束，不降低安全要求。

**让 CLI 新会话退回 v1，绕开持久运行日志。** v3 的图片工具结果和持久运行证据对 CLI 同样必要；退回旧格式只是隐藏问题。

## Consequences

CLI TUI 对 `--resume`、`/resume` 和当前进程会话都能自给自足：自动收尾中断运行，有不确定结果时先做一次只读核对并要求显式确认，然后继续或重开。会话文件仍与 Desktop 使用同一套 v2/v3 记录和锁；Desktop 的恢复流程保留。损坏的日志不假装可恢复，headless 对需要交互核对的会话明确拒绝并指向交互式 CLI。

验证：[session-stop 测试](../../../../apps/cli/test/session-stop.test.tsx) 覆盖强杀留下的待核对会话在 CLI 内先只读核对、再按 Enter 确认继续的完整回合；`headless.test.ts` 仍钉住 headless 不越过交互核对。
