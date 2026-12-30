# Agent Note: Windows 安装包不向子进程传递 RedirectionGuard

Status: implemented

## Problem

在 Windows 11 上，内部版桌面端里运行 `npm run typecheck` 和 `npm test` 失败，而同一仓库在外部终端中全部通过。根因是 `Cooper Desktop Internal.exe` 继承了 Inno Setup 安装器的 `RedirectionGuard`（`EnforceRedirectionTrust=1`）。开启该策略的进程无法遍历由普通非提升权限进程创建的符号链接或 junction，错误在 Node 中表现为 `UNKNOWN`（`errno=-4094`）。工作区链接 `node_modules/@cooper/*` 无法解析，连带 `tsc` 找不到 `@cooper/*`、路径包含测试失败、Vitest `realpath` 错位使 `vi.mock` 失效并打到禁用端口。

触发条件在打包配置中叠加出现：Inno Setup 自 6.7.0 起默认对 Setup 自身开启 `RedirectionGuard`；在 `[Setup] PrivilegesRequired=lowest` 下，官方文档表示 Setup 结束时通过 `[Run]` 的 `postinstall` 标志启动的进程仍会继承该缓解策略（官方记录为尚未修复的限制）。桌面脚本同时满足这两个条件，应用安装结束自启动后一直带着该策略运行；即使关闭安装器再关掉桌面窗口，只要主进程未从资源管理器等干净父进程重启，其派生的 shell 和测试将始终受到影响。原 CI 打包冒烟测试只使用 `/VERYSILENT` 安装，且 `[Run]`携带 `skipifsilent`，完全跳过了这条启动路径。CLI 安装包同样在 `ssPostInstall` 用 `Exec` 启动 launcher 和 PowerShell，子进程也会继承该策略。

## Decision

`scripts/windows/cooper-desktop-setup.iss` 与 `scripts/windows/cooper-setup.iss` 的 `[Setup]` 均显式设置 `RedirectionGuard=no`，禁止安装器进程自身开启 `RedirectionGuard`，使安装期间 `Exec` 与安装结束 `postinstall` 启动的子进程默认继承 `EnforceRedirectionTrust=0`。CI 的 `package-validation.yml` 在 `inno-installers` 作业中运行 `scripts/windows/test-setup-redirection.ps1`：该脚本从两份 `.iss` 读取实际的 `PrivilegesRequired` 与 `RedirectionGuard` 指令编译最小测试安装包，以 `/VERYSILENT` 执行 `postinstall` 探针，断言子进程 `EnforceRedirectionTrust=0` 且能遍历现场新建的非提升权限 junction，否则使 CI 失败。

## Alternatives considered

**只改桌面 `.iss`，保留 CLI 安装器的 `RedirectionGuard`。** 两份脚本都是 `PrivilegesRequired=lowest` 的非提权安装，对权限提升边界保护收益很小，而 CLI 的 `ssPostInstall` 同样通过 `Exec` 拉起子进程，保留该策略只会留下同类隐患。

**保持 `RedirectionGuard` 开启，在应用启动时检测并自动重启为干净进程。** 进程内的 RedirectionGuard 无法通过 `SetProcessMitigationPolicy` 关闭，只能另起新进程并退出旧进程；这会引入重启循环、单实例锁、命令行参数透传等复杂度，且只覆盖桌面应用，覆盖不了安装器 `Exec` 出的 CLI 子进程。在安装器源头关闭更直接。

**要求安装结束时不要直接启动应用，或只让用户事后手动重启。** 这依赖用户记住特定操作顺序；且 `postinstall` 或 `runasoriginaluser` 在 `PrivilegesRequired=lowest` 下按官方说明仍继承该策略，不能靠标志组合消除继承。

## Consequences

安装器自身不再受 Windows `RedirectionGuard` 保护。由于两份安装包均为 `PrivilegesRequired=lowest` 的按用户安装、不做 UAC 提权，其写文件范围限于当前用户目录，放弃该缓解策略的安全代价可接受；换来的是所有由安装器直接启动或 `Exec` 出的子进程处于与资源管理器启动一致的正常文件系统遍历环境。全新构建的内部配对包和后续安装包默认不再触发本问题；CI 以行为断言防止后续误删指令或 Inno Setup 默认值变化导致回归。
