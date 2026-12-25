# Agent Note: Retry Model Requests After Reasoning Streams

Status: implemented

## Problem

推理模型（reasoning 模型）在正式给出答案正文之前，常会输出几十秒甚至更久的
推理增量。此前 `runAgent` 只要收到过 `reasoning` 增量就把 `emittedText` 置为真，
而瞬时错误与上下文超限的重试条件都要求“尚未输出任何文本”。结果是在默认不展示
推理（`showReasoning: false`）的场景下，模型还没说出任何一个答案字，一次网关
503 或思考期连接重置就直接让整次运行失败。

## Decision

`RunAgentOptions` 新增 `retryAfterReasoning`（默认 `true`）。`runAgentLoop` 跟踪
`emittedAnswerText`（非空 `text` 正文增量）与 `emittedReasoning`（reasoning 增量）：
`retryAfterReasoning` 开启时，重试只要求答案正文尚未输出，reasoning 增量不再阻止
瞬时错误退避重试（`providerRetryDelay`）或上下文超限强制压缩重试；`retryAfterReasoning: false`
时，一旦展示过 reasoning 也不重放（维持各界面原有行为）。无论哪种取值，已经输出可见
`text` 后都绝不重试。

重试发生在本轮 assistant 消息写入 `messages` 之前，失败的那次半截响应不会进入
历史，协议续传数据也不会混用（见
[reasoning continuation](../architecture/2026-11-12-reasoning-continuation-replay.md)）。
CLI TUI 与 headless 使用默认的 `true`：TUI 在 `model-attempt` 且 `attempt > 1` 时丢弃
上一次尝试未换行的 `reasoningBuffer` 尾段并清空 live reasoning/hint，已刷入 `<Static>`
的完整行保持追加不变；headless 在 `retry-wait` 时收尾 stderr 推理行避免拼接。

Desktop 显式传 `retryAfterReasoning: false`：Desktop 渲染器把 `reasoning` 增量实时追加进
已可见的推理卡片，目前没有“新一次尝试/分段重置”的渲染事件，重放会把两次思考拼进同一张
卡片，因此保留 `2026-11-18-desktop-turn-interruption-and-recovery` 中“文本或推理未输出才
重试”的既定 Desktop 契约与测试。

## Alternatives considered

**把 reasoning 增量也算作“用户已看到内容”而坚持不重试（原行为）。** 它的理由
是避免用户在 `showReasoning: true` 时看到重复或拼接的思考过程，但代价是推理阶段
所有瞬时网络错误都无法自愈，且默认关闭推理展示的用户完全看不到任何字就失败；
保护目标应该只是最终答案正文。

**重试前把上一次半截推理作为 continuation 回放给模型去续写。** 不同协议对半截
thinking/推理签名的续传支持不同，且被截断的 thinking 可能缺签名；而正常重发同一
份未改动历史请求完全不需要半截推理回放，简单且协议安全。

## Consequences

- CLI（TUI 与 headless）推理阶段的瞬时网络抖动和首次估算偏小导致的上下文超限拒绝
  更容易自愈，可见正文绝不会因为重试而重复输出。
- CLI 开启 `showReasoning` 的用户可能看到上一轮尝试已提交的完整推理行后又开始新一轮
  推理（动态尾行会被重置）；这是有意接受的小代价，换取不回退 scrollback。Desktop
  维持不重放策略；若未来给 Desktop 渲染器增加分段重置事件，可改为开启并同步 Desktop 测试。
