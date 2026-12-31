# Agent Note: 基础斜杠命令框架与首批 TUI 命令

Status: implemented

## Problem

TUI 只有 4 个写死的斜杠命令（`/help` `/plan` `/ask` `/auto`）：命令名硬编码在 `Set` 里，`/help` 文案手写，`app.tsx` 用 `if/switch` 分发。每加一个命令要改三处，且没有为用户自定义命令、MCP prompts 桥接留出结构。

用户还缺少一批基础运维命令：开新对话、手动压缩上下文、查看已存会话、查看 MCP 与工具清单、退出。

## Decision

### 注册表作为唯一事实来源

`@cooper/host/commands` 提供浏览器可用的内置命令注册表和纯解析、补全函数。`CommandSpec` 含英文回退 `description` 以及可选 `descriptionKey`/`descriptionParams`，界面通过 `commandDescription(spec, t)` 在渲染时解析本地化描述，`parseCommand`/`filterCommands`/`completeCommand` 不依赖语言。CLI 在 `apps/cli/src/commands.ts` 追加模型档位命令并保留终端格式化，执行入口位于 `app.tsx`。Desktop 用同一份元数据为已接入的命令生成帮助和补全，主进程分流提交。 [Desktop 宿主](../architecture/2026-11-17-electron-desktop-host.md)

### 首批命令

| 命令 | 别名 | 行为 |
|---|---|---|
| `/clear` | `/new`、`/reset` | 开启空上下文的新对话 |
| `/compact` | — | 估计 token；低于摘要阈值则提示，否则 `prepareContext({ force: true })` 并按事件追加 checkpoint |
| `/sessions` | — | 列出本工作区已保存会话 |
| `/resume <id>` | — | 切换到已保存会话（唯一 id 前缀可命中）；**保持当前进程模式** |
| `/mcp` | — | 显示 MCP 服务器连接状态与工具数 |
| `/tools` | — | 列出工具及 `read`/`write`/`execute` 能力 |
| `/exit` | — | 退出 TUI |

`/help` 与三个模式命令保留，help 文案由注册表生成。

### `/clear` 语义（对齐 Claude Code）

Claude Code 中 `/clear`、`/new`、`/reset` 是同一命令的别名，语义是开新对话而非删除历史。Cooper 实现：

- 会话开启时（非 `--no-session`）：`SessionWriter.create` 生成**新** id 与文件，旧会话文件不动，仍可用 `--sessions` / `--resume` 找回；新文件立即写入当前 `policy` 与 mode runtime notice。
- 内存消息历史重置为 system prompt + 当前模式 notice；模式（plan/ask/auto）不重置。
- 终端写 ANSI（`ESC[2J ESC[H ESC[3J`）清屏与 scrollback，`<Static>` 换 `key` 重挂载，重绘会话头部。`/status` 显示新会话 ID。
- 不支持 Claude Code 的 `/clear [name]` 命名参数。
- `--no-session` 时只重置内存与屏幕，`sessionsEnabled` 在 mount 时固定，clear 不会开始落盘。

### `/resume` 语义

- **先加载后切换**：`resumeSession` 失败（坏 id / 歧义 / 跨工作区）只报错，当前对话不动。
- 命中后 `SessionWriter.from(loaded)` 把写入目标切到该会话文件；旧文件已即时追加、无未保存状态，直接弃引用即可。
- 内存历史 = `[system, ...loaded.messages, permissionModeNotice(当前模式)]`，与启动 `--resume` 同构；滚动区用 `buildResumeView` 重建 + ANSI 清屏 + `<Static>` 重挂载（与 `/clear` 共用路径）。
- **模式保持当前进程的**（拍板选项 A）：模式是进程级状态，用户本进程显式设过的不应被一次对话切换改掉；切换后向目标会话补写 `policy` + runtime notice。这与启动时 `--resume` 恢复 plan/ask、忽略 auto 的行为**有意不同**——启动时进程刚起、没有已选模式可言。
- 支持 `findSessionFile` 的唯一前缀匹配；已在目标会话中则提示不动作。
- `--no-session` 下拒绝（与 CLI「`--resume` 不能配 `--no-session`」对齐）。

### TUI 边界

- 所有命令只在空闲时可用（busy 期间统一提示等待或 Esc）；`/compact` 执行期间自行置 busy 并挂 AbortController，Esc 可中断摘要调用。
- 命令不发给模型、不写 message 记录；`/clear`、`/compact`、`/resume` 是碰会话文件的三个命令（新建 / checkpoint / 切换写入目标）。
- 参数校验从宽：多余参数忽略，与 `/auto please` 一致；`/resume` 是唯一必须带参数的命令，缺参报用法错误。

### Desktop 的入口和草稿

Desktop 的命令是现有图形操作的键盘入口。切换会话（鼠标侧栏或 `/resume`）、`/clear` 与新对话保持窗口当前权限模式（不从会话历史恢复模式；窗口首次启动取 `config.defaultMode ?? "ask"`），与 TUI 保持进程模式一致。同一个会话通过鼠标或命令打开时拥有相同的权限。Desktop 还接入了 `/fast`、`/pro` 档位切换命令，与输入框旁的档位下拉共用 `setModelTier`；旧 `/sera`、`/cher`、`/thr` 已废弃（不在注册表和补全中，手动输入返回迁移提示），档位体系见 [Two-Tier Model Selection](../architecture/2026-12-31-two-tier-model-selection.md)。TUI 与 Desktop 均接入 `/language`（别名 `/lang`）：TUI 支持带参数切换或无参查看，`DesktopCommandResult.view` 含 `"language"` 用于无参查看弹窗，`runCommand` 对 `language` 和 `resume` 一样放行参数。 [Bilingual Product UI](../../proposed/feature/2026-12-31-bilingual-product-ui.md)

主进程在聊天提交的持久化流程之前识别本地命令。命令成功后清除来源会话中与提交文本匹配的草稿，失败时保留输入。这样切换会话可以保留目标草稿，命令也不会产生聊天提交回执。 [Desktop 草稿与提交决策](../../proposed/feature/2026-11-18-desktop-draft-and-submit-idempotency.md)

## Alternatives considered

**继续硬编码 `Set` + `switch`。** 改动最小，但 help、解析、分发三处漂移，每加一个命令都要同步；也没有别名机制。注册表把元数据收拢成一份数据，后续 MCP prompts / 用户自定义命令只需合并条目。

**把斜杠命令做成模型可见的 tool。** 模型可主动触发 `/clear` 等，权限边界模糊（清对话是用户意图），且命令本不该进对话历史。宿主命令保持在 UI 层。

**第一版就做命令选择器 / 补全菜单。** 与注册表同期做会拖慢基础命令交付；先注册表后选择器，选择器只消费 `filterCommands` / `completeCommand` 纯函数，未改动注册表结构——分批的代价没有兑现成返工。选择器本身已随后补上（见 Consequences）。

**`/clear` 只清内存不清屏。** 与 Claude Code 及用户预期不符；Ink 的 `<Static>` 无法擦除已滚入 scrollback 的行，必须 ANSI 清屏 + 组件重挂载。

**`/clear` 复用同一会话文件并写空 checkpoint。** 语义变成「同一对话截断」，与 `/compact` 混淆；开新文件才对齐 new conversation，旧对话整体可恢复。

**`/compact` 无条件 `force=true`。** 小对话上也会花一次摘要调用且可能越压越大；先用估计值卡在 summarize 阈值下，低于阈值直接告知无需压缩，高于阈值才 `force: true` 一次压到位。

**`/resume` 恢复目标会话的 plan/ask 模式（对齐启动逻辑）。** 与启动一致看似统一，但 TUI 里模式是用户刚刚主动设的；切个对话就把权限改掉（甚至从 plan 放开到 ask）更 surprising。启动恢复是因为进程没有「当前模式」可言，条件不同。选了保持进程模式（选项 A）。

**让 Desktop 命令按 TUI 的进程模式切换会话。** 同一个会话会因入口不同而得到不同权限。这也要求 Desktop 为命令单独维护会话切换流程，涉及草稿保存、恢复检查和会话模式。因此命令与侧栏共用宿主操作。

## Consequences

- 加命令 = 注册表加一行 + `handleCommand` 加一个 `case`；help 自动更新。别名冲突由「注册表唯一性」测试拦住。
- **TUI 输入浮层**：`input` 以 `/` 开头时在输入框上方渲染候选（`filterCommands` 前缀匹配 name+aliases，`/` 全量）。`↑`/`↓`/`Tab`/`Esc` 由宿主 `useInput` 处理——本地输入组件（`apps/cli/src/prompt-input.tsx`，取代原 `ink-text-input` 路径，见 [TUI prompt input and paste](../bug-fix/2026-12-24-tui-prompt-input-editing-and-paste.md)）同样忽略 `↑`/`↓`/`Tab`/`Esc`，无键冲突；`Enter` 走 `onSubmit`，浮层可见时执行高亮项的 `completeCommand` 结果（别名归一到规范名、保留已输参数）。`Esc` 只收浮层不清输入；无匹配不显示浮层，未知命令路径不变。Ink 层只做状态与渲染。
- Desktop 的候选菜单用 `Enter`、`Tab` 或点击确认高亮命令。补全只更新输入框，执行仍需要发送，可以避免光标停在权限命令上时误切换模式。无参数命令收到多余文字时提示用法，降低误切换模式的风险。
- `/clear` 后旧会话仍可 `--resume`，`--sessions` 列表会变长；未提供批量清理，避免误删。
- 老 conhost 可能不支持 `ESC[3J` 清 scrollback：屏幕可能残留旧内容，但内存与会话状态已重置，不破坏一致性。
- `/compact` 复用 core 的 `prepareContext`，与自动压缩使用同一套阈值与 checkpoint 语义。配置中的 `context.compact` 为 `false` 时明确拒绝。
- Claude Code 的 `/clear [name]`（给旧会话命名）未做；见 README「下一步」。
- `/resume` 与启动 `--resume` 的模式语义有意分叉（见 Decision）；若未来要统一，应改启动侧向 TUI 对齐（启动也保持…不行，启动没有当前模式），或在 note 里显式记录两者的各自理由——现在已记录。
- 验证：`npm run typecheck` 与 `npm test` 通过（core 138 + cli 82）；覆盖别名解析、注册表唯一性、help 全量命令（含 `/resume <id>`）、三个格式化函数。
