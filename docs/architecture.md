# 架构总览

[源码文档](README.md)

这一页面向改动代码的读者：包边界、一次请求的完整路径、Agent 循环的事件契约，以及系统提示的组装规则。参数、命令和配置的用法见 [使用参考](../USAGE.md)。

## 包边界

Cooper 使用 npm workspaces。

- [`apps/cli`](../apps/cli/package.json) 负责命令行启动、参数解析、Ink/React 渲染、审批交互与退出码。
- [`apps/desktop`](../apps/desktop/package.json) 负责 Electron 窗口、桌面交互和进程间通信。
- [`packages/host`](../packages/host/src/index.ts) 提供两端共用的配置、Provider 工厂、工具装配、系统提示和模型切换校验。
- [`packages/core`](../packages/core/src/index.ts) 是内核：Provider、Agent 循环、工具、权限、上下文与会话。

内核不 import Ink/React，不写 stdout，也不读 stdin；一切对外可见的状态都以 [`AgentEvent`](../packages/core/src/agent.ts) 从 `runAgent()` 流出，由宿主决定如何渲染和持久化。相对导入统一使用 `.js` 扩展名（NodeNext 解析）。Electron 渲染器按浏览器 iife 打包，运行时代码只能引用 `@cooper/core` 的纯 `import type`（会被擦除）或 browser-safe 子路径（`@cooper/core/model-selection`、`@cooper/host/commands`），不得从 `@cooper/core` 根 barrel 导入常量值；`npm run build --workspace @cooper/desktop` 会在把 Node 模块打进渲染器包时直接报错。

## CLI 启动与请求流程

1. [入口](../apps/cli/src/index.tsx) 调用 [`parseArgs()`](../apps/cli/src/args.ts)，再解析工作区目录并 `process.chdir()`，使工具、子进程与会话共享同一根目录。`--sessions` 在读取配置之前就能列出会话并退出。
2. [`loadConfig()`](../packages/host/src/config.ts) 读取 `~/.cooper/config.json`。缺少必填的连接字段时，只有「交互式 TUI 且 stdin/stdout 都是 TTY」才进入[首次引导](../apps/cli/src/onboarding.tsx)，其余情况直接报错退出。
3. 入口加载项目指令、按需恢复会话、确定生效的模型档位与权限模式（[`resolveStartupMode()`](../apps/cli/src/args.ts)：`--mode` > `config.json` 的 `mode` > `ask`；会话不恢复模式），创建会话写入器、Provider，发现 Skills，并[装配内置工具与 MCP 工具](../packages/host/src/mcp.ts)。退出或中断时统一关闭 MCP 客户端与子进程。
4. [TUI](../apps/cli/src/app.tsx) 与[无头宿主](../apps/cli/src/headless.ts)各自构建消息历史：系统提示 + 恢复的历史 + 最新的模式通知 + 用户提示，再把 Provider、工具、消息、工作区根目录、模式、规则与取消信号交给 `runAgent()`。
5. [Agent 循环](../packages/core/src/agent.ts)每轮先准备上下文，调用 `Provider.stream()`，把文本与推理增量转成事件；收到完成事件后追加一条 assistant 消息（协议续传数据随消息保存）。
6. 模型请求工具时，循环解析并用 zod 校验输入、执行[权限决策](tools-and-permissions.md)，再按调用 ID 追加工具结果并请模型继续。未知工具、无效参数、权限拒绝都会以错误结果回给模型，而不是中断循环；模型不再请求工具时结束，默认最多 25 个模型轮次。
7. 宿主消费事件完成渲染、审批与持久化。中断沿同一个 `AbortSignal` 传给模型请求与支持取消的工具，包括 `shell`、MCP 和网页抓取。

若端点以「上下文过长」拒绝请求，且本轮尚未向用户输出任何文本，循环会把上一次的估算减半作为新预算强制压缩，并至多重试一次；无法压缩时原样抛出错误。

## Desktop 启动与请求流程

[Electron 主进程](../apps/desktop/src/main.ts)打开本地页面和原生目录选择器，会话、Provider、工具权限及审批复查由[主进程运行时](../apps/desktop/src/runtime.ts)管理。`sandbox` 与 `contextIsolation` 都启用，[预加载脚本](../apps/desktop/src/preload.ts)暴露固定的 IPC 操作。发送给渲染器的数据包括可见对话、工具结果、审批内容与状态。Provider 配置、协议续传数据和审批回调保留在主进程中。

选中的目录作为配置装配、工具和会话的工作区根路径。同一安装渠道的 Desktop 与 CLI 读取相同的配置和 JSONL 会话。Desktop 的审批界面提供本次允许、本会话允许和拒绝。会话授权只保存在内存中，新建或恢复对话时清空。Desktop 支持在空闲时切换 `plan`、`ask`、`acceptEdits` 和 `auto`；`auto` 由独立 reviewer 审核，所有平台都可用。模式通知与 `modelSelection` 经会话写入器落盘并按原顺序恢复；模式取值本身不从会话文件恢复，同一窗口内切换会话、`/clear` 和新对话保持窗口当前模式，窗口首次建对话取 `config.defaultMode ?? "ask"`。恢复或切档/改模型超预算时主进程弹原生确认框，确认后压缩并写入 `model-switch` checkpoint 才提交，取消则原对话与模型不变；切档可用输入框旁下拉或 `/fast`、`/pro`（旧 `/sera` 等命令返回迁移提示）。审批面板对 `previewChanged` 重新询问给出提示，“本会话允许”需二次确认且仅在契约允许时显示，顶部可查看与清空内存会话授权；权限规则加载产生的 warnings 显示在输入框上方警示区并进入 `/status`。实时压缩会作为事件推给界面，历史中的摘要/截断占位显示为可折叠提示而非用户消息。运行中输入框可预写下一条草稿（不会自动发送，也不会在回合结束被覆盖）。对话过程采用紧凑无框单行时间线：连续的 `Think` 思考预览行、工具摘要行和压缩提示收进可折叠分组，点击单条才展开完整命令/工具输出或推理全文；实时增量当次显示，完整 assistant 回合的展示推理持久化为 `displayReasoning`（绝不发给 provider），恢复历史按原位置交错重建 `Think` 行与工具过程行，绝不从 continuation 提取展示文本。侧栏不显示只有文件头/通知的 `(no messages)` 空会话壳。中断/损坏尾部恢复由 Core 纯只读 `loadSession` 与持锁写前 `writer.recover()`（`.bak` 备份后物理截断 + 补齐合成工具结果，无强制只读核对回合）处理，界面在 `#recovery-banner` 给出非阻塞提示；详见 [上下文与会话](context-and-sessions.md)。 [内部安装渠道](cli.md#windows-内部构建)

## 事件契约

[`AgentEvent`](../packages/core/src/agent.ts) 是宿主与内核之间唯一的接口：

| 事件 | 含义 | 去向 |
| --- | --- | --- |
| `turn-start` | 一轮模型请求开始 | 宿主用于状态显示 |
| `model-attempt` | 一次真正发给模型的 attempt（含重试） | 运行账本；不计入会话 |
| `text-delta` | 回答文本增量 | 实时渲染，不单独落会话 |
| `reasoning-delta` | 展示用推理增量 | 当轮实时显示；不单独落会话，完成后汇总进 `assistant-done.displayReasoning` |
| `assistant-done` | 一条完整 assistant 消息（含工具调用、用量、完成原因、耗时、首 token 延迟、attempt、续传数据，以及成功 attempt 的展示推理 `displayReasoning`） | 落会话（`displayReasoning` 仅供 UI 回放，不进 wire）；运行账本记录 usage |
| `tool-start` / `tool-end` | 工具开始与结果（含耗时、动作类型、是否可变、审批等待、是否拒绝/出错） | `tool-end` 落会话 |
| `tool-approval` | 审批结果：`allow` / `allow-session` / `deny` | 宿主状态显示并进入运行账本；不落会话 |
| `context-compacted` | 一次提交的 `prepareContext` 最多发一个聚合事件；附整轮前后估算、代表 `action`、`actions` 动作列表（若有）与摘要请求 usage（若有） | 每个事件写一份最终 checkpoint 快照；自动压缩的界面提示随事件每轮一次（手动 `/compact` 保留分步 `notice` 提示，但也只写 1 份 checkpoint） |
| `max-turns` | 达到轮次上限仍未结束 | 宿主据此返回失败 |

显示用推理与协议续传是两类数据：前者仅供界面展示（实时增量当次渲染，完整回合的文本作为 `displayReasoning` 随消息持久化供恢复转录回放，适配器不在 wire 请求中发送它），后者是下次请求必须按归属校验后原样重放的协议数据，规则见 [模型协议与档位](providers.md) 与 [硬规则 15/16](../AGENTS.md)。用量与时间指标由 [`RunMetricsCollector`](../packages/core/src/metrics.ts) 折叠为不可变的 run 账本，CLI 负责写文件或 JSONL；定义见 [运行指标](run-metrics.md)。

## 系统提示与运行时消息

[系统提示生成器](../packages/host/src/system-prompt.ts)由各宿主共用，只描述进程级事实（是否有审批者），不从当前模式取文案。`interactive` 对进程固定，因此这段文字不会随模式变化。

顺序是：身份与工作区 → 权限语义 → 工作偏好 → Skill 目录（每条含名称与描述，共用 16,000 字符预算）→ 项目指令。权限规则永远在项目指令之前，项目指令可以约定工作方式，但不能覆盖权限。

[指令加载器](../packages/core/src/instructions.ts)从 `~/.cooper` 和工作区根目录各选一个文件，优先 `COOPER.md`，其次 `AGENTS.md`；个人指令在前、项目指令在后，两份正文共用 32,000 字符预算，超出部分截断并标记。

当前权限模式放在 `runtime: "permission-mode"` 的 [`<cooper-runtime>` 消息](../packages/core/src/runtime-notice.ts)中，按用户角色追加。切换模式只追加新通知，不改写系统提示和更早的消息，从而保持已发送的前缀稳定（前缀缓存友好）；压缩会重新附加最新通知，使模式始终对模型可见。通知只负责让模型知道该怎么做，真正的授权仍由 `decide()`、规则与模式决定。

## 本地开发

```bash
npm install
npm run dev              # 启动 TUI
npm run typecheck
npm test
```

测试位于 [Core](../packages/core/test)、[CLI](../apps/cli/test) 与 [Desktop](../apps/desktop/test)。[构建脚本](../scripts/build.mjs)把 CLI 打包到 `apps/cli/dist/cooper.mjs`，npm 包通过该文件提供 `cooper` 命令。
