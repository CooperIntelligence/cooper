# 交接：权限重构（2026-11-27 下午）

**设计总览（权威）**：[`docs/tools-and-permissions.md`](../docs/tools-and-permissions.md) —— 已按当前实现重写，
包含动作、决策顺序、预设、三层规则、审批与 grant、shell/skill/MCP 分类、迁移进度。
本文件只记录进度与待办，设计细节以那页为准。

## 当前状态

- 全量测试：**641 passed / 2 skipped**（core 453 + CLI 157 + desktop 31）。
- `npm run typecheck`：四个 workspace 全过。
- 产品行为：五类动作全部走 `decide()`；没有 `actionOf` 的工具只能是只读，否则拒。
- **规则已经生效**：用户层从 `~/.cooper/config.json` 的 `permissions` 读，
  工作区层读 `<ws>/.cooper/permissions.local.json` 与 `<ws>/.cooper/permissions.json`
  （项目层只能 ask/deny）。CLI TUI 启动与 `/reload` 时读取，headless 启动前读取
  （坏文件退出码 1），desktop 每轮读取。
- **session grant 已实现**：审批面板的 `a` 是“本会话内允许同一条动作”，只存内存，
  `/status` 可见；`/clear` 与 `/resume` 清空，进程退出/重启不恢复。
  没有“总是允许并写规则”的选项。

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
| T5b-1 | SessionGrant：本会话精确授权，内存，`/status` 可见 |
| T5c | 四模式 `permission/mode.ts`；Auto 的 reviewer；`resolveAsk`；`reviewModel` |

## 已定的决策

1. **三个问题 + 一个回答者**：能不能（`contain`/上限）、说过吗（规则）、问不问（预设）、
   问的时候谁答（resolver：人 / reviewer / 没人）。
2. **预设**：`plan / manual / acceptEdits / dontAsk`；没有 `auto` 预设。
   `auto` 原来的功能不是预设，而是“ask 的回答者”——它以 reviewer 的形式回来（T5c），
   不再混进预设表。
3. **floor 绝对**：`.git`、`.cooper`、`.env*`、`AGENTS.md` 只能被加严。
4. **shell 无内外之分**：分段器是匹配辅助，不是边界；不可分析就不让规则放行。
5. **规则三层**（`TICKETS/T5.md`）：
   - 用户 `~/.cooper/config.json` 的 `permissions`：allow/ask/deny；
   - 本地 `<ws>/.cooper/permissions.local.json`：allow/ask/deny（手写，不再由审批写入）；
   - 项目 `<ws>/.cooper/permissions.json`：**只能 ask/deny**，allow 在加载时丢弃；
   - 合并顺序 user → local → project（last match wins，项目层永远能加严）；
   - 规则文件写错 = 启动失败，不静默跳过。
6. **没有“总是允许”**：审批只有一次、本会话、拒绝；session grant 只存内存、精确匹配、
   `/clear` 与 `/resume` 清空、进程退出即失效，绝不写会话文件（resume 不恢复）。
7. **headless**：`dontAsk` + `--allow` / `--allow-exec`，ask 一律 deny，退出码 2，
   启动横幅列出规则；`--mode auto` 启用 reviewer（T5c）。
8. **批准只认 approver**：动作类工具不再看 `PermissionPolicy.interactive`。
9. **reviewer 是 Auto 里唯一的决策者**：独立调用；拿不准 = deny，绝不退回用户；
   只能回答 ask；拒绝给理由、放行不解释；模型由 `config.json` 的 `reviewModel` 指定。
   目前覆盖 shell / 网页 / MCP / 文件动作；拿不准即拒绝。
10. **旧会话不迁移。** 历史文件里的 `policy: "auto"` 按“不恢复”处理（已有行为）；
    `isModeName` 只接受当前四个模式，未知/旧值在加载时跳过。是否进一步放弃旧
    会话格式（v1）由用户决定；在此之前不做迁移代码。

## 未完成

### T5b-2（headless 契约）

- `--allow <glob>`、`--allow-exec <pattern>` 生成 `prompt` 来源的规则；
- 退出码 2、stderr 启动横幅列出预设、resolver 与全部生效规则。

### T5c（ask resolver / reviewer）— 已完成（shell）见已完成表

### T6（宿主收口 + 文案，剩余部分）

- 旧会话 `policy: "auto"` 加载时迁移到 `acceptEdits` 并提示一次；
- `/status` 显示当前 resolver（Auto · reviewer / Ask · user）；
- 移除 `autoAvailable` 残留（ipc/renderer/runtime 已不使用）；
- 桌面文案最后一轮：`Ask · Sandboxed shell` 只在沙箱确实可用时出现。

### T7（清理与文档，剩余部分）

- 删 `permissions.ts` 并把 `mode` / `sandboxPlatform` 变成 `RunAgentOptions` 的显式参数；
- 文档已重写（`docs/tools-and-permissions.md`）、`AGENTS.md` 已重写、设计 note 已转
  implemented（`implemented/architecture/2026-11-26-permission-action-model.md`）。

## 已知问题

- `permissions.ts` 仍被 `session.ts`（持久化 policy）、`runtime-notice.ts`、`tool.ts` 引用，
  T7 才能删；
- `list_dir` / `grep` 没有 `actionOf`，靠只读兜底放行；
- desktop 审批面板只有 allow / deny，还没有 session grant 按钮（runtime 传 grants 即可接入）；
- Codex 的 `npx` 在 PowerShell 里被 AuthorizationManager 拦截，Codex 会自动改走 `cmd.exe`。

## 待复议的设计点

1. 不可分析的命令是否允许“字面整条”allow 规则？（Windows 上 `$env:X`、`> out.txt` 现在永远每次都问）
2. 本地规则文件的必要性：现在没有“总是允许”，它只用于手写规则，是否还值得保留这一层？
3. `/permissions` 查看 UI 是否要做。

## 下一句话

> 设计以 `docs/tools-and-permissions.md` 为准。下一步：T5b-2（headless flags），
> 然后 T7 收口；T5c-2（reviewer 覆盖 net/mcp）可随后。
