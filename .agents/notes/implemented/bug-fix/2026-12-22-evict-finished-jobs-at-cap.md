# Agent Note: Evict Finished Jobs at the Cap

Status: implemented

## Problem

`JobService` 记录了每个启动过的作业，终态记录留着供后续读取，注册集合上限
`MAX_JOBS = 32`。`start()` 在 `size >= MAX_JOBS` 时直接拒绝，提示
「Read or stop a job before starting another」；而唯一会删除终态记录的
`#pruneTerminal()` 只在 `#settle()` 里以 `size > MAX_JOBS` 为条件调用。由于
`start()` 在 `>=` 就拒绝，`size` 永远到不了 33，那个分支不可达。

于是同一会话累计 32 条命令后（哪怕每条都已退出、输出也读过），`start()` 永远
拒绝，而「读」不会删除记录、「stop」对已退出作业是空操作，提示里的两个办法
都腾不出名额：shell 工具在这个会话里彻底不可用。一次调试会话里的 32 条
`npm test`、`ls`、`grep` 就足够触发。

## Decision

`start()` 在达到上限时先清出名额：调用 `#pruneTerminal(MAX_JOBS - 1)` 删掉终态
记录，只有清不出空位（32 个都还在运行）才拒绝。终态记录仍按「最后读取优先
保留」排序——先删输出已读完的，再按结束时间删有未读输出的，所以未读输出只在
所有终态作业都有未读内容时才会被丢弃。拒绝提示改成「Wait for a running job to
finish or stop one」，因为它现在描述的是真实条件。

## Alternatives considered

**只清理已读完输出的终态作业，其余情况继续拒绝。** 这更保守，但会把「忘了
读输出」变成永久拒绝：`job_output` 工具之外没有任何释放入口，模型没有别的
办法腾名额，报错提示也仍然做不到。

**把上限改成只统计运行中的作业。** 这样终态记录会无限增长，`list()` 与内存
占用都没有边界；上限的本意就是给注册表一个硬顶，所以仍保留硬顶，只是允许它
淘汰终态记录。

## Consequences

一个会话里运行过的命令数量不再受 32 条限制，限制的含义回到「同时注册的作业
数」。代价是最老的那条已结束作业的输出可能在之后的一次读取里变成
`No such job`——这是硬顶下必然的丢弃，且优先丢已读过的。

验证：[jobs 测试](../../../../packages/core/test/jobs.test.ts) 里连续启动 32 个
已结束作业后仍能启动第 33 个，并断言最旧的记录被淘汰。
