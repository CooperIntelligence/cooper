# 工具与权限

[源码文档](README.md)

这一页描述当前权限模型的完整设计：一个动作是什么、谁来决定、规则存在哪里、审批如何发生，以及哪些部分还在迁移中。工具清单与按键的用户视角说明见 [使用参考](../USAGE.md)。

> 状态：单引擎已上线（文件、shell、网络、MCP、skill 五类动作都走 `decide()`）。
> 旧模式枚举与 `PermissionPolicy` 仍在代码里，只为兼容尚未迁移的宿主逻辑（见文末“迁移进度”）。

## 工具契约

[`Tool`](../packages/core/src/tools/tool.ts) 声明 `name`、`description`、`inputSchema`（zod）、可选的 `capabilities`、`summarize()`、`preview()`，以及 `actionOf(input)`。`actionOf` 把已经解析、校验过的输入翻译成一个 [`Action`](../packages/core/src/permission/action.ts)，**模型永远不产生动作或资源字符串，工具才产生**。

- 有 `actionOf` 的工具走新引擎。
- 没有 `actionOf` 的工具：只读（`capabilities` 全为 `read`）直接放行；只要声明了 `write` / `execute` / `network`，一律拒绝并提示“该工具没有描述自己的权限动作”。这是迁移期的兜底，也是新工具忘记实现 `actionOf` 时的失败方向。
- `summarize()` 是审批面板与状态行展示的内容；`preview()` 必须无副作用、不抛异常，无法给出有意义预览时可以返回 `undefined`。`diff` / `command` 预览带 `revalidate()`：批准后、执行前再校验一次，文件或工作目录变了就重新生成预览并再次询问。
- 工具的别名（如 `run_command`）在分发层归一到规范名，权限按规范名检查。

## 三个问题

权限只回答三个相互独立的问题，任何一层都不能替另一层回答：

| 问题 | 由谁回答 | 实现 |
| --- | --- | --- |
| 这个动作允许发生吗？ | 预设上限 + 文件边界 | [`contain.ts`](../packages/core/src/permission/contain.ts) + [`preset.ts`](../packages/core/src/permission/preset.ts) |
| 用户事先说过可以吗？ | 有序规则表 | [`rules.ts`](../packages/core/src/permission/rules.ts) |
| 现在要问吗？ | 预设的默认值 | [`preset.ts`](../packages/core/src/permission/preset.ts) |

三个答案汇入唯一一个函数 [`decide()`](../packages/core/src/permission/decide.ts)：

```ts
decide(action, preset, rules): { effect: "allow" | "ask" | "deny", by, rule? }
```

## 动作

[`Action`](../packages/core/src/permission/action.ts) 有七种，由工具在解析输入后构造：

| kind | 携带 | 资源字符串（规则匹配用） |
| --- | --- | --- |
| `fs.read` / `fs.write` | 规范化路径 + 边界判定 | 工作区相对路径 |
| `exec` | 原始命令、cwd、分段结果 | 每个命令段，或整条命令（不可分析时） |
| `net` | URL 与主机名 | 主机名 |
| `mcp` | 服务器与工具名 | `server__tool` |
| `mcp.read` | 服务器与可选 URI | 服务器名 |
| `skill.read` | 规范化 ref 与可选文件 | ref（浏览目录时为 `*`） |

- **边界只对文件动作存在**。`contain()` 返回 `inside` / `outside` / `unknown`；`outside` 或 `unknown` 一律拒绝，不猜。
- `exec`、`net`、`mcp` 没有边界。没有操作系统沙箱时，它们只有“禁止 / 每次问 / 用户担保过的规则”三种状态。
- 沙箱只能让系统**多问**，不能让它少问。

## 决策顺序

`decide()` 严格按下面的顺序求值：

1. **上限**：`plan` 只放行只读动作（`fs.read`、`skill.read`、`mcp.read`）；其余预设的上限是“工作区”。
2. **文件边界**：`fs.*` 的 `containment` 不是 `inside` 时直接拒绝。
3. **规则**：按顺序遍历，**最后一条匹配的赢**。`exec` 先按段分别求值，取最严的结果；不可分析的命令不允许被任何 allow 规则放行，只有 deny 规则能命中整条命令。
4. **底线（floor）**：内置四条，只能加严、不能放松。

```
**/.git/**   fs.write → deny
**/.cooper/** fs.write → deny
**/.env*     fs.read  → ask
**/AGENTS.md fs.write → ask
```

### 预设

预设是纯数据，没有隐藏分支：

| 预设 | 上限 | fs.read | fs.write | exec | net | mcp | skill.read / mcp.read |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `plan` | 只读 | allow | deny | deny | deny | deny | allow |
| `manual` | 工作区 | allow | ask | ask | ask | ask | allow |
| `acceptEdits` | 工作区 | allow | allow | ask | ask | ask | allow |
| `dontAsk` | 工作区 | allow | deny | deny | deny | deny | allow |

用户界面上 `manual` 仍显示为 **Ask**，`acceptEdits` 显示为 **Auto edits**；`auto` 这个模式已经退役，宿主里的 `auto` 只是映射到 `acceptEdits`（T6 会清理）。

### 规则的匹配语义

- `fs.*`：模式不含 `/` 时匹配文件基名；Windows 下大小写不敏感。
- `exec`：`*` 可以跨空格与斜杠；模式以 ` *` 结尾时**也匹配不带参数的命令**（`git status *` 覆盖 `git status`）。
- `net`：只匹配主机名。
- `mcp`：匹配 `server__tool`。
- `mcp.read`：只匹配服务器名，所以一条 deny 能盖住该服务器的所有资源。
- `skill.read`：只匹配 ref，不匹配包内文件；浏览目录的 ref 是 `*`。

## 规则从哪来

| 层 | 位置 | 允许的 effect |
| --- | --- | --- |
| 用户 | `~/.cooper/config.json` 的 `permissions` | allow / ask / deny |
| 本地 | `<workspace>/.cooper/permissions.local.json` | allow / ask / deny |
| 项目 | `<workspace>/.cooper/permissions.json` | **只能 ask / deny**，allow 被丢弃并警告 |

- 合并顺序是 **用户 → 本地 → 项目**，配合“最后匹配赢”，项目层永远能加严，但拿不到放行权。
- 文件写错（未知 action、未知 effect、空 resource、非法 JSON）是**启动失败**，不是静默跳过——静默忽略一条 deny 比拒绝启动危险。
- 读取时机：TUI 启动与 `/reload`；headless 启动前；desktop 每轮开始前。

示例：

```json
{
  "permissions": [
    { "action": "exec",     "resource": "git status *", "effect": "allow" },
    { "action": "exec",     "resource": "rm *",         "effect": "deny"  },
    { "action": "fs.write", "resource": "docs/**",      "effect": "allow" },
    { "action": "net",      "resource": "*.npmjs.org",  "effect": "allow" }
  ]
}
```

## 审批

审批只有一个问题：“这一次能不能跑”。它不产生持久授权。

| 按键 | 结果 |
| --- | --- |
| `y` | 只允许这一次 |
| `a` | 允许这一次，并记住**同一个动作**直到会话结束（内存） |
| `n` / `Esc` | 拒绝 |

- grant 的键是精确资源：`exec:git status`、`fs.write:src/app.ts`、`net:example.com`、`mcp:server__tool`。`git status --short` 不会被 `git status` 的 grant 覆盖。
- grant **只能把 ask 变成 allow**；deny、floor、上限都在它之前生效。
- grant 只在内存：`/clear` 与新会话清空，进程内 `/resume` 清空，退出后 `--resume` 不恢复。会话文件里没有任何授权记录。
- `/status` 会列出当前进程的 grant，避免又出现“用户看不见的隐式状态”。
- 没有“总是允许并写规则”的选项：规则是用户主动编辑的文件，不是审批时的一次点击。

如果没有审批回调（headless、非交互宿主），`ask` 一律按拒绝处理。

## shell 的特殊性

shell 没有“工作区内/外”之分——没有沙箱时，任何命令都以宿主用户身份运行。所以：

- [`analyzeShell()`](../packages/core/src/permission/shell.ts) 把命令切成若干简单命令；它只是**匹配辅助**，不是安全边界。
- 遇到 `$()`、反引号、`${}`、重定向、子 shell、`eval`、解释器、`cd`/`export` 等状态改变、`find -exec`、PowerShell 的 `@`/反引号/`--%`、cmd 的 `%`/`!`/`^` 等，返回 `analyzable: false`，整条命令每次都问，且**不能被规则放行**。
- 可分析的命令按段匹配规则，取最严的一段。
- 沙箱（Linux bwrap）只影响“批准之后命令在哪里跑”，不影响“要不要问”；沙箱不可用时在提问之前就拒绝，绝不回退到宿主。

## skill 与 MCP

- `load_skill` 是 `skill.read`，默认 allow；它只是读取内容，skill 里的脚本仍然走 shell。
- MCP 执行工具是 `mcp`，默认 ask；服务器自报的 `readOnlyHint` 不参与决策。
- MCP 的三个资源工具是 `mcp.read`，默认 allow：它们只读，且只能访问显式配置的服务器。

## 无头运行

目标契约（T5b-2，尚未实现）：预设 `dontAsk`、没有审批者、`ask` 即拒绝；`--allow <glob>`（fs.write）与 `--allow-exec <pattern>`（exec）生成 `prompt` 来源的规则；任何被拒的工具让退出码为 2；stderr 启动横幅列出预设与全部生效规则。

当前行为：headless 读同样的三层规则文件，坏文件以退出码 1 结束；没有 flags，没有退出码 2。

## 迁移进度

已上线：

- `permission/{contain,action,rules,floor,preset,decide,shell,config,files,grants}.ts`；
- 五类动作（fs / exec / net / mcp / skill.read / mcp.read）全部接入 `describe → decide`；
- 三层规则文件、`/reload`、`/status` 的 grant 列表、session grant；
- 没有 `actionOf` 的写类工具的拒绝兜底。

尚未完成：

- `permissions.ts`（旧 `PermissionPolicy`）仍在，被 `session.ts`（持久化 policy）、`runtime-notice.ts`、`tool.ts` 引用；T7 删除；
- `shell-review.ts` 已无调用者，随 T7 删除；
- `auto` 仍出现在宿主参数、界面和持久化会话里（映射到 `acceptEdits`），T6 清理并迁移；
- headless 的 flags / 退出码 2 / 横幅（T5b-2）；
- desktop 审批面板还没有“本会话允许”按钮（runtime 传 `grants` 即可接入）；
- `list_dir` / `grep` 尚未实现 `actionOf`，靠只读兜底放行。
