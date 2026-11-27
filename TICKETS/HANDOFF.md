# 交接：权限重构（2026-11-26 夜）

## 当前状态

- 工作树：**未提交**（`AGENTS.md`、`packages/core/src/agent.ts`、`skills.ts`、`fs.ts`、`tool.ts`、`host/system-prompt.ts`、`apps/cli/src/skills.ts`、若干测试，以及新增的 `TICKETS/`、`packages/core/src/permission/`）。
- 全量测试：**491 passed / 2 skipped**（core 302 + CLI 158 + desktop 31）。
- `npm run typecheck`：四个 workspace 全过。
- 产品行为：文件工具的写操作已经走新引擎；shell / 网络 / MCP / skill 仍走旧 `PermissionPolicy`，由一个显式的临时分支兜着。

## 已完成的单

| 单 | 内容 | 主要文件 |
| --- | --- | --- |
| T1 | 边界：`contain()`，含 Windows junction/ADS/UNC/设备名/尾点/盘符相对 | `permission/contain.ts` + 16 测试 |
| T2 | 资源：`Action`、`fileAction`/`execAction`/`netAction`/`mcpAction` | `permission/action.ts` + 9 测试 |
| T3 | 决定：`rules.ts`（glob 匹配）、`floor.ts`（4 条底线）、`preset.ts`（4 预设）、`decide.ts` | + 22 测试 |
| T4a | `ToolAction`、`resolveAction()`、`read/write/edit` 的 `actionOf` | 3 文件 + 8 测试 |
| T4b | `agent.ts` 接入新引擎（仅 fs 工具），删文件工具的进程授权 | `agent.ts` + 8 测试 |
| T4c-1 | skill 的 scope 身份：`scope:name`、跨 scope 歧义、同 scope `.cooper` 遮蔽 `.agents`、anchor/目录去重 | `skills.ts` 等 + 6 测试 |

## 已定的决策（明天不要再议）

1. **三个问题**：能不能（`contain`/上限）、说过吗（规则）、问不问（预设）。只有一个 `decide()`。
2. **模式是数据**：`plan / manual / acceptEdits / dontAsk`；没有 `auto`。
3. **floor 绝对**：`.git`、`.cooper`、`.env*`、`AGENTS.md` 不允许被用户 allow 规则放松。
4. **shell 没有内外之分**：无沙箱时，shell 只有“禁止 / 每次问 / 用户担保过的命令形状”；只读集与分段分析器都是降噪，不是边界。
5. **skill 是内容，不是动作**：`/skill` 是用户输入（无动作）；`load_skill` 是只读动作（`skill.read`，默认 allow）；skill 里的脚本仍走 shell。
6. **skill 同名**：跨 scope 报歧义、要求 `project:name` / `user:name`；同 scope `.cooper` 遮蔽 `.agents`（用户主动放进 `.cooper` 的才是覆盖）。
7. **MCP**：执行工具是 `mcp`（默认 ask）；三个只读资源工具是 `mcp.read`（默认 allow，理由：投毒靠模型自身水平，权限只管动作）。
8. **headless**：`dontAsk` 预设 + `--allow` / `--allow-exec` / `--review`；ask 一律 deny；绝不恢复 `acceptEdits`。

## 未完成（明天从这里继续）

### T4c-2a（不依赖 shell 分析器）

- `ActionKind` 增加 `skill.read`、`mcp.read`；
- `Action` 增加 `SkillAction { name, file? }`、`McpReadAction { server, uri? }`；
- `resolveAction()` 支持这两类（不走 containment）；
- `preset.ts`：两类 fallback 都是 `allow`；`decide.ts` 把两类当只读（plan 下也允许）；
- `load_skill.actionOf`、MCP 执行工具 `actionOf`、三个资源工具 `actionOf`、`web_fetch`/`web_search` 的 `net` 动作；
- 测试：action-of 扩展、decide 扩展、agent 集成（MCP 默认 ask、资源默认 allow、skill 默认 allow）。

### T4c-2b（shell）

- 手写 fail-closed 扫描器：`analyzeShell(command, shell) -> { segments } | unknown`；
- 规则见上一轮讨论（引号感知切分、`$()`/反引号/`eval`/解释器/`cd` v1 均 unknown、透明包装器剥离）；
- `shell.actionOf` 接上；删 `agent.ts` 的 legacy 分支、`policyDeniedMessage`、`ordinaryWorkspaceEdit`、`reviewShellCommand`、`PermissionPolicy` 依赖。

### T5–T7

- T5：headless 契约（`--allow`、`--allow-exec`、`--review`、退出码 2、启动横幅）；
- T6：宿主收口（`index.tsx` / `app.tsx` / `runtime.ts` 去平台分支；`system-prompt`、`runtime-notice` 改用 preset + 隔离事实）；
- T7：文档重写、删 `auto`、归档旧 note、删 `permissions.ts`。

## 已知问题

- **Codex 插件不可用**：`@deepseek-ai/dsh-subagent-codex` 钉死 Codex 0.153.4，不认 `windows.sandbox="mxc"`；elevated/unelevated 在这台机器也都失败。已开 DSH 讨论 [#14373](https://github.com/deepseek-ai/deepseek-harness/discussions/14373)，等回复。
- **Codex CLI 可用**：全局 0.172.0，`~/.codex/config.toml` 已改为 `[windows] sandbox = "mxc"`；备份 `config.toml.bak-20261126-2137`、`config.toml.bak-mxc-2143`。
- **临时分支**：`agent.ts` 里 `tool.actionOf && roots` 走新引擎，否则旧路径；T4c-2b 后删除。
- **行为回归**：文件工具的“允许这个工具直到退出”已取消（规则取代）；CLI 的两个审批测试相应改为走 shell 覆盖授权路径。
- **未提交**：建议明天开始前先提交一次，作为重构基线。

## Agent notes（已同步）

- 新增 `proposed/architecture/2026-11-26-permission-action-model.md`：重写的全貌、已完成进度、剩余 T4c-2a/2b 与 T5–T7、被取代的旧决策；
- 新增 `implemented/architecture/2026-11-26-skill-scope-identity.md`：T4c-1 的 `scope:name`、歧义、同 scope 遮蔽、去重；
- 部分取代（保留并交叉链接）：`2026-11-09-runtime-permission-modes`、`2026-11-11-per-process-auto-authorization`、`2026-11-11-interactive-tool-approvals`、`2026-11-13-agent-skills`、`2026-11-23-linux-shell-sandbox`、`2026-11-20-auto-mode-tool-review`；
- 完全取代并归档封存：`2026-11-21-auto-shell-sandbox`、`2026-11-22-windows-agent-execution-policy`（`archived/manifest.json` 已追加 SHA-256，`windows-host-shell` 入链已改）；
- 机械检查：头部、状态与目录一致、`## Problem` 首节、`## Alternatives considered`、implemented 无 proposal 章节、相对链接、归档哈希，全部通过。

## 明天第一句话

> 继续权限重构：先读 `TICKETS/HANDOFF.md` 和 `TICKETS/README.md`，从 T4c-2a 开始。工作树是未提交的，先确认测试全绿。
