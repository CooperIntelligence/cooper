# Agent Note: Permission Action Model

Status: proposed

## Problem

当前的权限系统把三个互不相同的问题压进了一个 `plan` / `ask` / `auto` 枚举：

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

## Proposal

权限决定改为对 `(action, preset, rules)` 的一次求值，三个问题各自有独立的数据结构。

### 模块

| 模块 | 回答 |
| --- | --- |
| `permission/contain.ts` | 路径在不在工作区内：`inside` / `outside` / `unknown` |
| `permission/action.ts` | 这次调用碰的是什么：动作种类 + 归一化资源 |
| `permission/rules.ts` | 用户写过什么：有序规则表 + glob 匹配 |
| `permission/floor.ts` | 不可放松的内置底线 |
| `permission/preset.ts` | 默认问不问：四组纯数据 |
| `permission/decide.ts` | 唯一决定函数：上限 → 规则 → 底线 |

### Action

- `fs.read` / `fs.write`：规范化路径 + `Containment`；
- `exec`：原始命令、cwd、`analyzable`、`segments`；
- `net`：URL + host；
- `mcp`：server + tool；
- 规划中：`skill.read`（技能目录内的只读）、`mcp.read`（MCP 资源只读）。

工具在解析入参后产出 `ToolAction`，宿主用 `resolveAction()` 接上 `contain()`。模型永远不参与资源字符串的生成。

### 预设

`plan` / `manual` / `acceptEdits` / `dontAsk` 四组 `{ceiling, fallback}` 数据。没有 `auto`。`plan` 的上限是“只读”，在规则之前直接拒绝；`dontAsk` 用于无头运行。模式不再出现在 `decide()` 的分支里。

### 规则与底线

规则是有序的 `{action, resource, effect, source}`，后匹配覆盖前匹配。底线在规则之后运行，只能收紧（`allow → ask/deny`），当前包含 `.git`、`.cooper`、`.env*`、`AGENTS.md`。用户写 `fs.write ** allow` 也压不过底线。

### shell 没有边界

没有 OS 沙箱时，shell 的效果无法被路径约束。因此：

- `exec` 默认 `ask`，只有用户明确写下的命令 pattern 才能 `allow`；
- 复合命令逐段判定，全部允许才允许；
- 无法静态分析的命令（引号不闭合、`$()`、解释器包装、`cd`）返回 `ask`，且不能沉淀为“以后不再问”；
- 文件工具不再提供“允许这个工具直到退出”；常驻授权只能来自落盘的规则。

### skill 与 MCP

- skill 是内容不是动作：`/skill` 是用户输入，`load_skill` 是只读动作，脚本仍走 shell；
- skill 身份是 `(scope, name)`，跨 scope 歧义要求限定；
- MCP 执行工具是 `mcp`，默认 ask；MCP 资源只读，默认 allow。

### 无头

`-p` 使用 `dontAsk` 预设：`ask` 一律 deny；显式 `--allow` / `--allow-exec` / `--review` 才能放行。不存在 `--mode auto`。

### 迁移

T1 边界 → T2 动作 → T3 决定 → T4a/T4b 文件工具接线 → T4c-1 skill 身份 → T4c-2 shell/网络/MCP → T5 无头契约 → T6 宿主收口 → T7 文档与删除旧代码。

## Implementation progress

已完成并有测试：

- T1 `contain()`：16 个用例（Windows junction、ADS、UNC、设备名、尾点、盘符相对、悬空链接、新文件、多根）；
- T2 `Action` 构造器：9 个用例；
- T3 `rules` / `floor` / `preset` / `decide`：22 个用例；
- T4a `ToolAction` + `resolveAction()` + `read`/`write`/`edit` 的 `actionOf`：8 个用例；
- T4b `agent.ts` 接入新引擎（仅文件工具），删除文件工具的进程授权：8 个用例；
- T4c-1 skill 的 scope 身份与歧义：6 个用例。

当前 `agent.ts` 保留一个显式临时分支：带 `actionOf` 且根可解析的工具走新引擎，其余仍走旧 `PermissionPolicy`。该分支在 T4c-2b 删除。

未完成：T4c-2a（`skill.read`、`mcp.read`、MCP/skill/网络动作）、T4c-2b（shell 分段分析器 + 删除临时分支）、T5–T7。

## Alternatives considered

**保留预设枚举，逐平台打补丁。** 这是现状。它的问题不是某个平台判断写错，而是“一个词同时表示能力、记忆和意愿”，任何补丁都会在另一个平台失效。

**只做规则引擎，去掉上限（OpenCode 式）。** 规则可以表达“问不问”，但表达不了“这一类动作这次根本不存在”。`plan` 需要的是一个封闭的上限；只靠规则枚举危险动作，新增工具会静默逃逸。

**沙箱优先的两轴模型（Codex 式）。** 概念正确，但 Cooper 在 Windows 上没有可用沙箱；把隔离当作安全的前提会让产品在这台机器上直接不可用。沙箱保留为可选后端，缺省时只能更啰嗦，不能更放行。

**继续用工具名作为授权单位。** 无法表达资源范围，也无法区分同一工具的不同参数；这正是“用户授权了什么”无法回答的根源。

**把分类器保留为一个 `auto` 预设。** 分类器只是 `ask` 的一种实现方式，不是第四种决定。把它做成预设会让“auto”再次暗示“自动放行”。

**skill 用 `fs.read` + 额外根。** 会顺带拓宽文件工具对技能目录的访问；专用只读动作能把范围锁在技能目录内。

**skill 同名采用项目优先。** 一个仓库可以覆盖用户显式敲下的技能名，等于让 repo 劫持用户熟悉的命令；跨 scope 改为报歧义，由用户限定。

**在策略里保留 `interactive` 标志。** 没有人的时候不是另一种分支，而是换一个预设（`dontAsk`）。

## Acceptance criteria

- `contain()` 的边界 fixture 全绿，`unknown` 一律按拒绝处理；
- `decide()` 在四个预设下的行为表全绿；
- 无匹配规则时 `exec` / `net` / `mcp` 不可能 `allow`；
- 底线只能收紧；
- 无头运行在无规则时对受管控动作全部 deny；
- 文件工具不再有进程级授权，规则文件成为唯一常驻授权来源；
- `rg "grantSession|sessionAllowed|review-shell|check-edit"` 在源码中为空；
- 产品文档中的模式矩阵与代码一致，`auto` 从用户可见文案中消失。

## Risks

- **迁移期的临时分支**：`agent.ts` 同时存在新旧两条路径，任何新工具都必须显式选择；T4c-2b 前不能声称“只有一条决定路径”。
- **Linux 沙箱未在本机验证**：bwrap 助手存在 fail-closed 行为，但真实内核路径需要在 Linux CI 上跑；在验证前它只是实验性后端。
- **删除文件工具的进程授权是 UX 回归**：用户需要改用规则文件；在 `--allow` 落地前，交互式“总是允许”只对旧工具可用。
- **技能 catalog 的键从名字变成 `scope:name`**：任何外部消费者（插件、脚本）都要同步；已激活的会话保存的是内容，不受影响。
- **MCP 与提示注入**：MCP 服务器是任意代码，工具结果不可信。权限只决定是否调用，不解决内容投毒；这是有意的边界。
- **文档与 note 的漂移**：旧模式说明在 T7 前仍在仓库里，容易让下一个实现者照旧写。

## Related

- [Runtime-Switchable Permission Modes](../../implemented/feature/2026-11-09-runtime-permission-modes.md)（部分被本决定取代）
- [Per-Process Auto Authorization](../../implemented/feature/2026-11-11-per-process-auto-authorization.md)（部分被取代）
- [Interactive Tool Approvals](../../implemented/feature/2026-11-11-interactive-tool-approvals.md)（部分被取代）
- [Agent Skills](../../implemented/feature/2026-11-13-agent-skills.md)（部分被取代）
- [Skill Scope Identity](../../implemented/architecture/2026-11-26-skill-scope-identity.md)（T4c-1 的已实现部分）
- [Linux Shell Sandbox](../../implemented/architecture/2026-11-23-linux-shell-sandbox.md)（保留为可选后端）
- [Windows Host Shell](../../implemented/architecture/2026-11-26-windows-host-shell.md)
- [Auto Mode Tool Review](../feature/2026-11-20-auto-mode-tool-review.md)（`auto` 预设已退役，审核器降为可选）
- [Windows AUTO Shell Sandbox](../../archived/architecture/2026-11-21-auto-shell-sandbox.md)（已归档）
- [Windows Agent Execution Policy](../../archived/architecture/2026-11-22-windows-agent-execution-policy.md)（已归档）
