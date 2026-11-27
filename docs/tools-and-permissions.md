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

## 三个问题，加一个回答者

权限回答三个关于动作的问题，外加一个关于“问题本身”的问题：

| 层 | 回答 | 实现 |
| --- | --- | --- |
| ① 上限 | 这个动作允许发生吗？ | [`contain.ts`](../packages/core/src/permission/contain.ts) + [`preset.ts`](../packages/core/src/permission/preset.ts) |
| ② 规则 | 用户事先说过可以吗？ | [`rules.ts`](../packages/core/src/permission/rules.ts) |
| ③ 默认 | 没有规则时要不要问？ | [`preset.ts`](../packages/core/src/permission/preset.ts) |
| ④ 回答者 | 要问的时候，谁回答？ | [`agent.ts`](../packages/core/src/agent.ts) 的 resolver |

前三层汇入唯一一个函数 [`decide()`](../packages/core/src/permission/decide.ts)：

```ts
decide(action, preset, rules): { effect: "allow" | "ask" | "deny", by, rule? }
```

第四层只在结果是 `ask` 时介入，而且**只能回答 ask**：它不能把 deny 改成 allow，也不能绕过上限。

### 术语

| 词 | 含义 |
| --- | --- |
| 上限（ceiling） | 预设允许的最大能力：`plan` 只读，其余为工作区 |
| 边界（containment） | 文件动作是否在工作区内；`outside` / `unknown` 一律拒绝 |
| floor | 内置四条底线，只能加严 |
| 规则（rule） | 有序的 `action + resource + effect` 条目，最后匹配赢 |
| grant | 本会话内用户亲手批准过的**精确动作**，只存内存 |
| resolver | `ask` 的回答者：人、reviewer，或没人（拒绝） |
| preset | 上限与默认值的组合，纯数据 |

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

预设只决定“默认值”，不决定“谁来回答”。用户界面上 `manual` 显示为 **Ask**，`acceptEdits` 显示为 **Accept edits**。

历史上还有一个 `auto` 模式。它其实混了两根轴：既把文件写入设成自动接受（这是 `acceptEdits`），又让一个分类器替用户回答 `ask`（这是 resolver）。把 `auto` 当预设删掉之后，只剩下了前者，“少点几次 yes”的功能反而丢了。现在把它拆开：`acceptEdits` 照旧是预设，分类器回到它本来的位置——`ask` 的回答者（见下一节）。当前宿主里 `auto` 仍作为预设名映射到 `acceptEdits`，T6 会清理这层遗留。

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

## 谁回答 ask

`ask` 只是“需要有人回答”；回答者（resolver）有三种：

| resolver | 场景 | 行为 |
| --- | --- | --- |
| 人 | TUI 默认 | 弹出审批面板，等待按键 |
| reviewer | 显式开启（TUI 的 `/review`、headless 的 `--review`） | 独立的一次模型调用，返回 allow / deny / ask |
| 没人 | headless 默认 | `ask` 直接按拒绝处理 |

reviewer 的约束：

- **独立调用**：单独的提示词与消息历史，只看动作、资源、预览和摘要，看不到当前对话“想做什么”。提案的模型不能给自己批假条。
- **三态**：拿不准就返回 `ask`，交回人类；不允许默认放行。
- **只能回答 ask**：deny、floor、上限都在它之前，它不能复活一个被拒绝的动作。
- **默认关闭**：开启是显式动作（`/review on` 或 `--review`），状态在 `/status` 里可见。
- **可审计**：每次 reviewer 放行都记录“哪条动作、什么理由、哪个模型”，用户能查。

与另外两层的关系：

- 和规则：规则是**事先**授权，reviewer 是**当下**判断；规则命中 allow / deny 时根本轮不到 reviewer。
- 和 grant：grant 是用户自己回答过一次的记忆，reviewer 是替用户回答；两者都只作用于 `ask`，都不落盘。
- 和 `acceptEdits`：`acceptEdits` 只是把 `fs.write` 的默认值改成 allow；命令仍然要问，问的时候才轮到 resolver。

当前实现只有“人”和“没人”；reviewer 尚未接入（T5c）。旧的 [`shell-review.ts`](../packages/core/src/shell-review.ts) 会改造成第一个 reviewer 实现，而不是删除。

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

目标契约（T5b-2，尚未实现）：预设 `dontAsk`、默认没有回答者、`ask` 即拒绝；`--allow <glob>`（fs.write）与 `--allow-exec <pattern>`（exec）生成 `prompt` 来源的规则；`--review` 把回答者换成 reviewer（三态，拿不准仍然拒绝）；任何被拒的工具让退出码为 2；stderr 启动横幅列出预设、resolver 与全部生效规则。

当前行为：headless 读同样的三层规则文件，坏文件以退出码 1 结束；没有 flags，没有退出码 2，也没有 reviewer。

## 迁移进度

已上线：

- `permission/{contain,action,rules,floor,preset,decide,shell,config,files,grants}.ts`；
- 五类动作（fs / exec / net / mcp / skill.read / mcp.read）全部接入 `describe → decide`；
- 三层规则文件、`/reload`、`/status` 的 grant 列表、session grant；
- 没有 `actionOf` 的写类工具的拒绝兜底。

尚未完成：

- `permissions.ts`（旧 `PermissionPolicy`）仍在，被 `session.ts`（持久化 policy）、`runtime-notice.ts`、`tool.ts` 引用；T7 删除；
- `shell-review.ts` 目前没有调用者，但**不删**：T5c 把它改造成 reviewer resolver；
- `auto` 仍出现在宿主参数、界面和持久化会话里（映射到 `acceptEdits`），T6 清理并迁移文案；
- headless 的 flags / 退出码 2 / 横幅 / `--review`（T5b-2、T5c）；
- desktop 审批面板还没有“本会话允许”按钮（runtime 传 `grants` 即可接入）；
- `list_dir` / `grep` 尚未实现 `actionOf`，靠只读兜底放行。
