# Agent Note: Windows Host Shell

Status: implemented

## Problem

Windows 的 MXC ProcessContainer 让命令查找、运行时权限和应用包启动流程各自依赖兼容条件。开发任务即使获得批准，也可能卡在 Python、Node.js 或 PowerShell 的启动流程上。随包的普通 PowerShell 只能解决命令解释器的启动。

## Decision

Windows CLI 和 Desktop 的已批准命令以当前 Windows 用户权限启动宿主命令。原生安装包不内嵌 PowerShell：Windows 默认解析系统 Windows PowerShell，`shell` 设置在安装包与源码入口同样生效。Windows 与 Linux、macOS 一致提供 `Plan`、`Ask`、`Accept edits`、`Auto` 四种模式；受管控动作由权限引擎判定，`Auto` 由独立 reviewer 按宿主权限审查。Linux 现在同样以宿主用户执行命令；见 [Host Shell Execution](2026-12-13-host-shell-execution.md)。

本决策替代 Windows MXC 执行路径及其审批策略。 [原沙箱设计](../../archived/architecture/2026-11-21-auto-shell-sandbox.md) · [原执行与审批设计](../../archived/architecture/2026-11-22-windows-agent-execution-policy.md)

## Alternatives considered

**继续兼容 Windows MXC 的工具启动。** 自动授予工具目录读取权限只能解决一部分问题。WindowsApps 别名与 MSIX 激活还受原生启动限制。常用开发工具需要稳定地使用宿主环境。

**把 OS 沙箱作为运行 Auto 的前提。** 这会让没有沙箱或无法启动助手的环境不可用；实际采取的是权限引擎 + 独立 reviewer 对宿主动作逐次判断。真正的隔离作为独立执行面单独研究（CooperIntelligence/cooper#35），不阻塞本地 shell。

**原生安装包继续内嵌 PowerShell 7。** 内嵌运行时曾服务于被 MXC 损坏的执行路径；沙箱移除后宿主 shell 恢复可用，git-bash 问题不复存在且已由 Git for Windows 上游修复，配置 `pwsh` 时 Store 与 Program Files 安装都能正常解析。内嵌运行时还会整体覆盖用户的 `shell` 配置、禁用配置入口，并使安装包增大逾百 MB，因此随包分发被移除。重新引入前必须先解决「不覆盖用户配置」的语义。

## Consequences

获准的宿主命令具有当前 Windows 用户的文件和网络权限；PowerShell 中引用或重绑定 `$HOME` 的命令被确定性拒绝（见 [Host Shell Execution](2026-12-13-host-shell-execution.md)）。Cooper 的文件工具继续校验工作区路径。无头模式按规则与显式模式执行：`ask` 下受管控操作因无审批者被拒绝，`auto` 交给 reviewer。
