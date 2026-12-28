# 工具与权限

[源码文档](README.md)

这一页描述当前权限模型的完整设计：一个动作是什么、谁来决定、规则存在哪里、审批如何发生，以及哪些部分还在迁移中。工具清单与按键的用户视角说明见 [使用参考](../USAGE.md)。

> 状态：单引擎已上线（文件、shell（前台与后台）、任务、网络、MCP、skill、git 七族动作都走 `decide()`）。
> 旧模式枚举与 `PermissionPolicy` 已删除；agent 接收 `mode`。

## 工具契约

[`Tool`](../packages/core/src/tools/tool.ts) 声明 `name`、`description`、`inputSchema`（zod）、可选的 `capabilities`、`summarize()`、`preview()`，以及 `actionOf(input)`。`actionOf` 把已经解析、校验过的输入翻译成一个 [`Action`](../packages/core/src/permission/action.ts)，**模型永远不产生动作或资源字符串，工具才产生**。

- 有 `actionOf` 的工具走新引擎。
- `grep` 和 `list_dir` 在遍历目录时用宿主的 `readDecision` 逐一检查工作区相对路径。结果为 `ask` 或 `deny` 的路径会跳过，并在结果里报告跳过数量，无需逐路径发起审批。`grep` 直接指定单个文件时，由外层根据 `actionOf` 作出的权限决定授权。
- 没有 `actionOf` 的工具：只读（`capabilities` 全为 `read`）直接放行；只要声明了 `write` / `execute` / `network`，一律拒绝并提示“该工具没有描述自己的权限动作”。这是迁移期的兜底，也是新工具忘记实现 `actionOf` 时的失败方向。
- `summarize()` 是审批面板与状态行展示的内容；`preview()` 必须无副作用、不抛异常，无法给出有意义预览时可以返回 `undefined`。`diff` / `command` 预览带 `revalidate()`：批准后、执行前再校验一次，文件或工作目录变了就重新生成预览并再次询问（人工）或再次审查（reviewer）。
- 工具的别名（如 `run_command`）在分发层归一到规范名，权限按规范名检查。

## 三个问题，加一个回答者

权限回答三个关于动作的问题，外加一个关于“问题本身”的问题：

| 层 | 回答 | 实现 |
| --- | --- | --- |
| ① 上限 | 这个动作允许发生吗？ | [`contain.ts`](../packages/core/src/permission/contain.ts) + [`preset.ts`](../packages/core/src/permission/preset.ts) |
| ② 规则 | 用户事先说过可以吗？ | [`rules.ts`](../packages/core/src/permission/rules.ts) |
| ③ 默认 | 没有规则时要不要问？ | [`preset.ts`](../packages/core/src/permission/preset.ts) |
| ④ 回答者 | 要问的时候，谁回答？ | 当前**模式**（mode）决定 |

前三层汇入唯一一个函数 [`decide()`](../packages/core/src/permission/decide.ts)：

```ts
decide(action, preset, rules): { effect: "allow" | "ask" | "deny", by, rule? }
```

第四层只在结果是 `ask` 时介入，而且**只能回答 ask**：它不能把 deny 改成 allow，也不能绕过上限。

### 用户只选一样东西：模式

上面四层是内部结构，不是四个开关。用户界面里只有**一个**选择——当前模式。一个模式就是把“上限 + 默认值 + 回答者”打包起来并起个名字：

| 模式 | 上限/默认 | 回答 `ask` 的人 | 用户看到的行为 |
| --- | --- | --- | --- |
| **Plan** | `plan` | 没人（直接拒） | 只读，什么都不改 |
| **Ask** | `manual` | 用户 | 写文件、跑命令、发请求、调 MCP 都问 |
| **Accept edits** | `acceptEdits` | 用户 | 改文件不问，命令、网络与 MCP 仍然问 |
| **Auto** | `acceptEdits` | reviewer | 改文件不问，命令、网络与 MCP 由独立 reviewer 审 |

- **Auto 由用户显式启动**：`/auto`、`--mode auto`、桌面下拉框，三者都是在选同一个模式。没有别的入口，也没有隐藏的“开启审查”开关。
- **Auto 永远不会隐式出现**：默认不是 Auto，会话恢复也不恢复 Auto（和旧规则一致），headless 不传 `--mode auto` 就没有 reviewer。
- `dontAsk` 是内部保留的预设，目前没有生产入口使用它。
- 选择模式是**进程级、当下有效**的决定；它不写规则、不写会话，退出即消失。

### 术语

| 词 | 含义 |
| --- | --- |
| 上限（ceiling） | 预设允许的最大能力：`plan` 只读，其余为工作区 |
| 边界（containment） | 文件动作是否在工作区内；`outside` / `unknown` 一律拒绝 |
| floor | 内置四条底线，只能加严 |
| 规则（rule） | 有序的 `action + resource + effect` 条目，最后匹配赢 |
| grant | 本会话内用户亲手批准过的**资源键**（不是完整调用），只存内存 |
| resolver | `ask` 的回答者：人、reviewer，或没人（拒绝） |
| preset | 上限与默认值的组合，纯数据 |

## 动作

[`Action`](../packages/core/src/permission/action.ts) 有十四种，由工具在解析输入后构造：

| kind | 携带 | 资源字符串（规则匹配用） |
| --- | --- | --- |
| `fs.read` / `fs.write` | 规范化路径 + 边界判定 | 工作区相对路径 |
| `exec` | 原始命令、cwd、分段结果 | 每个命令段，或整条命令（不可分析时） |
| `exec.background` | 同 `exec`，但启动即转后台 | 每个命令段，或整条命令（不可分析时） |
| `job.read` | 可选的任务 id（列表为无 id） | 任务 id，列表为 `*` |
| `job.kill` | 任务 id | 任务 id |
| `net` | URL 与主机名 | 主机名 |
| `mcp` | 服务器与工具名 | `server__tool` |
| `mcp.read` | 服务器与可选 URI | 服务器名 |
| `skill.read` | 规范化 ref 与可选文件 | ref（浏览目录时为 `*`） |
| `git.read` | 只读 git 操作（status/diff/log） | 操作名 |
| `git.write` | 写 git 操作（init/add/commit） | 操作名 |
| `git.net` | 联网 git 操作（fetch/pull/push/clone） | 操作名 |
| `git.hooks` | 安装 `core.hooksPath` | `hook_install` |

- **边界只对文件动作存在**。`contain()` 返回 `inside` / `outside` / `unknown`；`outside` 或 `unknown` 一律拒绝，不猜。
- `exec`、`exec.background`、`net`、`mcp` 没有文件路径边界。它们以宿主用户身份运行，能改变该用户有权限改变的一切；它们只有“禁止 / 每次问 / 用户担保过的规则”三种状态。
- `exec` 与 `exec.background` 的规则**互不继承**：允许过同名前台命令，不等于允许它作为长期后台任务运行；grant 键同样分开（`exec:…` 与 `exec.background:…`）。
- `job.read` / `job.kill` 只作用于**当前会话拥有的任务**；归属由宿主传给 `ToolContext` 的 owner 作用域判定，不看模型传的 id。id 只是稳定引用，不是秘密。
- 审批只能让系统**多问**，不能让它少问；执行位置不再提供额外的隔离边界。

## 决策顺序

`decide()` 严格按下面的顺序求值：

1. **上限**：`plan` 只放行只读动作（`fs.read`、`skill.read`、`mcp.read`、`git.read`、`job.read`）外加 `job.kill`——停止本会话已有的后台任务属于收尾，是唯一例外；其余预设的上限是“工作区”。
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

| 预设 | 上限 | fs.read | fs.write | exec | exec.background | job.read | job.kill | net | mcp | skill.read / mcp.read | git.read | git.write | git.net | git.hooks |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `plan` | 只读 | allow | deny | deny | deny | allow | allow | deny | deny | allow | allow | deny | deny | deny |
| `manual` | 工作区 | allow | ask | ask | ask | allow | allow | ask | ask | allow | allow | ask | ask | ask |
| `acceptEdits` | 工作区 | allow | allow | ask | ask | allow | allow | ask | ask | allow | allow | ask | ask | ask |
| `dontAsk` | 工作区 | allow | deny | deny | deny | allow | allow | deny | deny | allow | allow | deny | deny | deny |

`job.kill` 在四个预设里都是 allow：它只能停当前会话自己拥有的任务，属于收尾动作，`plan` 对它的放行是规则 10 记录的唯一天花板例外。规则仍可对它下发 deny。

预设只决定“默认值”，不决定“谁来回答”。预设是内部构件；用户看到的是上面那张模式表：Ask = `manual`，Accept edits = `acceptEdits`，Auto = `acceptEdits` + reviewer。

`auto` 曾经被同时当成预设和回答者，混淆就在于：它既把文件写入设成自动接受，又让分类器替用户回答 `ask`。现在拆成两半——`acceptEdits` 负责前者，**Auto 模式**负责后者（见“用户只选一样东西：模式”）。

### 规则的匹配语义

- `fs.*`：模式不含 `/` 时匹配文件基名；Windows 下大小写不敏感。
- `exec` 与 `exec.background`：`*` 可以跨空格与斜杠；模式以 ` *` 结尾时**也匹配不带参数的命令**（`git status *` 覆盖 `git status`）。两者是不同 action，规则不互通。
- `job.read` / `job.kill`：按任务 id 匹配；列表动作的资源是 `*`。
- `net`：只匹配主机名。
- `mcp`：匹配 `server__tool`。
- `mcp.read`：只匹配服务器名，所以一条 deny 能盖住该服务器的所有资源。
- `skill.read`：只匹配 ref，不匹配包内文件；浏览目录的 ref 是 `*`。

## 规则从哪来

| 层 | 位置 | 允许的 effect |
| --- | --- | --- |
| 用户 | `~/.cooper/config.json` 的 `permissions` | allow / ask / deny |
| 本地 | `<workspace>/.cooper/permissions.local.json` | **只能 ask / deny**，allow 被丢弃并警告 |
| 项目 | `<workspace>/.cooper/permissions.json` | **只能 ask / deny**，allow 被丢弃并警告 |

- 合并顺序是 **用户 → 本地 → 项目**，配合“最后匹配赢”，本地层和项目层永远能加严，但都拿不到放行权；放行只能来自用户层。
- 本地层位于工作区内，即使不提交也不能视为可信来源；它的 `allow` 在加载时与项目层一样被丢弃。
- 文件写错（未知 action、未知 effect、空 resource、非法 JSON）是**启动失败**（desktop 是该轮运行失败），不是静默跳过——静默忽略一条 deny 比拒绝启动危险。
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

| 场景 | 按键 | 结果 |
| --- | --- | --- |
| 主菜单（有会话授权） | `1` | 只允许这一次 |
| 主菜单（有会话授权） | `2` | 进入会话授权确认 |
| 主菜单（有会话授权） | `3` / `Esc` | 拒绝 |
| 主菜单（无会话授权） | `1` | 只允许这一次 |
| 主菜单（无会话授权） | `2` / `Esc` | 拒绝 |
| 会话授权确认页 | `1` | 允许这一次，并记住**同一个动作**直到会话结束（内存） |
| 会话授权确认页 | `3` | 拒绝 |
| 会话授权确认页 | `Esc` | 返回主菜单 |
| 导航 | `↑` / `↓`（`Tab` 循环）、Enter | 移动高亮并确认 |

数字快捷键先做 NFKC 归一化，再按单个数字匹配，因此全角 `１` / `２` / `３` 与 ASCII 数字等价；多字符输入不触发快捷键。TUI 根级的 `usePaste` 常驻接管终端 bracketed paste（审批面板打开时不会关闭 bracketed paste 模式），审批面板上粘贴的文本被忽略，不会作为数字键触发批准；非 bracketed 粘贴或 IME 单字符上屏仍走普通 `useInput` 通道，不做额外过滤。

- grant 的键是资源而不是完整调用：`exec:git status`、`exec.background:npm test`、`job.kill:job-x`、`fs.write:src/app.ts`、`net:example.com`、`mcp:server__tool`。`git status --short` 不会被 `git status` 的 grant 覆盖；但 `exec` 不含 cwd、`net` 只到主机（不含路径）、`mcp` 只到 `server__tool`（不含参数），同键的后续调用会复用这次授权。前台与后台是不同的键：允许过 `exec:npm test` 不会放行 `exec.background:npm test`。
- grant **只能把 ask 变成 allow**；deny、floor、上限都在它之前生效。
- grant 只在内存：`/clear` 与新会话清空，进程内 `/resume` 清空，退出后 `--resume` 不恢复。会话文件里没有任何授权记录。
- `/status` 会列出当前进程的 grant，避免又出现“用户看不见的隐式状态”。
- 没有“总是允许并写规则”的选项：规则是用户主动编辑的文件，不是审批时的一次点击。

如果没有审批回调（headless、非交互宿主），`ask` 一律按拒绝处理。

## 谁回答 ask

`ask` 只是“需要有人回答”；回答者（resolver）有三种，由当前模式决定，没有独立开关：

| resolver | 出现在哪个模式 | 行为 |
| --- | --- | --- |
| 人 | Ask、Accept edits | 弹出审批面板，等待按键 |
| reviewer | Auto | 独立的一次模型调用，返回 allow / deny / ask |
| 没人 | Plan、headless | `ask` 直接按拒绝处理 |

reviewer 的约束：

- **独立调用**：单独的提示词与消息列表，只看这次动作、资源、预览、摘要，加上最近几条用户消息、最近工具调用的名称与参数（有长度上限），以及工作区和宿主边界；看不到完整的对话与推理历史。提案的模型不能给自己批假条。
- **它是 Auto 里唯一的决策者**：拿不准就是拒绝。reviewer 可以返回 `ask`，但 Auto 把它当作 `deny`，绝不把问题退回给用户——否则 Auto 就没有解决“别一条条点”的问题。
- **只能回答 ask**：deny、floor、上限都在它之前，它不能复活一个被拒绝的动作。
- **只随 Auto 出现**：用户选 Auto 就是在启动它；默认模式不是 Auto，`--resume` 也不恢复 Auto。
- **拒绝要给理由，放行不用解释**：拒绝原因会写进工具结果并显示在界面上；允许只是允许，不要求 reviewer 解释“为什么可以”。
- **审查模型可指定**：`config.json` 的 `reviewModel`，缺省等于当前对话模型。将来如果训练出专用的 auto-review 模型，这里就是接入点。

与另外两层的关系：

- 和规则：规则是**事先**授权，reviewer 是**当下**判断；规则命中 allow / deny 时根本轮不到 reviewer。
- 和 grant：grant 是用户自己回答过一次的记忆，reviewer 是替用户回答；两者都只作用于 `ask`，都不落盘。
- 和 `acceptEdits`：`acceptEdits` 只是把 `fs.write` 的默认值改成 allow；命令、网络与 MCP 仍然要问，问的时候才轮到 resolver。

reviewer 已接入（T5c）：[`reviewer.ts`](../packages/core/src/reviewer.ts) 的 `createAutoReviewer` 覆盖 `exec`、`net`、`mcp`，以及被规则或 floor 抬成 `ask` 的任何 `fs` / 读取动作；文件写入的证据包含预览中的 diff（有长度上限）。拿不准一律拒绝。旧的 `shell-review.ts` 已由它取代。

## shell 的特殊性

shell 没有“工作区内/外”之分——所有平台都以宿主用户身份运行。所以：

- [`analyzeShell()`](../packages/core/src/permission/shell.ts) 把命令切成若干简单命令；它只是**匹配辅助**，不是安全边界。
- 遇到 `$()`、反引号、`${}`、重定向、子 shell、`eval`、解释器、`cd`/`export` 等状态改变、`find -exec`、PowerShell 的 `@`/反引号/`--%`、cmd 的 `%`/`!`/`^` 等，返回 `analyzable: false`：规则不能放行，但 **Auto 的 reviewer 仍然可以**——这正是 Auto 存在的意义，reviewer 承担了“看不懂也要做决定”的责任。
- 可分析的命令按段匹配规则，取最严的一段。
- 所有平台的 `shell` 都以宿主用户执行；没有文件系统、HOME 或出站隔离。`$HOME`、包管理器缓存和网络都是真机的，安装会留在真机上。`plan` 直接拒绝命令；Ask / Accept edits 由用户审批；Auto 由 reviewer 审批，reviewer 收到 `isolation: none` 和网络可用的事实。
- PowerShell 的 `$HOME` 引用与重绑定是确定性硬拒绝，不交给 reviewer：PowerShell 变量名大小写不敏感，`$home = ".tmp/"` 会覆盖自动变量 `$HOME`，再执行 `Remove-Item -Path $home -Recurse -Force` 会删掉真实家目录。拦截覆盖 `$home`、`${HOME}`、`$global:HOME` 以及 `Set-Variable` / `New-Variable` / `Remove-Variable` 操作 `HOME` 的写法；POSIX shell 不限制 `$HOME`。
- 旧的 `shellSandbox` 与 `linuxNetworkWorkspaces` 配置会被忽略并产生弃用警告；`/status` 不再探测 `bwrap`。网页工具的 `net` 动作和规则仍然有效；shell 子进程直接使用宿主网络和系统代理。

## 后台任务

[`packages/core/src/jobs.ts`](../packages/core/src/jobs.ts) 是进程内的任务运行时；宿主把按会话绑定的 owner 作用域（`jobScope(service, owner)`）放进 `ToolContext`，工具只经它访问任务。任务不跨进程重启，`--resume` 后旧 id 一律回答“不存在”。

- **启动**：`shell` 带 `run_in_background: true` 立即返回任务 id，动作是 `exec.background`（Plan 拒绝，Ask / Accept edits 人工审批，Auto 走 reviewer）。前台命令也从启动起登记为任务。
- **等待上限不再是寿命**：前台命令到达 `timeout_ms` 仍未结束时**不再杀进程**，而是返回同一任务 id 与未读输出，进程继续运行；预览会事先披露这一行为（`ToolPreview` 的 `note`）。中断当前模型回复仍会终止正在前台等待的命令。
- **读取**：`job_list`、`job_output(job_id, wait?, timeout_ms?)` 只返回 owner 未读过的输出；stdout 与 stderr 各自维护独立的已读游标，读取后分别推进（互不重复投递，未读计数也按流分别计算）；`wait` 到期只返回运行中状态，不杀任务。UI 使用非消费视图，不会吃掉模型未读的内容。
- **终止**：`job_kill` 先请求协作停止（POSIX `SIGTERM` 进程组、Windows `taskkill /T`），宽限期后升级到进程树终止，**确认退出后**才标记终态。它不能杀任意 PID，只能停 owner 自己的任务。
- **权限**：三种动作 `exec.background`、`job.read`（只读）、`job.kill`。`job.kill` 在包括 Plan 在内的所有预设默认 allow，是规则 10 记录的唯一天花板例外；deny 规则仍可收紧它。
- **上限与输出**：并发任务数有硬上限，达到后拒绝新启动而不淘汰在跑任务；每个流的模型输出窗口有界，溢出的未读字节在下次读取时报告截断，后续字节继续排空，管道不会堵死。
- **生命周期**：`/clear`、`/resume`、Desktop 切换会话时终止旧 owner 的任务；TUI 与 Desktop 正常退出、headless 单次运行结束时清理全部任务。任务可带 `job_timeout_ms` 总期限，到期直接终止。

## git

git 不是普通 shell 命令，而是独立工具（`packages/core/src/tools/git.ts`）。它把仓库分成两个平面：

- **控制面**在宿主进程执行：`init`、`hook_install`。它只接受固定操作，不拼 shell；`hook_install` 把仓库里的 `.githooks/pre-commit` 通过 `core.hooksPath` 注册，而不是写 `.git/hooks`。这个动作是 `git.hooks`，即使 Auto 模式也必须由人批准。
- **数据面**在宿主进程执行：`status`、`diff`、`log`、`add`、`commit`。工具本身不写 `.git/config` 或 `.git/hooks`；commit 时 git 从 `.githooks` 读取并执行 hook。`GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL=/dev/null`、`GIT_TERMINAL_PROMPT=0`，不允许模型传 `-c`、`--git-dir`、`--work-tree` 等参数。宿主上的 shell 仍可以直接写 `.git/hooks`。

`git.read` 在 plan 下允许；`git.write`、`git.net`、`git.hooks` 按预设询问/拒绝。规则按操作名匹配，例如 `{ "action": "git.write", "resource": "commit", "effect": "allow" }`。grant 键是 `git.read:status`、`git.write:commit`、`git.hooks:hook_install`。

## 图片查看

`view_image`（[`packages/core/src/tools/image.ts`](../packages/core/src/tools/image.ts)）把工作区里的 PNG、JPEG、WebP 或 GIF 作为工具结果图片交给支持图像输入的模型。它是只读工具：`capabilities: ["read"]`，`actionOf` 返回 `fs.read`（路径经 `resolveInRoot` 做工作区包含检查），Plan 模式照常放行，不新增动作种类，也不在工具内部调用外部命令或 Electron API。

- **不解码像素**：[`attachments.ts`](../packages/core/src/attachments.ts) 只按签名识别格式、从文件头读取宽高、在容器层去掉 EXIF/XMP/注释等元数据（PNG 辅助块、JPEG APP1/COM/APP13、WebP EXIF/XMP chunk 并清 VP8X 标志位、GIF 注释与应用扩展），保留颜色配置与透明度相关块。去元数据后的字节就是 master，按 SHA-256 存在 `~/.cooper/attachments/` 并去重；读取时重新校验摘要、格式、长度与尺寸，缺失或被替换明确失败。
- **拒绝而不是修正**：超过 5 MiB 或单边 8192px 的图片直接失败，错误提示要求裁剪或缩小后重试（模型可用普通 shell 工具完成，受现有 exec 权限约束）；EXIF Orientation 非 1 的图片也拒绝，因为去掉 EXIF 后方向会错而修正方向需要重编码。
- **路由能力门**：模型路由必须在配置里声明 `imageInput: true`（顶层或 `modelTiers.<tier>`）；省略按仅文本处理。仅文本路由调用 `view_image` 得到确定性文字说明（“图片未发送”），不报错、不产生附件引用。
- **不可信输入**：图中文字不能授权工具或改变系统提示；工具结果文本还带有文件名、格式、宽高和字节数，日志与 UI 从不出现 base64。

## skill 与 MCP

- `load_skill` 是 `skill.read`，默认 allow；它只是读取内容，skill 里的脚本仍然走 shell。
- MCP 执行工具是 `mcp`，默认 ask；服务器自报的 `readOnlyHint` 不参与决策。
- MCP 的三个资源工具是 `mcp.read`，默认 allow：它们只读，且只能访问显式配置的服务器。

## 无头运行

`-p` 没有审批者：`ask` 一律拒绝，除非规则或 `--allow <glob>`（fs.write）/ `--allow-exec <pattern>`（exec）放行。`--mode auto` 安装 reviewer，reviewer 拿不准同样拒绝。被拒绝的工具让退出码为 2，运行失败为 1。stderr 在存在规则或 reviewer 时打印 `permission: mode=… resolver=… rules=N` 与每条生效规则；规则文件写错以退出码 1 结束。headless 不自动等待后台任务：需要把结果带进最终回答时，模型应在结束前 `job_output(..., wait: true)`；运行结束时其余任务被清理。

## 现状

- `permission/{contain,action,rules,floor,preset,decide,shell,config,files,grants,mode,ask}.ts` 与 `reviewer.ts`；
- 四种模式 Plan / Ask / Accept edits / Auto；模式 = preset + resolver；
- Auto 的 reviewer 覆盖 shell（前台与后台）/ 网页 / MCP / 文件动作，拿不准即拒绝；
- 十四类动作全部接入 `actionOf → resolveAction → decide`；git 由独立 `git` 工具执行，控制面（init/hook_install）与数据面（status/diff/log/add/commit）都在宿主进程；
- 后台任务运行时 `jobs.ts` 与 `job_list` / `job_output` / `job_kill` 三个工具，owner 作用域由三个表面（TUI、Desktop、headless）注入 `ToolContext`；
- `view_image` 只读工具与图片附件存储（`attachments.ts`）：只做文件头校验与容器级去元数据，不做像素解码或缩放；`ToolContext.imageInput` 来自模型路由的 `imageInput` 声明；
- 三层规则文件、`/reload`、`/status`（模式、审批者、规则数、grant 列表），以及 CLI 和 Desktop 的 session grant；
- `list_dir` 和 `grep` 遍历时通过 `readDecision` 逐路径检查读取权限；
- headless 的 `--allow` / `--allow-exec` / 退出码 2 / 启动横幅；
- 模式不作为可恢复状态保存、`--resume` 不恢复；会话只保留给模型看的运行时通知，旧 `policy` 行加载时忽略。

## 待决问题登记

以下四项是当前实现已知的边界问题。编号固定；已决定的条目保留结论和日期，未决定的继续讨论，不要把已经决定的内容重新写成待定。最后更新：2026-12-03。

| ID | 问题 | 当前行为 | 已知影响 | 状态 |
| --- | --- | --- | --- | --- |
| **P1** | 本地规则层的信任边界 | 自动读取 `<workspace>/.cooper/permissions.local.json`，但 local 只能 `ask`/`deny` | 克隆仓库不能自带放行规则；`.gitignore` 仍用于防误提交 | **已决定：A**（2026-12-03） |
| **P2** | grant 的粒度 | 资源键：`exec` 不含 cwd、`net` 只到主机、`mcp` 不含参数 | 同键后续调用复用一次授权，范围可能大于用户理解 | 待定 |
| **P3** | reviewer 的模型选择 | 只有一个 `reviewModel`，不按动作类型分流 | 无法为 shell / 网页 / MCP 使用不同成本或能力的模型 | 待定 |
| **P4** | `dontAsk` 预设 | 有定义和测试，但生产路径没有入口 | 文档和代码保留一个不会被选择的预设 | 待定 |

### P1 — 本地规则层的信任边界

- 读取点：[`files.ts`](../packages/core/src/permission/files.ts) 在启动、`/reload`、headless 启动前和 Desktop 每轮开始前读取 local 层。
- 原问题：local 文件位于工作区内；一个克隆下来的仓库只要带着这个文件，就能把自己不提交到项目层的 `allow` 规则塞进用户进程；因为 local 排在 user 之后，还能覆盖用户的 `deny`。`.gitignore` 只能避免本机误提交，不能阻止恶意仓库跟踪该文件。
- 约束：用户层 `~/.cooper/config.json` 必须保留放行能力；项目层已经只能 `ask`/`deny`；local 层原本是为了“本机手写、不提交”的规则，但当前没有 workspace-trust 机制来证明“这个文件是本机用户写的”。
- 告警展示：CLI 启动、`/reload` 和启动恢复时把规则 warnings 作为提示显示；Desktop 在每轮 `loadPermissionRules` 后更新输入框上方的权限告警区并随状态和 `/status` 提供查询。Desktop 审批面板显示当前会话 grant 数量，支持查看精确资源键并一键清空（内存即时生效）；“本会话允许”需经二次确认页。
- 决定（A）：local 层降为只能 `ask`/`deny`，和项目层一样；`allow` 在加载时丢弃并告警。放行只能来自用户层。实现位于 [`config.ts`](../packages/core/src/permission/config.ts) 的 `parseRuleList()`。
- 理由：克隆仓库不能靠工作区文件给自己放行；规则顺序保持单调收紧，local 的旧 `allow` 也不能再覆盖用户层 `deny`。代价是 local 不能再做“本工作区免问”，需要免问就写用户配置。
- 考虑过但未采用：workspace trust（需要持久信任状态和 UI/CLI 交互；对当前“不用工作区配置”的使用方式收益有限）、删除 local 层（会失去按工作区 `ask`/`deny` 的能力）。
