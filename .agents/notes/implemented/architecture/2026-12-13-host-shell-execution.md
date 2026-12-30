# Agent Note: Host Shell Execution on Linux

Status: implemented

## Problem

Linux 的 bubblewrap 沙箱只暴露工作区、每命令临时目录和一个伪造的 HOME。它挡住了一类真实任务：安装系统或用户级软件、把产物写到真机、让真机上的其他程序使用命令的结果。失败还是静默的：安装脚本写 `$HOME/.local` 会在沙箱 HOME 里成功返回，模型据此报告“已安装”，但宿主机上什么都没有。2026-12-13 的复现结果是 `/usr/local` 只读、`$HOME/.local/bin` 可写但落在 `~/.cooper/projects/<key>/sandbox/home`，宿主看不到任何产物。

一个不能改环境的执行器无法完成 Agent 的工作；而一个看起来成功、实际只改了伪造 HOME 的执行器比直接失败更糟。

## Decision

Linux 的内置 `shell` 直接以当前宿主用户执行（git 等命令也经此在宿主执行），和 Windows、macOS 一致。删除 bubblewrap 助手、沙箱 HOME、出站代理与 `network-grants`；已批准的 shell 命令使用宿主的文件系统、`HOME` 和网络。

权限引擎仍是唯一边界：`plan` 只读；`ask` / `accept edits` 由用户审批；`auto` 由独立 reviewer 审批。reviewer 收到的边界固定为 `isolation: none`、`network: outbound permitted`，即宿主权限。宿主级安装不再需要单独的“宿主通道”：它就是一个经过审批的普通命令；模型必须在收到真实输出后再声称安装成功。

旧配置中的 `shellSandbox` 与 `linuxNetworkWorkspaces` 被忽略并产生弃用警告。PowerShell 仍禁止 `$HOME` 引用与重绑定（`$home` / `${HOME}` / `$global:HOME` / `Set-Variable -Name HOME` 等）：PowerShell 变量名大小写不敏感，模型按 Unix 直觉写 `$home = ".tmp/"` 会覆盖自动变量 `$HOME`，接着 `Remove-Item -Path $home -Recurse -Force` 会删除真实家目录；这是平台语义误用，不能交给同样带训练偏差的 reviewer 兜底，必须在 host shell 层确定性拒绝。POSIX shell 不再限制 `$HOME`。

## Alternatives considered

**在沙箱旁增加独立的宿主配置通道。** 需要两套 HOME、两套 PATH、两套信任叙事；模型遇到安装会天然走宿主，审批疲劳后沙箱 HOME 只剩缓存作用。它保留了一个默认隔离，但让“这条命令改的是哪里”变成长期解释负担。

**保留沙箱，遇到主机安装时交还用户。** 这不叫 Agent：用户仍要自己复制命令、处理 sudo 和 systemd。对考试镜像可以预装，但普通真机任务无法完成。

**去掉文件系统沙箱、保留 network namespace + 代理。** 仍然需要 bwrap 或等价助手，仍然要维护 socket 桥、代理和 helper 打包；只换来一个命令可以轻易绕过的出站边界。收益不足以抵消复杂度。

**只对 Auto 保留沙箱。** 同一平台两套执行语义，Ask 与 Auto 的结果不同；用户批准的安装和 reviewer 批准的安装落在不同文件系统，更难解释。

**真实 HOME 可写 + 凭证黑名单 + 工作区级联网授权（2026-12-14 再尝试）。** 真实 HOME 让工具链和缓存可用，但黑名单必然覆盖不全，可写的 dotfile / `~/.local/bin` 形成持久化逃逸；把网络做成工作区级开关则只能二选一：不联网导致从零项目无法拉依赖，联网又把黑名单漏掉的秘密暴露给出站。挂载层补丁无法同时给出真实环境和可靠边界，最终放弃。

## Consequences

- 没有文件系统或网络隔离。一个被批准（或被 Auto reviewer 放行）的命令可以修改、删除、安装用户有权限触及的任何东西，包括真实 `$HOME`、系统目录和凭据。权限审批是唯一的安全边界。
- 子进程网络不再逐 host 审批。命令自行使用系统网络和 `HTTP(S)_PROXY`；网页工具仍走 `net` 动作、规则和审批。
- 沙箱 HOME 和 `~/.cooper/network-grants.json` 不再产生；旧的 `shellSandbox.readOnly/readWrite/env/gpu` 配置不再生效。
- 模型可以看到真实 `$HOME` 并写入；`/status` 不再探测 `bwrap`。构建与安装包不再携带 Linux 助手，考试镜像也不再安装 `bubblewrap`。
- 如果要重新引入隔离，必须作为显式能力（独立的执行面或独立的工具），不能做成 `shell` 的静默回退；并且需要重新证明它不会让主机安装表现为沙箱内成功。面向企业与云端的沙箱执行面作为独立产品路线研究，追踪在 CooperIntelligence/cooper#35。

## Related

- [Remove the Built-in Git Tool](../simplification/2026-12-29-remove-git-tool.md)（部分取代：内置 git 工具随本执行面统一到 shell 后移除）
