# Agent Note: Test Integrity and Test Seams

Status: implemented

## Problem

测试与实现容易一起漂移：为了让某个断言在测试环境跑通，生产代码可能长出一个只有测试才会走的开关、props 或分支；测试则可能只验证 mock 的行为，或者绕过真实的权限、渲染和文件系统路径。这样的测试证明不了产品行为，还会把“测试专用通道”带进发布代码。

沙箱清理后也需要重新确认：本地 shell 以宿主用户执行、移除 sandbox 后的审批边界与 PowerShell 护栏、以及 Auto reviewer 的真实边界，都应有通过生产入口执行的测试，而不是依赖已删除的替身对象。

## Decision

**生产代码不提供测试专用开关或行为分支。** 测试需要的可控性只允许两类显式接缝：

- 环境依赖通过参数注入，例如配置 home、provider、输出流、时钟；生产调用使用真实默认值，测试用临时目录或脚本化 provider。
- 进程/协议边界保留真实实现，测试通过真实文件系统、真实子进程和真实 Ink render 观察行为。

审计中移除了审批面板的 `deferUntilReady` prop（它只为 `renderToString` 测试跳过 effect），测试改为在子进程里用真实 Ink `render` 驱动 `ApprovalPanel` 并等待它完成首帧；`headless` 的注释与接口语义按生产调用改写，不再声称默认工具是“为测试准备的”。

回归测试补强：

- 宿主 shell：POSIX 命令在真实宿主环境中读取 `$HOME`；审批拒绝时命令不会启动或写入文件。
- PowerShell `$HOME` 护栏：除 `$home` / `${HOME}` / `$global:HOME` 外，拒绝 `Set-Variable` / `New-Variable` / `Remove-Variable` 重绑定，并保留合法变量名（如 `$workDir`）的放行测试。
- Auto reviewer：headless 测试断言 reviewer 证据包含 `isolation: none` 与 `network: outbound permitted`，确保边界声明与实际执行面一致。
- 平台专属测试继续通过 `it.skipIf` 显式隔离，但不作为绕过跨平台逻辑的借口；共享逻辑在默认平台路径中覆盖。

Notes 语料由 `scripts/check-notes.mjs`（`npm run check:notes`）机械检查，覆盖布局、头部与状态、章节骨架与顺序、相对链接、翻译配对与归档封印；它随 `npm test` 和 CI 一起执行。检查引入时修复了活动 note 的断链与章节顺序、归档 note 的两条错误旧哈希（冻结文件字节未改动），并同步了几份仍描述已删除 `PermissionPolicy`/旧审批按键的 note 事实。

## Alternatives considered

**在测试环境用 `NODE_ENV`/环境变量打开测试分支。** 发布代码里保留另一条执行路径，测试覆盖的就不是生产路径；环境变量还可能在生产被误设。拒绝。

**保留 `deferUntilReady` 之类的组件测试 prop。** 测试跑得快，但生产组件多了一个只为测试存在的渲染状态。改为真实 render 后测试更慢一点，却同时验证了 effect 与首帧行为。

**大量 mock 模块来隔离依赖。** mock 能快速验证调用顺序，但会掩盖真实集成，例如审批是否真的没有执行工具、文件是否真的落盘。仅在 provider/网络等外部边界注入脚本化实现，文件、子进程、权限决定使用真实代码。

**把归档哈希检查降级为人工核对。** 归档冻结是契约的核心；机械检查能立即发现错误和篡改。旧哈希记录错误应在确认字节未变后修正，而不是放宽检查。

## Consequences

- 测试稍慢：部分 UI 与审批测试需要真实 Ink render、子进程或文件系统；换来的是生产路径覆盖。
- 生产源码不包含测试专用开关，减少发布行为与测试行为分叉的风险。
- 平台差异通过显式的 skip 条件呈现，CI 需要在 Linux/Windows 上运行对应套件。
- Notes 检查会阻止格式漂移与断链；决策质量、分类是否恰当和备选是否真实仍由人工审查。
- 归档封印的旧条目从此不可修改；修复历史错误需要在变更说明中记录依据。
