# Agent Note: Linux Shell Sandbox

Status: implemented

## Problem

Linux 的交互 Ask 原先直接启动宿主 shell，Auto 则要求一个尚未接入的沙箱。用户批准的工作区、临时目录和联网权限需要对子进程同样生效。

## Decision

Linux 通过直接调用 `bubblewrap` 执行 shell。`bwrap` 使用用户、PID、IPC、UTS 和 cgroup 命名空间隔离进程，工作区与单次 scratch 可写，系统目录只读。`HOME`/`XDG_*` 指向按工作区固定的持久沙箱主目录 `~/.cooper/projects/<workspace-key>/sandbox/home`，`TMPDIR` 指向每条命令的私有 scratch。沙箱主目录位于 Cooper 状态目录内，但只 bind `sandbox/home` 这个叶子目录，`config.json`、`sessions/`、`mcp.json`、`network-grants.json` 不在沙箱命名空间内；沙箱内的父目录是 bwrap 的临时 root，不能穿越回宿主。用户配置的 `readOnly`/`readWrite` 仍不得落在 Cooper 状态目录内——这是宿主构造的唯一例外。不同工作区互不共享。网络默认在私有 network namespace 中阻断；需要联网时经 bind mount 的 Unix socket 转到宿主机代理，由代理按真实 host/port 审批，代理凭据不进入沙箱。旧的 `network: true` 直连授权仍保留给无审批者的场景，使用 `--share-net`。

工作区内的 `.git` 可读写，`.git/hooks` 与 `.git/config` 以只读方式覆盖挂载，因此 `git status`、`git add`、`git commit` 可用，但 hooks/config 不能被命令改写。`git init` 需要写这两个路径，由宿主或第一次允许写 `.git` 的命令完成。

GPU 通过 `shellSandbox.gpu` 显式开启。WSL2 传 `/dev/dxg` 与 `/usr/lib/wsl/lib`；原生 Linux 传 `/dev/nvidia*` 或 `/dev/dri/*` 及驱动库。设备用 `--dev-bind` 绑定，只在用户明确需要 GPU 时开放。

2026-12-13：删除了 MXC SDK 依赖，改为直接调用 `bwrap`。MXC 的 bubblewrap 后端只发 `--dev`、`--bind`、`--ro-bind`，没有 `--dev-bind`，GPU 设备节点不可见；同时也无法表达 `.git/hooks`/`.git/config` 的只读覆盖。Windows 不再维护这一路径，仍使用宿主 shell。

## Alternatives considered

**继续使用 MXC Bubblewrap。** MXC 的 `gpu` 字段只存在于 WSLC 后端；bubblewrap 后端没有 device bind，GPU 无法透传。MXC 还会把命令包成一条 POSIX 命令行，设备与嵌套只读挂载都表达不了。

**直接拼装 Bubblewrap 命令。** 早期认为要自行处理命名空间、挂载冲突和取消。实际 `bwrap` 已提供 `--unshare-all`/`--share-net`、`--die-with-parent`、`--dev-bind` 和嵌套只读 bind；Rust 侧只需管理子进程、超时和输出。

**以 Landlock 自动回退。** Linux 主机上的 ABI 和可用规则可能只满足部分权限。当前使用 `bwrap`，执行器缺失或无法建立请求的权限时拒绝启动。

## Consequences

- 沙箱主目录跨命令持久：包管理器缓存和下载得以保留，agent 不必把缓存写进工作区。代价是该目录会累积文件和可能写入其中的凭据，用户需要时可手动清理 `~/.cooper/projects/<workspace-key>/sandbox`。
- 持久 HOME 也是跨命令的配置面：`.npmrc`、`~/.cargo/config.toml`、`pip.conf` 等会被后续命令读取，效果与工作区可写同类，不产生额外授权。内置 shell 以 `--noprofile --norc` 启动，不会自动执行 HOME 里的启动脚本；命令显式启动 login/interactive shell 时仍会读取它们。
- GPU 设备透传扩大了内核驱动攻击面；只在任务需要时开启，不默认开放。
- `.git/hooks`/`.git/config` 只读；需要修改 hooks 或配置时，用户必须在沙箱外操作。
- 网络出站经宿主机代理逐目标审批；非 HTTP(S) 协议暂不支持。
- 工作区中的预存硬链接与绑定挂载会让同一文件具有多个路径，挂载权限不能被描述成对所有外部 inode 的隔离。
- 宿主仍需提供可用的 `bwrap` 与对应用户命名空间能力。
