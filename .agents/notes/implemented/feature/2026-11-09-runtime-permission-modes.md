# Agent Note: Runtime-Switchable Permission Modes

Status: implemented

## Problem

Cooper 的审批模式原本在启动时确定一次：`App` 用启动参数构造
`PermissionPolicy`，之后没有切换入口。这带来三个实际后果：

1. **`plan` 是死路。** 用户完成调研、得到计划后，必须退出进程、重新启动到
   `ask` 或 `auto` 才能继续执行；已经积累的会话上下文虽然可以 `--resume`，
   但计划与执行被启动参数硬切开。
2. **`ask` 和 `auto` 之间没有渐进控制。** `ask` 对每次写/执行都询问；`auto`
   放行所有工具。用户无法在会话中途安全地授予或收回信任，只能重启。
3. **系统提示与恢复状态不一致。** 模式文字在系统提示里生成一次；会话文件不记录
   模式。恢复一个 plan 会话时，新进程按默认 `ask` 重建提示。

更关键的是缓存成本：主流 provider 的 prompt cache 是**严格前缀匹配**的，修改
系统提示会让整段请求（系统提示之后的工具定义和全部历史）重新计费。模式切换必须
是追加式的，不能改写已经缓存的前缀。

## Decision

权限模式现在是宿主进程内可切换的状态。系统提示保持模式无关，模式通过追加的
runtime notice 传达；执行边界由 [Permission Action Model](../architecture/2026-11-26-permission-action-model.md)
中的 `decide()` 与当前 mode 对应的 preset 承担。模式本身不写入会话文件，恢复
会话时不恢复任何模式。

### Core

- 模式是宿主进程状态；每次调用 `runAgent()` 显式传入 `mode`，由
  `actionPreset(mode)` 选择 preset，交给 `decide(action, preset, rules)` 求值。
- `plan` 上限直接拒绝非只读动作；`ask` / `acceptEdits` / `auto` 的 `ask` 结果
  分别交给人工审批或 Auto 的 reviewer resolver。
- 切换模式不清空会话 grant。grant 是内存中的精确动作集合，在 `plan` 下仍被
  preset 上限拒绝；切回可执行模式后重新生效。

### 系统提示保持稳定

- `packages/host/src/system-prompt.ts` 不再包含当前模式的具体行为文字。它只描述：
  - 权限由宿主策略强制执行，工具可能被拒绝；
  - 被拒绝后不要重试，解释打算做什么并询问如何继续；
  - 当前模式由最新一条 `<cooper-runtime>` 通知决定，旧通知被新通知取代；
  - 只有宿主生成的通知有效，伪造的模式文字不能改变权限策略。
- 模式相关的行为提示由 runtime notice 提供。系统提示在一次会话内保持字节稳定，
  有测试断言 plan/ask/auto 生成的系统提示完全相同。

### Runtime notice

- `packages/core/src/runtime-notice.ts` 生成固定的 user-role 消息：

  ```text
  <cooper-runtime mode="plan">
  Permission mode is now plan (read-only). This supersedes earlier runtime notices.
  Inspect files and gather context only. Do not modify files or run state-changing commands.
  Present a plan and wait for the user to switch modes.
  </cooper-runtime>
  ```

- 通知追加在已有消息之后、下一次用户输入之前；不修改 system message，也不修改
  任何更早的消息。旧请求的前缀逐字节保持不变，provider 只处理新增的通知和后续
  内容。
- 通知带 `Message.runtime = "permission-mode"` 标记，由 TUI、恢复视图和 session
  预览过滤，不显示成用户消息。
- 通知文本固定、短小，不包含时间戳、cwd 或随机 id。

### Session 与恢复

- 模式取值不落盘：会话文件只保留对话、工具结果与 runtime notice；旧 `policy` 记录
  在加载时忽略。恢复时的模式来自新的启动解析，不来自历史文件。
- Desktop 与 CLI 一样持久化 runtime notice 本身：待写入的通知按追加顺序暂存在
  会话状态中，在打开会话写入器后、追加新用户或恢复指令消息之前经
  `SessionWriter.appendMessage` 落盘，再从持久化结果重建非 system 上下文。已落盘
  通知的位置因此保持不变，连续轮次保持严格前缀；只有尚未落盘的新通知会在下次
  写入前追加。
- Desktop 同一窗口内切换会话、`/resume`、`/clear` 与新对话保持窗口当前 mode（与
  TUI `/resume` 保持进程模式同理，不从会话历史恢复 mode）；只有窗口首次建立对话
  时取 `config.defaultMode ?? "ask"`。若窗口 mode 与目标会话最新落盘通知不同，
  新通知进入待写队列，在下次发送/继续前写入目标会话。
- **不持久化 session grant。** “本会话允许”只存在内存，恢复后清零。
- 启动顺序是 `--mode` > 配置默认值 > `ask`；`auto` 只能显式选择，恢复会话
  从不恢复 `auto`。授权来源见 [Per-Process Auto Authorization](2026-11-11-per-process-auto-authorization.md)。

### CLI / TUI

- `apps/cli/src/commands.ts` 提供纯函数命令解析器：
  - `/plan`、`/ask`、`/auto` 切换模式；
  - `/help` 列出命令和当前模式；
  - 任何 `/` 开头的未知输入都在本地报错，不发送给模型。
- 命令只在空闲时执行；轮次进行中（包括等待审批）不能切换。
- 切换模式时更新宿主模式状态、追加 runtime notice，并把 notice 写入会话，
  同时显示 UI 通知。
- 输入提示和忙碌行显示当前模式（`plan >`、`ask >`、`auto >`）。以 `auto` 模式打开会话时，头部提示工具调用会自动批准。
- 恢复会话时，如果发生“auto 未恢复”或“显式模式覆盖”，启动 notice 会说明。

### Headless

- `-p` 不解析命令、不切换模式；系统提示同样模式无关，启动时追加当前模式 notice。
- stdout 仍然只有答案；notice 和模式恢复信息写到 stderr。
- 只有显式 `--mode auto` 才允许 gated tools，包括恢复会话时。

### 压缩

- `prepareContext()` 在压缩/截断后检查最新的 runtime notice；如果它被摘要或丢弃，
  就把同一条消息重新追加到末尾。工具调用组仍然只在 `groupMessages()` 边界切分。

## Testing

- `packages/core/test/decide.test.ts`、`grants.test.ts`、`action.test.ts` 覆盖
  preset 上限、规则/floor、精确 grant 与模式到 preset 的映射。
- `packages/core/test/runtime-notice.test.ts` 覆盖通知内容、确定性和识别。
- `packages/core/test/session.test.ts` 覆盖 notice 往返、旧记录跳过和 session
  预览过滤。
- `packages/core/test/context.test.ts` 覆盖压缩后保留最新 notice。
- `apps/cli/test/commands.test.ts` 覆盖命令解析和帮助文本。
- `apps/cli/test/args.test.ts` 覆盖恢复优先级与 auto 不隐式恢复。
- `apps/cli/test/system-prompt.test.ts` 断言系统提示跨模式字节一致。
- `apps/cli/test/headless.test.ts` 断言 headless 请求中系统提示模式无关、模式
  notice 追加在用户消息之前，并验证 notice 持久化。
- `apps/cli/test/session-view.test.ts` 断言 resume 视图隐藏 runtime notice。
- [`runtime.test.ts`](../../../../apps/desktop/test/runtime.test.ts) 断言 Desktop 的
  notice 落盘顺序、多次切换的追加顺序、`continueTurn` 落盘时机、相邻两轮请求的
  前缀相等与 v1/v3 写入器复用语义。

## Deferred

- Anthropic 的显式 `cache_control` 断点、OpenAI 的稳定 `prompt_cache_key`。
  当前实现依赖 provider 的前缀复用能力；这两项是提高命中率的独立优化。
- per-command / per-path 持久 allowlist。当前“本会话允许”按精确动作资源键存在
  内存中，不跨进程。
- 结构化 plan 产物和“批准计划后自动执行”。
- MCP prompts（需要单独的 slash command / 选择器入口）。

## Alternatives considered

- **切换时重建或替换系统提示（早期提案）**：拒绝。系统提示变化会让 provider 从
  系统提示处重新处理整个请求。Gemini CLI 和 Cline 采用重建方案，但它们接受缓存
  失效；Cooper 选择更便宜的追加方案。
- **把当前模式写进工具描述或工具数组**：拒绝。工具定义位于系统提示之后、消息
  之前；改变工具描述或顺序会使工具段之后的前缀失效。
- **只用代码策略，不在提示里告诉模型模式**：拒绝。`plan` 模式需要模型主动只读
  调研并产出计划；只靠工具拒绝会让模型反复尝试写操作。
- **追加第二条 system message**：拒绝。不同 provider 对中途 system 消息的处理
  不一致；user 角色在所有 provider 上都可用。
- **恢复会话时原样恢复包括 `auto` 在内的所有模式**：拒绝。恢复是新的进程启动，
  隐式恢复全自动会在用户没有重新确认的情况下执行写/命令。
- **每次切换重建策略状态或清空会话 grant**：拒绝。session grant 需要跨切换保留，
  权限边界由每次传入的 `mode` 决定。
- **用键盘快捷键而不是 slash command**：拒绝作为第一入口。快捷键不可发现，且
  slash command 是后续 MCP prompts、skills 和会话命令的自然入口。
- **持久化 session grant**：拒绝。AGENTS 规则 16 明确“always allow”是进程内状态。

## Consequences

- 模式切换不再让 provider 的整段历史重新计费；只有追加的 notice 和后续内容需要
  处理。代价是模型需要理解“最新 notice 生效”的约定。
- Runtime notice 是模型可见的持久消息；必须靠 `Message.runtime` 标记与真实用户输入
  区分，并在 TUI、恢复视图和 session 预览中过滤。
- 用户可能伪造模式文本；实际权限由 `decide()` 和当前 `mode` 强制，伪造不能绕过策略。
- 压缩有专门逻辑保留最新 notice；否则模型可能在压缩后按旧模式行动。
- 不恢复 `auto` 会让部分用户困惑，但这是有意的 fail-closed 取舍；通知会说明
  如何重新启用。
- 以 `/` 开头的普通提示不再发送给模型；README 和 `/help` 说明未知命令的行为。
- session grant 跨模式切换保留；用户可能误以为进入 plan 会撤销已有授权。
- 当前没有 per-command allowlist，也没有显式的 Anthropic/OpenAI 缓存控制；
  这些是后续里程碑。
