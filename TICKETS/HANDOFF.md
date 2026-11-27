# 交接：权限重构（2026-11-27 下午）

## 当前状态

- 全量测试：**636 passed / 2 skipped**（core 448 + CLI 157 + desktop 31）。
- `npm run typecheck`：四个 workspace 全过。
- 产品行为：五类动作全部走 `decide()`；没有 `actionOf` 的工具只能是只读，否则拒。
- **规则已经生效**：用户层从 `~/.cooper/config.json` 的 `permissions` 读，
  工作区层读 `<ws>/.cooper/permissions.local.json` 与 `<ws>/.cooper/permissions.json`
  （项目层只能 ask/deny）。CLI TUI 启动与 `/reload` 时读取，headless 启动前读取
  （坏文件退出码 1），desktop 每轮读取。

### 怎么试规则

在 `~/.cooper/config.json` 里加：

```json
{ "permissions": [
  { "action": "exec", "resource": "git status *", "effect": "allow" },
  { "action": "fs.write", "resource": "docs/**", "effect": "allow" },
  { "action": "exec", "resource": "rm *", "effect": "deny" }
] }
```

TUI 里 `/reload` 后生效；`ask` 模式下命中的命令不再弹审批。

## 已完成

| 单 | 内容 |
| --- | --- |
| T1–T3 | `contain` / `action` / `rules` / `floor` / `preset` / `decide` |
| T4a–T4b | fs 工具 `actionOf`；agent 接入（当时留了临时桥） |
| T4c-1 | skill 的 `scope:name`、跨 scope 歧义、同 scope 遮蔽、去重 |
| T4c-2a | `skill.read` / `mcp.read`；skill/web/MCP 的 `actionOf`；`actionOf` 抛错转工具错误 |
| T4c-2b | 手写 fail-closed 分段器；`shell.actionOf`；沙箱不可用先拒后问 |
| T4c-2b-3 | 删除 legacy 分支；无 `actionOf` 的写/执行/网络工具一律拒 |
| T5a-1 | `RunAgentOptions.rules`；`RuleSource` 增加 `local`；exec `git status *` 也匹配 `git status` |
| T5a-2 | `permission/config.ts`：规则文件解析与合并，项目层 allow 被丢弃并告警 |
| T5a-3 | `permission/files.ts` 三层加载；host 读 config；CLI/desktop 透传；规则真正生效 |

## 已定的决策

1. **三个问题**：能不能（`contain`/上限）、说过吗（规则）、问不问（预设）。
2. **预设**：`plan / manual / acceptEdits / dontAsk`；没有 `auto`。
3. **floor 绝对**：`.git`、`.cooper`、`.env*`、`AGENTS.md` 只能被加严。
4. **shell 无内外之分**：分段器是匹配辅助，不是边界；不可分析就不让规则放行。
5. **规则三层**（`TICKETS/T5.md`）：
   - 用户 `~/.cooper/config.json` 的 `permissions`：allow/ask/deny；
   - 本地 `<ws>/.cooper/permissions.local.json`：allow/ask/deny，"总是允许"写这里；
   - 项目 `<ws>/.cooper/permissions.json`：**只能 ask/deny**，allow 在加载时丢弃；
   - 合并顺序 user → local → project（last match wins，项目层永远能加严）；
   - 规则文件写错 = 启动失败，不静默跳过。
6. **"总是允许"**：`proposedRules` 由工具的 action 推导，界面原样展示，确认后追加到 local 文件；
   exec 每条可分析段各一条规则，不可分析则不提议。
7. **headless**：`dontAsk` + `--allow` / `--allow-exec`，ask 一律 deny，退出码 2，启动横幅列出规则。
8. **批准只认 approver**：动作类工具不再看 `PermissionPolicy.interactive`。

## 未完成

**暂停点：用户认为 T5b 之后的设计可能有问题，先不要继续实现，等讨论。**

### T5b（UI 写规则 + headless 契约，设计待复议）

- `ApprovalRequest.proposedRules` + `ApprovalOutcome` 增加 `always`；
- CLI 审批面板加 `a Always allow`（展示规则原文，确认后写 local 文件）；
- desktop 审批同语义；
- headless：`--allow`、`--allow-exec`、退出码 2、stderr 启动横幅；
- 测试。

### T6（宿主收口）

- `args.ts` / `index.tsx` / `app.tsx` / `runtime.ts` 去掉 `auto` 的平台与沙箱分支；
- `runtime-notice.ts` 的 `MODE_TEXT` 改成四个新预设；
- `system-prompt.ts` 按预设 + 隔离事实描述权限；
- 会话里持久化的 `policy: "auto"` 迁移到 `acceptEdits`。

### T7（清理与文档）

- 删 `permissions.ts`、`shell-review.ts`；
- 重写 `AGENTS.md` 硬规则、删迁移横幅；
- 文档/帮助去 `auto`；
- `proposed/architecture/2026-11-26-permission-action-model.md` 转 implemented，
  归档被取代的 note，更新 manifest。

## 已知问题

- `permissions.ts` 仍被 `session.ts`（持久化 policy）、`runtime-notice.ts`、`tool.ts` 引用，
  T7 才能删；
- `shell-review.ts` 已无调用者，随 T7 删除；
- `list_dir` / `grep` 没有 `actionOf`，靠只读兜底放行；
- Codex 的 `npx` 在 PowerShell 里被 AuthorizationManager 拦截，Codex 会自动改走 `cmd.exe`。

## 待复议的设计点（用户提出“后面的设计有问题”）

1. “总是允许”的 pattern 推导：前缀（`git status *`）还是精确整条？危险程序是否回退精确？
2. 不可分析的命令是否允许“字面整条”allow 规则？（Windows 上 `$env:X`、`> out.txt` 现在永远每次都问）
3. 本地规则文件放 `<ws>/.cooper/permissions.local.json` 是否合适，还是放用户目录按工作区哈希？
4. 是否需要 `--review` / `/permissions` UI，还是先靠手写文件。

## 下一句话

> 规则已经生效，先按 HANDOFF 里的示例试用；T5b 之后的设计等讨论后再动。
