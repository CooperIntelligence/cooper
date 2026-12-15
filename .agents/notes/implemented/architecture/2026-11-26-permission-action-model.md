# Agent Note: Permission Action Model

Status: implemented

## Problem

旧的权限系统把三个互不相同的问题压进了一个 `plan` / `ask` / `auto` 枚举：

1. **这台机器能不能让动作发生**（能力/隔离）；
2. **用户以前说过什么**（授权/记忆）；
3. **现在要不要问**（审批策略）。

由此产生的具体缺陷：

- **模式承担了它表达不了的东西。** `auto` 在 Linux 上是“逐调用审核”，在 macOS 上因为 `if (!sandboxPlatform) return "allow"` 变成全放行，在 Windows 上直接不可用。同一个词在三个平台是三种策略。
- **缺少护栏反而放行。** 没有沙箱时 `auto` 返回 `allow`，与同一文件里“Ask and Auto require a sandbox”的注释相反，也与 fail-closed 的声明相反。
- **授权的单位是工具名。** `grantSession("shell")` 把任意后续命令授权到进程退出；系统里没有任何数据结构能回答“用户到底授权了哪些具体动作”。
- **决定发生在知道参数之前。** `decide(tool)` 只拿到工具名和能力，拿不到路径或命令，于是路径保护和命令审核被搬进 `agent.ts`，所谓“唯一执行边界”并不存在。
- **平台判断散落在入口。** CLI、TUI、Desktop、headless 各自重复“Windows 不能 auto / 没有沙箱就禁用”的分支。
- **模式状态有六份拷贝。** policy 实例、会话 `policy` 记录、runtime notice、UI 状态、配置默认值、启动参数，靠字符串比较对账。

## Decision

权限决定是对 `(action, preset, rules)` 的一次求值，之后只有 `ask` 才进入“谁回答”的一层。

### 模块

| 模块 | 回答 |
| --- | --- |
| `permission/contain.ts` | 路径在不在工作区内：`inside` / `outside` / `unknown` |
| `permission/action.ts` | 这次调用碰的是什么：动作种类 + 归一化资源 |
| `permission/rules.ts` | 用户写过什么：有序规则表 + glob 匹配 |
| `permission/floor.ts` | 不可放松的内置底线 |
| `permission/preset.ts` | 默认问不问：四组纯数据 |
| `permission/decide.ts` | 唯一决定函数：上限 → 规则 → 底线 |
| `permission/mode.ts` | 用户可见的四种模式，以及各自的 preset + resolver |
| `permission/ask.ts` | `AskResolver`：谁替用户回答 `ask` |
| `permission/config.ts` / `files.ts` | 规则文件的解析、三层合并与读取 |
| `permission/grants.ts` | 本会话内用户亲手批准过的精确动作 |
| `permission/shell.ts` | 把命令切成简单命令；分析不出来就 fail closed |
| `reviewer.ts` | Auto 模式的独立 reviewer |

### Action

- `fs.read` / `fs.write`：规范化路径 + `Containment`；
- `exec`：原始命令、cwd、`analyzable`、`segments`；
- `net`：URL + host；
- `mcp`：server + tool；
- `skill.read`：规范化 ref（浏览时为 `*`）与可选文件；
- `mcp.read`：server 与可选 URI。

工具在解析入参后产出 `ToolAction`，宿主用 `resolveAction()` 接上 `contain()`。模型永远不参与动作或资源字符串的生成。没有 `actionOf` 的工具只有在 `capabilities` 全为只读时放行，否则拒绝；`capabilities` 只是兜底，不是决定。

只读遍历工具（`grep`、`list_dir`）不把每个子路径当成一次审批。宿主提供 `readDecision`，工具在读取或列出前逐路径调用 `decide()`；不是 `allow` 的路径会被跳过并在结果里报告。`grep` 直接指定单个文件时，外层 `actionOf` 的决定就是该文件的授权，不再重复询问。

### 模式

模式是（preset，resolver）的命名组合，用户只选这一个东西：

| 模式 | preset | 回答 `ask` |
| --- | --- | --- |
| Plan | `plan` | 没人（只读上限，直接拒） |
| Ask | `manual` | 用户 |
| Accept edits | `acceptEdits` | 用户 |
| Auto | `acceptEdits` | reviewer |

`Auto` 是唯一使用 reviewer 的模式，永远不是默认值，`--resume` 也不恢复它。`dontAsk` 是内部预留的 preset，目前没有生产入口选择它；无头 `ask` 由 `manual` 加上“没有 approver”实现同样的拒绝效果。

### 规则与底线

规则是有序的 `{action, resource, effect, source}`，后匹配覆盖前匹配。三层来源按 用户 → 本地 → 项目 合并：用户层可以放行；本地层（`.cooper/permissions.local.json`，不提交）和项目层（仓库内提交）**只能 ask/deny**，`allow` 在加载时丢弃并告警。这样放行只能来自用户配置，规则顺序保持单调收紧。规则文件写错是启动失败，不是静默跳过。

底线在规则之后运行，只能收紧（`allow → ask/deny`），当前包含 `.git`、`.cooper`、`.env*`、`AGENTS.md`。用户写 `fs.write ** allow` 也压不过底线。

### 会话授权

CLI 和 Desktop 的审批面板都只有三种结果：一次允许、本会话允许、拒绝。grant 以精确动作资源为键（`exec:git status`、`fs.write:src/app.ts`），只存内存；`/clear` 与 `/resume` 清空，进程退出即失效。它只能把 `ask` 变成 `allow`，压不过 deny、底线或上限。会话文件里没有任何授权记录。

### reviewer

Auto 的 reviewer 是一次独立的 provider 调用：自己的提示词与消息列表，只看动作、资源、预览、摘要和最近用户消息。它只能回答 `ask`；拒绝要给理由并显示给用户，放行不解释。**拿不准就是拒绝**——Auto 里没有“退回用户”这条路，否则 Auto 就没有解决它要解决的问题。审查模型由 `config.json` 的 `reviewModel` 指定，缺省等于对话模型。

### shell 没有边界

没有 OS 沙箱时，shell 的效果无法被路径约束。因此：

- `exec` 默认 `ask`，只有用户明确写下的命令 pattern 才能 `allow`；
- 复合命令逐段判定，全部取最严；
- 无法静态分析的命令（引号不闭合、`$()`、解释器包装、`cd`、重定向）不能沉淀为规则，但 Auto 的 reviewer 可以判断并放行；
- 文件工具不提供“允许这个工具直到退出”；常驻授权只能来自落盘的规则。

### skill 与 MCP

- skill 是内容不是动作：`/skill` 是用户输入，`load_skill` 是 `skill.read`，脚本仍走 shell；
- skill 身份是 `(scope, name)`，跨 scope 歧义要求限定；
- MCP 执行工具是 `mcp`，默认 ask；MCP 资源工具是 `mcp.read`，默认 allow，规则按 server 匹配。

### 无头

`-p` 没有审批者：`ask` 一律 deny，除非规则或 `--allow` / `--allow-exec` 放行。`--mode auto` 才安装 reviewer，reviewer 的 `ask` 同样按 deny 处理。被拒绝的工具让进程以 2 退出，1 留给运行失败；stderr 在存在规则或 reviewer 时打印一行启动摘要和全部生效规则。

## Alternatives considered

**保留预设枚举，逐平台打补丁。** 这是旧实现。它的问题不是某个平台判断写错，而是“一个词同时表示能力、记忆和意愿”，任何补丁都会在另一个平台失效。

**只做规则引擎，去掉上限（OpenCode 式）。** 规则可以表达“问不问”，但表达不了“这一类动作这次根本不存在”。`plan` 需要的是一个封闭的上限；只靠规则枚举危险动作，新增工具会静默逃逸。

**沙箱优先的两轴模型（Codex 式）。** 概念正确，但 Cooper 在 Windows 上没有可用沙箱；把隔离当作安全的前提会让产品在这台机器上直接不可用。沙箱保留为可选后端，缺省时只能更啰嗦，不能更放行。

**继续用工具名作为授权单位。** 无法表达资源范围，也无法区分同一工具的不同参数；这正是“用户授权了什么”无法回答的根源。

**把分类器保留为一个 `auto` 预设。** 分类器只是 `ask` 的一种实现方式，不是第四种决定。把它做成预设会让“auto”再次暗示“自动放行”；它现在是模式的 resolver。

**让 reviewer 拿不准时退回用户。** 那等于 Auto 仍然会打断用户，只是多绕一次模型调用；`ask` 在 Auto 里按拒绝处理。

**“总是允许”时把规则写进磁盘（Claude/OpenCode 式）。** 一次点击变成持久授权，用户在最想快点过关时做的是政策决定。保留为内存 grant，持久授权只能由用户主动编辑规则文件。

**让遍历工具自己匹配规则或硬编码保护路径。** 会把策略复制进工具，新的规则或 floor 条目不会自动生效；改为宿主注入 `readDecision`，让 `grep` / `list_dir` 仍然只向唯一的 `decide()` 提问。

**项目层也允许 `allow`。** 克隆下来的仓库就能给自己开白名单；项目层改为只能加严。

**skill 用 `fs.read` + 额外根。** 会顺带拓宽文件工具对技能目录的访问；专用只读动作能把范围锁在技能目录内。

**skill 同名采用项目优先。** 一个仓库可以覆盖用户显式敲下的技能名，等于让 repo 劫持用户熟悉的命令；跨 scope 改为报歧义，由用户限定。

**在策略里保留 `interactive` 标志。** 没有人的时候不是另一种分支，而是换一个 resolver（`none`）。

## Consequences

- **Auto 每次判定多一次模型调用。** 这是它替代人工审批的代价；`reviewModel` 允许换成更便宜的专用模型。
- **reviewer 的能力上限就是模型本身。** 它可能错放或错拒；错拒是可以接受的失败方向，错放不是。审计只保留拒绝理由，放行不解释。
- **grant 不跨进程。** 恢复会话后，之前的“本会话允许”全部失效，必须重新批准；这是有意的，授权不能靠恢复会话悄悄回来。
- **工作区层不能放行。** 本地层和项目层都只能 ask/deny，仓库无法为自己开白名单；代价是团队不能把“这个仓库里 `npm test` 免问”写进工作区配置，放行只能来自用户层，或在未来引入 workspace-trust 后另行设计。
- **agent 接收 `mode`。** 旧的 `PermissionPolicy` 载体已删除，模式不再是可变的 policy 对象，而是每次 `runAgent()` 的一个参数；切换模式由宿主更新自己的状态。
- **桌面审批已有“本会话允许”。** 和 CLI 一样只存内存；新建、`/clear`、`/resume` 或重启后清空。
- **`list_dir` / `grep` 不再是只读兜底。** 两者都有 `actionOf`；遍历时通过 `readDecision` 逐路径复核，跳过并报告非 `allow` 的条目。
- **所有平台的 shell 都以宿主用户运行。** Linux 的 bubblewrap 执行面已移除；reviewer 收到的边界固定为 `isolation: none`、网络可用。见 [Host Shell Execution](2026-12-13-host-shell-execution.md)。
- **模式不落盘。** 会话文件只保留对话与 runtime notice；旧 `policy` 行在加载时被忽略，`--resume` 不恢复任何模式。

## Related

- [Runtime-Switchable Permission Modes](../feature/2026-11-09-runtime-permission-modes.md)（部分被本决定取代）
- [Per-Process Auto Authorization](../feature/2026-11-11-per-process-auto-authorization.md)（部分被取代）
- [Interactive Tool Approvals](../feature/2026-11-11-interactive-tool-approvals.md)（部分被取代）
- [Agent Skills](../feature/2026-11-13-agent-skills.md)（部分被取代）
- [Skill Scope Identity](2026-11-26-skill-scope-identity.md)
- [Host Shell Execution](2026-12-13-host-shell-execution.md)
- [Windows Host Shell](2026-11-26-windows-host-shell.md)
- [Auto Mode Tool Review](../../proposed/feature/2026-11-20-auto-mode-tool-review.md)（`auto` 预设退役，审核器成为 Auto 的 resolver）
- [Windows AUTO Shell Sandbox](../../archived/architecture/2026-11-21-auto-shell-sandbox.md)（已归档）
- [Windows Agent Execution Policy](../../archived/architecture/2026-11-22-windows-agent-execution-policy.md)（已归档）
