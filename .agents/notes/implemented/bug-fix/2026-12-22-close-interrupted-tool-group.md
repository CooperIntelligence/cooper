# Agent Note: Close an Unfinished Tool-Call Group

Status: implemented

## Problem

一次工具轮次里，模型可以同时请求多个工具调用（例如 3 个并行读取）。循环先
把带 `toolCalls` 的 assistant 消息写进历史，再逐个追加结果。只要在这个窗口里
退出——用户按停止、分发屏障失败、消费方提前不再读取——历史就停在「assistant
发出 3 个 tool_use，只跟了 1 个 tool_result」。调用方在进程内跨轮次持有
`messages`，于是下一次请求把这份历史发给 provider 被协议拒绝，同一进程内
此后每一轮都失败。

会话加载时的 `repairEntries()` 只覆盖从磁盘恢复的会话，管不到进程内这份历史；
`d261af0` 在循环里加入会抛异常的中止检查后，这个窗口才算被走到。

## Decision

`runAgent()` 是 `runAgentLoop()` 之外的一层包装，负责一条不变量：**工具轮次
无论怎样退出，`messages` 里每个工具调用都要有结果。** 它检查 `messages` 末尾
是否停在未答完的工具组上（最后一个 assistant 消息带工具调用，其后只有 tool
消息且没覆盖全部调用），为每个未作答的调用补写一条错误结果。调用方持有历史
且展示已经发生，所以补齐而不是删除那个 assistant 轮次。

补齐的结果分两种来源：被中断的运行（`options.signal?.aborted`）写明「运行被
中断」，并发出对应 `tool-end` 事件，事件带 `recovery: "not-started"`，与加载
期修复给「从未开始」的调用所打的标记一致，`recordEvent()` 照常把它写进会话
文件；其他失败只补历史、不发事件，写明「运行在开始前失败」。

`finally` 里也调用同一补齐逻辑，覆盖消费方用 `return()` 提前关闭生成器的情况。
非中止失败不写日志行是有意的：持久化或分发屏障（`beforeTool`）失败时，那条
路径的工具结果从未可记录，会话层在加载期把缺失结果合成补齐并判成
`unconfirmed`（不再因此要求强制审查回合，见
[前缀截断与合成补齐](../simplification/2026-12-28-prefix-truncate-and-synthetic-tool-results.md)）。

## Alternatives considered

**只在中断时补齐。** 这是最初的最小修复，但把不变量绑在一种退出原因上：分发
屏障失败、工具外的意外异常、消费方提前关闭生成器仍会留下半截工具组，CLI 的
进程内历史下一轮照样 400。

**在中止时删掉整个工具组。** 这样历史同样可回放，但用户已经在屏幕上看到
assistant 文本和部分工具行；删掉会让可见记录与模型历史分叉，且会话文件是
只追加的，磁盘记录无法回退。补写结果保持了展示与历史的对应。

**把补齐放进 `runAgentLoop()` 的循环内部。** 循环里的 `finally` 不能在被
`return()` 关闭时发出事件，也无法区分「中断」和「失败」两种措辞；放在包装层
才能同时看到退出原因和最终的历史状态。

**在 `prepareContext()` 发送前统一修复。** 这样也能挡住坏组，但修复发生在
provider 边界而不是产生缺陷的边界，而且只有运行时能说清哪些调用没跑、为什么。

## Consequences

未执行的调用以模型可见的「未执行」结果留在历史中，模型下一轮能看到它们没有
跑。被中断的运行把补齐结果作为正常事件落盘；失败的运行把补齐结果留给会话层
在写前恢复时按证据标记（`not-started` 或 `unconfirmed`）固定下来，而非删除整组
或阻塞会话。被中断时 `runAgent()` 会先发出这些 `tool-end` 事件再原样抛出中止错误。
加载期与磁盘重读的统一规则见 [前缀截断与合成补齐](../simplification/2026-12-28-prefix-truncate-and-synthetic-tool-results.md)。

验证：[agent 测试](../../../../packages/core/test/agent.test.ts) 覆盖中断与
分发失败两条退出路径；桌面端停止与分发屏障的既有约定见
[runtime 测试](../../../../apps/desktop/test/runtime.test.ts) 与
[headless 测试](../../../../apps/cli/test/headless.test.ts)。
