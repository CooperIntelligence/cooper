# 运行指标与考试接入

[源码文档](README.md)

这一页定义 Cooper 一次 `run` 的机器可读账本，供考试机、评测脚本和外部观察者读取。它描述的是**运行数据契约**，不是终端界面；TUI 的 `/metrics` 只是同一份数据的摘要。

## 运行与账本

- **session**：持久对话档案。一个 session 可以包含多次 run，`--resume` 恢复的是 session。
- **run**：一次 `runAgent()` 执行，从收到提交到完成、失败、停止或达到轮次上限。一个 run 只属于一个 session。
- **request**：一次真正发给模型服务的调用。重试会产生多个 `model-attempt`，但只有成功的 attempt 产生一条 `request.completed`。
- **tool call**：一次工具执行。审批等待与工具执行是两个不同的时间片。

## 命令

```bash
# 机器可读的最终结果 + 完整 JSONL 账本
cooper -p "fix the failing test" \
  --output-format json \
  --metrics-out run.jsonl

# 边运行边输出 JSONL；最后一行是带 answer 的 run.finished
cooper -p "fix the failing test" --output-format stream-json
```

`--json` 是 `--output-format json` 的简写。只有 `-p` 模式支持这些参数；TUI 用 `/metrics` 查看最近一次 run。

### stdout 契约

| 模式 | stdout | 说明 |
| --- | --- | --- |
| `text`（默认） | 只有模型回答 | 保持既有脚本兼容；进度与诊断走 stderr |
| `json` | 一条 `run.finished` JSON | 额外带 `answer` 字段；完整账本仍写 `--metrics-out` |
| `stream-json` | 每行一条账本记录 | 最后一条是带 `answer` 的 `run.finished` |

启动阶段校验失败（Skill 解析失败 `reason="skill-error"`、权限规则非法 `reason="permission-rules"`、恢复预算超限 `reason="resume-budget"`、显式 `--metrics-out` 打开失败 `reason="metrics-out"`）同样以退出码 `1` 结束，并在 stdout 输出带 `answer: ""` 的 `run.finished`（`status: "failed"`），不发模型请求。前三种失败已完成账本初始化，因此 `stream-json` 和 `--metrics-out` 账本都含完整的 `run.started` 与 `run.finished`；`--metrics-out` 打开失败时该文件无法写入，`stream-json` 的 stdout 只含这一条 `run.finished`。默认 `text` 模式启动失败时 stdout 仍为空。

`--metrics-out` 写的是 JSONL：每条记录一行，`run.finished` 是最后一条。stdout 和文件都不包含提示词、工具输入、文件内容或模型推理正文。

## 记录序列

一次正常 run 的顺序：

```text
run.started
turn.started
request.started          # 每个 attempt 一条
request.completed        # 只有成功的 attempt 一条
tool.started             # 按需
reviewer.completed       # 按需；Auto 的每次 reviewer 调用
approval.completed       # 按需；只记录结果，不记录授权
tool.completed
context.compacted        # 按需
...
run.finished
```

`request.retry` 出现在可重试的失败之后、下一次 `request.started` 之前。`context.compacted` 是独立事务，不计入 `request` 或 `tool`。`reviewer.completed` 是审批等待期间发生的模型调用，独立记录，不计入 `requests`。

## 字段语义

### run.started

```json
{
  "schemaVersion": 1,
  "type": "run.started",
  "runId": "...",
  "sessionId": "...",
  "at": "2026-12-05T04:00:00.000Z",
  "model": "deepseek-chat",
  "protocol": "openai-chat",
  "mode": "auto",
  "cooperVersion": "0.2.0-alpha.1",
  "workspace": "D:\\work\\repo",
  "contextWindow": 200000,
  "resumed": false
}
```

`sessionId` 在 `--no-session` 下为 `null`；此时 `runId` 仍唯一。`workspace` 是绝对路径；如果账本要跨机器共享，使用前应脱敏。

### request.completed

```json
{
  "schemaVersion": 1,
  "type": "request.completed",
  "runId": "...",
  "at": "...",
  "turn": 2,
  "attempt": 1,
  "finishReason": "stop",
  "durationMs": 1840,
  "ttftMs": 320,
  "usage": {
    "inputTokens": 1200,
    "cacheReadTokens": 4800,
    "cacheWriteTokens": 600,
    "outputTokens": 240,
    "reasoningTokens": 80,
    "totalTokens": 6840
  },
  "tokens": {
    "inputTokens": 1200,
    "cacheReadTokens": 4800,
    "cacheWriteTokens": 600,
    "outputTokens": 240,
    "reasoningTokens": 80,
    "promptTokens": 6600,
    "totalTokens": 6840
  }
}
```

`usage` 是 provider 报告值的规范化副本；`tokens` 是账本自己的互斥分桶。两者都不存在的字段不会伪造。

### 互斥 token 桶

```text
promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens
totalTokens  = promptTokens + outputTokens
cacheHitRate = cacheReadTokens / promptTokens
```

- `inputTokens` 是**未命中缓存**的输入，不是总 prompt。
- `cacheWriteTokens` 是写入缓存的 token，不是输出。
- `reasoningTokens` 已包含在 `outputTokens` 中，**不能再次相加**。
- `cacheHitRate` 在 `promptTokens === 0` 时为 `null`。

`run.finished.tokens` 是整次 run 的模型用量：主循环请求、compaction 摘要和 Auto reviewer 调用都计入；`requestDetails` 仍只列主循环请求，reviewer 的逐条明细在 `reviewDetails`。

### 失败与重试

- `modelAttempts`：实际发起的模型 attempt 总数。
- `requests`：成功拿到完成响应的请求数。
- `retries = max(0, modelAttempts - requests)`。
- 失败 attempt 可能没有 usage；账本不会把未知 token 当成 0 来掩盖缺失。

### 时间

| 字段 | 含义 |
| --- | --- |
| `timing.ttftMs` | 各请求首 token 延迟之和 |
| `timing.ttftSamples` | 报告了首 token 的请求数 |
| `timing.modelMs` | 主循环成功请求与 reviewer 调用从发出到完成的墙钟时间之和 |
| `timing.toolMs` | 已执行工具的耗时之和；被拒绝的调用不计入 |
| `timing.approvalWaitMs` | 等待人或 reviewer 决策的时间之和 |
| `timing.reviewerMs` | 其中花在 reviewer 模型调用上的时间；同时是 `modelMs` 的子集 |
| `timing.wallMs` | 整个 run 的墙钟时间，包含调度、审批与重试等待 |
| `timing.outputTokensPerSecond` | `outputTokens / (modelMs / 1000)`，没有模型时间时为 `null` |

平均首 token 延迟由消费者计算：`ttftMs / ttftSamples`。

### 工具与审批

`tool.completed` 包含：

- `actionKind`：`fs.read`、`fs.write`、`exec`、`net`、`mcp`、`skill.read`、`mcp.read` 之一，或 `null`。
- `mutable`：工具是否具备改变状态的能力。
- `durationMs`：该次 `tool-end` 记录的耗时；被拒绝的调用也可能包含策略判断时间。
- `approvalWaitMs`：等待审批的时间，单独统计。
- `status`：`ok`、`error` 或 `denied`。
- `approval`：`not-required`、`allow`、`allow-session`、`deny` 或 `grant`。
- `outputChars`：工具结果字符数，不记录正文。

`approval.completed` 只记录决策结果与 reviewer 理由摘要；session grant 本身仍然只存在于内存中，不写入账本，也不参与恢复。

### Auto reviewer

`reviewer.completed` 每次 reviewer 模型调用一条，包括预览变化后的重审。字段：

- `callId`、`name`：被审的工具调用与工具名；
- `decision`：reviewer 的原始结论 `allow` / `deny` / `ask`；
- `model`、`durationMs`、`usage`、`tokens`：这次 review 调用的模型与用量。

`run.finished.reviewer` 汇总 `calls`、`allow`、`deny`、`ask`、`usageCalls`、`durationMs`、`tokens`；`reviewDetails` 逐条列出。`decision=ask` 是 reviewer 的“无法判断”，执行层仍按 `deny` 处理，`reviewer.ask` 单独计数。

reviewer 的 token 计入 `run.finished.tokens`，reviewer 的耗时计入 `timing.modelMs`；`timing.reviewerMs` 是 `modelMs` 和 `approvalWaitMs` 的子集，不要再次相加。`requests`、`modelAttempts` 和 `requestDetails` 仍只覆盖主循环，因此 `requests` 可能小于实际模型调用数。

### 压缩

`context.compacted` 对应**一轮已提交的 `prepareContext` 压缩**（`runAgent` 每次提交的压缩最多发一个聚合 `context-compacted` 事件，不再按内部 `prune`/`summarize`/`truncate` 动作逐个发事件），因此 `run.finished.compactions` 与 `compactionDetails` 按压缩轮次计数、同一轮不会重复计数也不会漏掉阶段边界（溢出强制重试作为独立阶段另计一轮）。记录含 `action`、`before`、`after`、`saved` 以及可选 `actions`（该轮提交的步骤类型列表，如 `["prune","summarize"]`）：`before`/`after` 取本轮首动作前与末动作后的估算，`saved = max(0, before - after)` 是整轮净缩减（不再重复累加重叠步骤）；`action` 在本轮有摘要时取 `"summarize"`、否则取最后一个提交动作。摘要调用成功且形成压缩动作时，`model`（实际摘要模型 ID，可选）、`usage` 与 `tokens` 会附在该记录与 `compactionDetails` 项上，`usage` 只计一次并计入 `run.finished.tokens`（单调用报告 `cost` 时同样只附该摘要的 `cost`，`/metrics` 按 `action === "summarize"` 统计摘要调用数仍与 `cost` 条目一一对应）；摘要失败或被回滚时不会伪造 usage。`requestDetails` 仍只列普通模型轮次，因此 `requests` 可能小于实际发生的摘要调用数。交互式会话的首条标题生成在 run 之外异步执行，不计入任何 run 账本，其 `usage`/`cost` 记录在对应的 `<id>.title.json` sidecar 中（见 [上下文与会话](context-and-sessions.md#会话标题-sidecaridtitlejson)）。

schema 的 `$defs.compaction` 保持 `additionalProperties: false`，完整声明字段集合（也是 `compactionDetails` 项与 `context.compacted` 记录去掉信封字段 `schemaVersion`/`runId`/`type` 后的全部字段）为：`at`、`action`、`actions`、`before`、`after`、`saved`、`model`、`usage`、`tokens`、`cost`。其中 `actions` 是**字符串枚举数组**（元素只取 `"prune"`、`"summarize"`、`"truncate"`，不是对象数组）；`model` 为字符串；`cost` 为严格对象 `{ amount: number, unit: string | null, source: string }`（`unit` 未声明单位时为 `null`，`cost` 自身的 `additionalProperties` 也为 `false`）；`usage` 为对象，`tokens` 引用 `$defs/tokens`。`packages/core/test/run-metrics-schema.test.ts` 用真实 `RunMetricsCollector` 输出断言这些声明不漂移。

### run.finished

`run.finished` 是最终汇总，关键字段：

```text
status, reason, exitCode
turns, modelAttempts, requests, retries
toolCalls, toolErrors, toolDenied, approvals, compactions
tokens, cacheHitRate, timing
reviewer, reviewDetails
toolBreakdown, requestDetails, toolDetails, compactionDetails
```

`toolErrors` counts actual execution failures (`status=error`); a denied call increments `toolDenied` only, not `toolErrors`.

`status`：

- `completed`：正常结束；`exitCode` 可能是 `0` 或 `2`（有工具被拒绝）。
- `failed`：provider、工具或存储失败。
- `stopped`：用户中断；`exitCode` 为 `130`。
- `limit-reached`：达到 `maxTurns`；`exitCode` 为 `1`。

`reason` 是稳定的短字符串，例如 `provider-error`、`tool-error`、`storage-error`、`user-stop`、`limit-reached`。消费者应以 `status` 和 `exitCode` 为准，`reason` 用于诊断。

## 失败与崩溃

- 正常完成、provider 失败、工具失败、SIGINT、轮次上限，以及启动阶段校验失败（Skill 解析、权限规则、恢复预算、`--metrics-out` 打开失败）都会向 `json` / `stream-json` 的 stdout 写 `run.finished`。
- 进程被强杀或崩溃时，账本可能停在最后一条已写记录，没有 `run.finished`；消费者必须把缺失终态当成不完整 run，而不是成功。
- `--metrics-out` 打开失败会让本次运行以退出码 `1` 结束，不会静默地只跑任务不记账；因为目标文件无法写入，它只向 stdout（`json` / `stream-json`）输出终态，不伪造 `--metrics-out` 文件。

## 版本与兼容

- 每条记录都带 `schemaVersion: 1`；`run.finished` 是版本化契约的根。最终对象可用 [`run-metrics.schema.json`](run-metrics.schema.json) 校验。
- 新增可选字段不升版本；删除字段、改变字段含义或改变 token 分桶规则必须升版本。
- 消费者应忽略未知字段，不能依赖对象键顺序。

## 隐私边界

账本默认不包含：

- 用户提示词、assistant 正文、reasoning 正文；
- 工具输入参数、工具输出正文、文件内容；
- API key、MCP 凭据、审批 grant。

它包含工作区绝对路径、模型 ID、工具名、session/run ID 和计数。共享账本前应确认路径与工具名是否可以公开。

相关测试：[核心指标](../packages/core/test/metrics.test.ts)、[无头输出](../apps/cli/test/headless.test.ts)、[命令格式](../apps/cli/test/commands.test.ts)。
