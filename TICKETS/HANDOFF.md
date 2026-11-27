# 交接：权限重构（2026-11-27 中午）

## 当前状态

- 工作树：**干净**，基线提交 `0abf57f`（前两次为 `18a8f70`、`185709d`）。
- 全量测试：**616 passed / 2 skipped**（core 430 + CLI 155 + desktop 31）。
- `npm run typecheck`：四个 workspace 全过。
- 产品行为：文件、shell、网络、MCP、skill 五类动作都已走 `decide()`；`agent.ts` 里只剩一个临时 legacy 分支给 `list_dir` / `grep` 这类只读工具兜底，T4c-2b-3 删除。

## 已完成的单

| 单 | 内容 | 主要文件 |
| --- | --- | --- |
| T1 | 边界：`contain()` | `permission/contain.ts` |
| T2 | 资源：`Action` 及各构造函数 | `permission/action.ts` |
| T3 | 决定：规则、floor、预设、`decide()` | `permission/{rules,floor,preset,decide}.ts` |
| T4a | `ToolAction`、`resolveAction()`、fs 工具 `actionOf` | `permission/action.ts`、`tools/fs.ts` |
| T4b | `agent.ts` 接入（fs 工具），取消文件工具的进程授权 | `agent.ts` |
| T4c-1 | skill 的 `scope:name` 身份、歧义、同 scope 遮蔽、去重 | `skills.ts` 等 |
| T4c-2a-1 | `skill.read` / `mcp.read` 两类只读动作；四预设 fallback=allow；plan 上限只拦非只读 | `permission/{action,preset,decide}.ts` |
| T4c-2a-2 | `load_skill`、`web_fetch`、`web_search` 的 `actionOf` | `tools/{skill,web-fetch,web-search}.ts` |
| T4c-2a-3 | MCP 执行/资源工具 `actionOf`；`actionOf` 抛错→工具错误；只读恢复用 `isReadOnlyAction` | `mcp/{tool,resources}.ts`、`agent.ts` |
| T4c-2b-1 | 手写 fail-closed 分段器（posix / powershell / cmd） | `permission/shell.ts` + 97 测试 |
| T4c-2b-2 | `shell.actionOf`；`resolveAction` 接收 `analysis`；沙箱不可用时先拒后问 | `tools/shell.ts`、`agent.ts` |

## 已定的决策（不要再议）

1. **三个问题**：能不能（`contain`/上限）、说过吗（规则）、问不问（预设）。只有一个 `decide()`。
2. **模式是数据**：`plan / manual / acceptEdits / dontAsk`；没有 `auto`。
3. **floor 绝对**：`.git`、`.cooper`、`.env*`、`AGENTS.md` 不允许被用户 allow 规则放松。
4. **shell 没有内外之分**：分段器只是匹配辅助，不是边界；分析不出来就每次都问。
5. **skill 是内容，不是动作**：`load_skill` = `skill.read`（默认 allow），规则只按 ref 匹配。
6. **MCP**：执行工具 = `mcp`（默认 ask）；三个资源工具 = `mcp.read`（默认 allow，规则只按 server 匹配）。
7. **headless**：`dontAsk` + `--allow` / `--allow-exec` / `--review`；ask 一律 deny；绝不恢复 `acceptEdits`。
8. **批准只认 approver**：动作类工具不再看 `PermissionPolicy.interactive`（无 approver 就 deny）；`allow-session` 对动作类工具一律拒绝。

## 本轮的实质行为变化

- shell 命令不再有“本次进程内一直允许”；每次都要批准，除非有规则（规则表要到 T5 才接上）。
- `auto`（现映射 `acceptEdits`）不再自动放行 shell，也不再走 Linux 沙箱自动执行；沙箱只在批准后于工具内部生效。
- 沙箱不可用时在**提问之前**就拒绝（“The shell sandbox is unavailable”）。
- headless 的 `auto` 不再能跑 shell；T5 用 `--allow-exec` 取代。
- 为此改写的测试：`core/agent.test.ts`（沙箱用例仍待 T4c-2b-3 处理 fake tool）、`cli/test/{approval,headless}.test.tsx`、`desktop/test/runtime.test.ts`。

## 未完成（从这里继续）

### T4c-2b-3（删除 legacy 分支）

- `agent.ts`：删掉 `tool.actionOf` 为空时的 `PermissionPolicy.decide` 分支，以及 `policyDeniedMessage`、`ordinaryWorkspaceEdit`、`reviewShellCommand` 的引用；
- 兜底：没有 `actionOf` 的工具，`capabilities` 含 write/execute/network → deny（“does not describe its permission action”），否则 allow；
- 同时处理 `agent.test.ts` 的 `makeDangerTool`（补 `actionOf`）、plan 文案、删除 `allow-session` 用例。

### T5（headless 契约）

- `RunAgentOptions.rules` 接到 `decide()`；
- `--allow <glob>`（fs.write）、`--allow-exec <pattern>`、`--review`；
- 预设 `dontAsk`，ask 一律 deny，退出码 2，启动横幅列出规则。

### T6 / T7

- T6：`index.tsx` / `app.tsx` / `runtime.ts` 去平台分支；`system-prompt`、`runtime-notice` 改用 preset；
- T7：文档、删 `auto`、归档旧 note、删 `permissions.ts` 与 `shell-review.ts`。

## 已知问题

- **Codex CLI 可用**：`codex exec -s workspace-write --cd D:\projects\cooper`，`~/.codex/config.toml` 用 `[windows] sandbox = "mxc"`。PowerShell 里 `npx` 被 AuthorizationManager 拦截，Codex 会自己改用 `cmd.exe`；这不是失败。
- **`subagent_codex` 不可用**（插件钉死 0.153.4，不认 mxc）。
- `review-shell.ts` 与 `permissions.ts` 仍在，只有 `agent.ts` 的 legacy 分支引用；随 2b-3 / T7 删除。
- `list_dir` / `grep` 还没有 `actionOf`；2b-3 之后靠只读兜底，T7 可补。

## 下一句话

> 继续权限重构：读 `TICKETS/HANDOFF.md`，从 T4c-2b-3 开始；工作树干净，先跑 `npm test` 确认 616 绿。
