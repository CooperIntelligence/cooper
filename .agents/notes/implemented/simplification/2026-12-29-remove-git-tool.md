# Agent Note: Remove the Built-in Git Tool

Status: implemented

## Problem

内置 `git` 工具于 2026-12-13 引入（合并前的 `implemented/architecture/2026-12-13-git-tool.md`），当时的动机是：普通 shell 权限只能看到一条命令字符串，难以区分 `git status` 和改写 `.git/hooks` / `.git/config`；而沙箱若把 `.git` 设为只读会让 git 无法写 `index`/`objects`/`refs`，全放开又会留下 hook 持久化面。工具因此想提供结构化参数（不拼 shell、不传 `-c`），并用 `hook_install` 通过 `core.hooksPath` 安装仓库跟踪的 `.githooks` hook，避免直接写 `.git/hooks`。维护者实践中还希望它隔离对 SSH 密钥等凭据的沙箱摩擦。

但同一天合入的 [Host Shell Execution](../architecture/2026-12-13-host-shell-execution.md) 已经把 Linux 的 shell（以及该工具本身）改为直接在宿主以当前用户执行。长期实践暴露出这个独立工具既不提供真实隔离，又制造额外摩擦：

- **隔离前提不存在**：`git` 工具的数据面与控制面都在宿主进程直接 `execFile`；普通 shell 也在宿主 `spawn`，没有 OS 沙箱阻止 shell 写 `.git/hooks` 或读取 SSH 凭据。工具原 Note 自己承认「宿主上的普通 shell 命令……仍可以直接写 `.git/hooks`」，保护只约束愿意主动用该工具的路径。文件工具对 `**/.git/**` 的 `fs.write` floor 依然存在，但它管不到 `exec`。
- **覆盖面残缺、远程能力从未实现（原 Note 明示的覆盖缺口）**：工具只有 `status`、`diff`、`log`、`add`、`commit`、`init`、`hook_install` 七种操作，缺 `branch`/`switch`/`checkout`/`merge`/`rebase`/`restore`/`stash`/`show`/`fetch`/`pull`/`push` 等。`git.net` 动作类型仅作预留，`fetch`/`pull`/`push` 从未暴露。涉及远程、SSH 密钥或其余子命令时模型必然退回 shell，于是一个仓库长期存在两套 git 入口。
- **双轨权限互相矛盾且可绕过**：`git.read` 在所有预设默认 `allow`，而 shell 跑 `git status` 是 `exec`（Ask 下 `ask`、Plan 下 `deny`）；反之工具里的 `git add`/`git commit` 走 `git.write` 审批，模型在 shell 里执行同样命令却只受 `exec` 策略与 reviewer 约束，`git.write` 关不住任何东西。规则文件解析器 `permission/config.ts` 也从未把 `git.*` 列入合法规则 action（文档却写了 `git.write` 规则示例，属于文档与代码不一致）。专用 `requiresHumanApproval()` 仅服务 `git.hooks` 一个动作。
- **触发线上硬故障的参数 schema**：根 schema 用 `z.discriminatedUnion("operation", ...)`，`z.toJSONSchema` 产出根级 `{"oneOf":[...]}` 而没有根 `"type": "object"`。Kimi Code 订阅网关（如模型 `k3.2-flash`）要求 `tools.function.parameters.type` 必须为 `"object"`，每次请求携带该工具列表都会返回 HTTP 400，导致连普通问答也无法发起。OpenAI 等较宽松的端点不拒根 `oneOf`，所以问题长期潜伏。

## Decision

删除内置 `git` 工具及全部 `git.*` 权限动作，git 统一作为普通命令经 `shell` 工具走 `exec`（前台）或 `exec.background`（后台）权限路径，由现有预设、规则、session grants 和当前模式的审批者（人工或 Auto reviewer）求值。AGENTS.md 第 10 条 Plan 禁命令上限不变，因此 Plan 模式不再执行任何 git 命令。文件工具 `**/.git/** fs.write → deny` 的内置 floor 保留不动。系统提示不再引导使用 git 工具或 `hook_install` / `.githooks` 约定。审批循环里的 `requiresHumanApproval` 特判随唯一使用方（`git.hooks`）一并删除，导出类型/API 不再包含 `GitAction`、`gitTool` 与 `requiresHumanApproval`。

原 Note（`2026-12-13-git-tool.md`）的全部独立论点、被否方案、覆盖缺口与已知代价已并入本 Note，原文件按功能移除合并规则删除；它与 `2026-12-13-host-shell-execution.md` 是部分取代关系，后者保留并同步事实。

### 放弃的能力

- **Plan 模式下的免审批只读 git 查看**：原先 `git status`/`diff`/`log` 以 `git.read` 在 Plan 默认放行，删除后 Plan 下看不到仓库 git 状态，模型只能靠文件读取理解工作区。维护者在「全删统一走 shell」与「保留只读子集」之间明确选择了前者。
- **结构化 argv 与环境隔离**：固定参数（如 `--no-ext-diff`/`--no-textconv`）、执行时禁用全局 git 配置（`GIT_CONFIG_GLOBAL` 指向空设备文件）、禁止模型传 `-c`/`--git-dir` 等结构化保证消失，改由 shell 命令字符串加审批/reviewer 把关；shell 下的 git 直接使用用户真实全局/本地 git 配置与身份，不再单独读 `user.name`/`user.email`。
- **结构化审批预览与 hook 安装保护**：`commit` 的暂存区 stat/状态预览、`hook_install` 的内容预览与「必须人工、Auto reviewer 不可代批」保证、以及 `git.read:status` 等形式的精确 grant 键一并取消。仓库原有的 hooks 仍由用户自己的 git 配置与 shell 行为决定，Cooper 不再代管 `core.hooksPath`。

### 恢复条件

只有在以下情形之一重新成立时才考虑恢复独立 git 入口：重新引入了真实的 OS 级执行沙箱，使 shell 与结构化 git 工具的执行/凭据暴露面产生实质差异；或宿主外部强制策略需要在协议层区分 git 写操作与普通 shell。任何重新引入的工具参数 schema 根节点都必须显式声明 `"type": "object"`，且在面向 Moonshot/Kimi 等 MFJS 严格网关时避免依赖未经确认的裸根 `oneOf`。

## Alternatives considered

**保留工具，只修 schema（把根 `oneOf` 拍平成扁平 object + `enum`）**。这是 OpenClaw 等客户端验证过的修法，能消除 Kimi 的 400。但它只治表：7 个操作的残缺覆盖、`git.net` 空预留、shell 双轨审批与可绕过的 `git.write` 仍然存在，仍要为一套低价值入口维护 schema、预览和权限分支，因此被放弃。

**保留只读 git 子集（或保留 `git.read`）以保住 Plan 能力**。能保留 Plan 下查看 `status`/`diff`/`log` 的便利，但代价是继续保留专用工具（或特例 shell 解析）和专用动作类型，且仍与 shell 双轨并存。维护者选择接受 Plan 下不跑 git 的代价换取单一入口；AGENTS.md 第 10 条的 Plan 上限也不为此开例外。

**继续用 shell + `.git` 沙箱 denylist（原 Note 否掉的方案）**。原 Note 当时认为它无法区分 `git status` 与写 hook；在宿主无沙箱的现实下，这个区分本来就由审批/reviewer 在命令层面完成，沙箱 denylist 从未在宿主 shell 上生效，因此该理由不再成立。

**只做 `core.hooksPath` 文档、不给工具（原 Note 否掉的方案）**。工具删除后连这条引导也不再需要：`core.hooksPath` 和 `.githooks` 是普通 git 配置，交给用户仓库自身决定即可，不应由 agent 的提示词强推。

**保留沙箱内的 git、把网络/远程操作单独放开**。与宿主 shell 的长期实践冲突：沙箱与真实问题域（真实 HOME、凭据、软件安装）的摩擦已在宿主 shell 决策中被否定，不再回退到半套沙箱。

## Consequences

- 权限动作 `ActionKind` 从十四种收敛为十种（`fs.read`、`fs.write`、`exec`、`exec.background`、`job.read`、`job.kill`、`net`、`mcp`、`skill.read`、`mcp.read`），预设表、规则匹配、grant 键、reviewer 投影和 `agent.ts` 审批分支随之只剩一套 git 语义。
- 在 Ask / Accept edits 下看 git 状态从免审批变为 `exec` 审批（可由用户层规则如 `git status *` 放行，或由 Auto reviewer 判断）；headless `-p` 无审批者时按 `exec` 规则/`--allow-exec` 决定。
- 经 shell 执行的 git 会使用真实用户 git 全局配置、SSH agent/密钥和网络；被审批的 shell 命令与 git 子命令拥有同等破坏力，权限审批是唯一边界，这与现有 `shell` 完全一致。
- 模型少了一个工具选择分叉，且不再因为根级 `oneOf` schema 在 Kimi Code 端点上整轮 400；MCP 外部工具若自带根 `oneOf` schema 仍原样透传，不在本次改动范围内，属于已知残留边界。

## Verification

- `packages/core/src/tools/git.ts`、`packages/core/test/git-tool.test.ts` 已删除，`gitTool` 从 `index.ts` 的导出、`allTools` 和 `createBuiltinTools()` 移除；CLI 默认工具列表断言（`apps/cli/test/mcp.test.ts`）不再包含 `"git"`。
- `git.read`/`git.write`/`git.net`/`git.hooks` 从 `action.ts`、`preset.ts`、`decide.ts`、`grants.ts`、`reviewer.ts` 全部移除；`decide.test.ts` 与 `agent-actions.test.ts` 中的 git 动作专测删除（`agent-actions.test.ts` 中仅使用 `exec` 动作的通用 reviewer 测试替身不依赖被删工具）。
- `requiresHumanApproval` 函数与 `agent.ts` 中强制人工审批分支、`packages/host/src/system-prompt.ts` 中的 git 工具提示行均已删除；`docs/tools-and-permissions.md`、`USAGE.md` 与 `README.md` 同步为十种动作与 shell 路径，不再提供独立 git 工具作为可用能力的说明；`requiresHumanApproval` 原导出属于破坏性 API 清理，全仓源码与测试检索无残留引用。
- 无翻译对应文件或 `.i18n.yaml` 配对记录；原 Note 经全仓 `git grep` 确认无入站链接。验证命令：`npm run typecheck`、`npm test`（含 `npm run check:notes`）。

## Related

- [Host Shell Execution on Linux](../architecture/2026-12-13-host-shell-execution.md)（保留；同步移除其对内置 git 工具的事实表述）
- [Permission Action Model](../architecture/2026-11-26-permission-action-model.md)（独立：其 `.git` 条目指保留的文件写入 floor）
