# Agent Note: Native CLI Launcher and Version Activation

Status: proposed

## Problem

Node 版本管理器会随项目切换终端的 `PATH`。Cooper 的 npm 全局安装和命令入口属于安装它的那套 Node，切换后可能无法启动 Cooper。Windows 上活跃的 CLI 进程还会占用可执行文件，更新时需要同时考虑新进程的启动和已有会话的继续。

Linux 已经有另一条分发路径：[package-linux.mjs](../../../../scripts/package-linux.mjs) 产出的扁平 tarball 把 SEA 直接放在 `bin/cooper`，由[考生镜像](../../../../docs/exam-image.md)消费。若原生安装只做 Windows，版本切换、回滚和维护命令守卫在 Linux 上就没有答案；两种布局还会让 `bin/cooper` 在托管安装里指 launcher、在 bundle 里指 SEA 本体，分叉随每次发版扩大。

## Proposal

一套可移植核心加四个平台适配点，Windows 与 Linux 共用同一布局、状态机和命令守卫。macOS 暂不纳入范围，接入时按同一张适配点表评估。

### 可移植核心

安装根布局为 `bin/`（launcher）、`versions/<版本>/`（SEA 载荷）、`current.json`（`active`、`previous`、`channel`）。launcher 从自身所在目录上推安装根；状态经同目录临时文件写入并 `sync` 后 `rename` 提交，读者只能看到旧状态或新状态。激活、回滚、通道校验、`internal` 版本归属检查与「只提交已安装版本」全部是纯文件操作，两平台共用同一份实现。

CLI 要求单次请求显式使用 `-p` 或 `--print`。`update [--check]` 和 `rollback` 在加载工作区、模型和 MCP 前分流，避免输错维护命令时误发模型请求。launcher 独立识别维护命令和未知的首个裸参数，因此把程序指向较老的构建也不会把这些参数送给模型。在线下载器接入前，更新命令明确报告当前不可用。

锁分两把。`install.lock` 由 std 的 `File::lock()` 持有，激活、回滚与安装在锁内提交状态；`run.lock` 保证安装/卸载与 launcher 启动互斥。两把锁都依赖 OS 在进程退出时回收，文件存在、时间戳和 PID 都不作为抢占依据——与[会话写入互斥](2026-11-18-session-writer-exclusion.md)同一结论，平台差异只在获取互斥的原语上。

### 平台适配点

| 适配点 | Windows | Linux |
| --- | --- | --- |
| launcher 文件名 | `bin/cooper.exe`，internal 变体 `cooper-internal.exe` | `bin/cooper`，internal 变体 `cooper-internal`；文件名校验随平台放宽 |
| `run.lock` 互斥 | Setup 以独占共享模式打开文件，launcher 打开失败即被阻塞 | 打开不构成互斥：launcher 改为 `try_lock_shared()`——共享锁让并发会话共存（锁随子进程存活，独占会互斥两个 TUI），安装脚本全程持独占 `flock -n`，两侧互相报告占用 |
| 中断处理 | `SetConsoleCtrlHandler` 使父进程在 Ctrl+C 后继续等待并回传子进程退出码 | launcher 等待期间忽略 SIGINT，信号由前台子进程响应，退出码同样回传 |
| 安装与 PATH | Inno Setup 登记安装与卸载，广播环境变量变更 | 安装脚本解包到安装根，在 `~/.local/bin` 放 launcher 软链 |

### Linux 安装与 PATH

安装脚本对应 [install-native-cli.ps1](../../../../scripts/install-native-cli.ps1) 的流程：同卷暂存 → 校验 staged launcher 能启动 → 移入安装根 → 写 `current.json` → 登记 PATH。安装根默认 `~/.local/share/cooper`（可用参数覆盖），PATH 入口是 `~/.local/bin/cooper` 软链到 `<root>/bin/cooper`。`current_exe()` 在 Linux 与 macOS 上解析软链得到真实路径，launcher 的安装根推导不受影响；软链避免修改 shell profile，也没有 Windows 那样的全局环境广播要发。

安装、激活与卸载全程持有 `run.lock`。当前的 `open_lock` 只打开不加锁，在 Linux 上不构成任何互斥，接入前必须改为锁操作——launcher 侧 `try_lock_shared()`（共享：并发会话共存，安装的独占锁挡住双方），安装脚本侧 `flock -n` 独占（非阻塞：已有会话运行时立即报占用而非挂起）——这是把 launcher 带上 Linux 唯一必须修改的核心代码。Unix 上 launcher 等待子进程期间还须把 SIGINT 置为忽略、并在 `pre_exec` 里为子进程复位为默认（`SIG_IGN` 会穿过 exec 继承，Windows 的控制台处理器没有这个继承问题）。

沙箱助手是版本资产，随版本目录放置，切换版本即切换助手；具体路径由安装脚本与宿主的查找约定决定，不进入 launcher 契约。卸载按安装根清理并移除软链，用户配置与会话继续由 `~/.cooper` 管理。

### 与 Linux 运行时 tarball 的关系

两种形态分层并存，本 note 只固定边界：

- **托管安装**：本 note 的版本化布局加 launcher，面向桌面用户，提供激活、回滚、通道与维护命令守卫，Windows 与 Linux 同构。
- **不可变单版本 bundle**：[package-linux.mjs](../../../../scripts/package-linux.mjs) 的扁平 tarball 与[考生镜像](../../../../docs/exam-image.md)的布局，`bin/cooper` 直接是 SEA，解包即用，不带状态机。

`bin/cooper` 在两种形态下含义不同，因此安装脚本遇到已有但不含 `current.json` 的目录必须显式拒绝，不得当作新装覆盖；bundle 消费者也不因托管安装的存在而需要 launcher。

### Windows 安装与 Setup

本地[初始安装脚本](../../../../scripts/install-native-cli.ps1)使用已构建的 launcher 和 SEA 产物，准备 `bin/cooper.exe`、首个版本目录和 `current.json`。安装先在同卷暂存并验证启动，再移入用户安装目录，最后登记用户 `PATH`。现有原型可通过内部命令 `cooper --launcher-activate <版本>` 激活已经放好的版本。激活和回滚共用安装锁，并在同卷替换状态文件。切换指针以后，已打开的进程继续持有各自的版本目录。

后续下载器应先在同一安装盘暂存并验证平台资产，然后把完整版本目录移入 `versions/`，最后调用 launcher 提交切换。通道和资产仍由现有[发布策略](../../implemented/process/2026-11-10-release-strategy.md)和[标签规则](../../implemented/process/2026-11-10-tag-discipline.md)定义。

本机 Setup 使用 [Inno Setup](../../../../scripts/windows/cooper-setup.iss) 负责当前用户的安装登记和卸载。重跑 Setup 可修复移除的程序文件或损坏的版本指针，也可替换固定入口。launcher 等待 CLI 退出期间持有运行锁，Setup 和卸载需要独占该锁。卸载按安装根清理程序和对应的 `PATH` 项，用户配置和会话继续由 `~/.cooper` 管理。

### 一键安装与发布资产

安装脚本解决的是「装」，一键安装解决的是「怎么拿到脚本和产物」。两条平台对等的入口都以 GitHub Release 资产为唯一来源，不从仓库 raw 地址或构建产物目录拉取：

- **Linux**：alpha.4 起 Linux x64 native launcher 进入公开预览，`install.sh` 随 Release 发布；预览期一行安装必须显式传 `--version`，因为 GitHub 的 `releases/latest` 不解析 Pre-release（[Preview Release Channels](../../implemented/process/2026-12-23-preview-release-channels.md)）。脚本职责严格限定为：按 `uname -m` 映射到 Release 资产名、下载运行时 tarball 与 launcher、对照 `SHA256SUMS` 校验、走「Linux 安装与 PATH」一节的暂存流程、放 `~/.local/bin` 软链、冒烟 `--version`。脚本不实现版本状态机：激活与回滚始终由 launcher 的 `current.json` 契约负责，脚本只是搬运与首装。
- **Windows**：CooperSetup 仍是主路径；对等的一行入口是 `install.ps1 | iex` 引导，下载同一份 Setup 并以 `/VERYSILENT` 静默运行。引导只负责取回与启动，不复制任何安装逻辑。

Release 资产清单在现有 `cooper-<版本>-linux-<arch>.tar.gz` 与 `CooperSetup-<版本>-windows-x64.exe` 之外增加 `install.sh`、`install.ps1` 和 `SHA256SUMS`（覆盖全部二进制资产）。校验规则挂入[发布策略](../../implemented/process/2026-11-10-release-strategy.md)与[标签纪律](../../implemented/process/2026-11-10-tag-discipline.md)：安装脚本只信与资产同 Release 发布的 `SHA256SUMS`，校验失败即拒绝安装，不做「警告后继续」。脚本按 `uname -m` 解析架构，没有对应资产的平台（含 macOS）明确报不支持并以非零码退出。

npm 安装方式保持并列：原生入口的价值是不随 Node 版本管理器切换而失效（见 Problem），npm 入口的价值是零 Rust 构建链；文档同时给出两条入口的取舍，不合并成单一推荐。

## Alternatives considered

**直接替换 `cooper.exe`。** Windows 上运行中的程序会占用版本文件，替换需要等待已有实例结束或另设更新进程。Linux 允许对运行中的二进制 unlink 后替换，占用本身不迫使版本化；但版本目录在 Linux 上仍有保留理由——回滚目标、通道校验和老进程继续持有各自的载荷，所以两平台采用同一布局。

**使用 npm 的全局命令入口。** 该入口的可见性随版本管理器切换，Linux 上 npm 全局 prefix 同样被 nvm 等工具改写，问题不因平台而消失。适合保留为 npm 安装方式；原生入口由一次独立安装提供，并随项目的 Node 切换继续可用。

**Linux 用 symlink 指针替代 `current.json`。** `current -> versions/<v>` 是 POSIX 惯用法，切换只改一个软链。落败：`previous` 和 `channel` 仍需状态文件，会变成两个真相源；两平台还会各自维护一套切换与校验逻辑。软链只用于 PATH 入口，指针仍是 `current.json`。

**Linux 不带 launcher，由安装脚本直接解压覆盖。** 少一个二进制，也不引入 Rust 构建链。落败：「把程序指向较老的构建，维护命令守卫依然生效」的设计意图会丢失，回滚与通道校验要么消失、要么下沉到 CLI 而随老版本不可用。守卫必须在载荷之外，这正是 launcher 存在的理由。

**`install.sh` 从仓库 raw 地址拉取而非 Release 资产。** 脚本永远指向 main 的最新内容，与它校验的已发布版本脱钩；Release 是不可变对象，脚本与其校验的资产必须是同一发布单元。落败。

**提供 `curl | sh` 但不发布校验和。** 管道执行的用户没有第二道校验机会，缺 `SHA256SUMS` 等于只信 TLS 和托管平台。落败：发布流程多生成一个文件的成本，换供应链的 fail-closed 下限。

**`install.sh` 内嵌版本管理，解包即切换。** 会绕开 launcher 状态机，与「Linux 不带 launcher」同一落败理由——脚本只搬运与首装，状态指针永远归 launcher。

## Acceptance criteria

- 在子进程 `PATH` 找不到 `node` 时，Windows 与 Linux 都能从固定路径正常运行 SEA CLI。
- 激活下一版本时保留正在运行的旧版本。新调用取得新版本，回滚可在当前版本缺失时恢复上一版。
- 保留工具使用的工作目录、参数、输入输出和子进程退出码。
- Linux 上安装、激活与卸载持有 `run.lock` 期间，launcher 的普通调用与 `--launcher-activate` 报告占用而非产生半写状态；持锁进程被杀后锁由 OS 回收，下一次安装直接成功。
- 安装脚本遇到已有但不含 `current.json` 的目录（例如解包过的 bundle）显式拒绝，考生镜像布局不受影响。
- launcher 状态机、通道与锁测试在两平台目标上编译并通过；Linux 构建与现有 `linux-runtime` 任务一起进入 CI。
- 使用位置参数发送提示的旧脚本加上 `-p` 后，两平台的维护命令分流行为一致。
- 干净的 Linux x64 环境执行一行 `curl | sh` 后，新开 shell 可直接运行 `cooper`；`SHA256SUMS` 缺失、资产缺失或校验不匹配时拒绝安装且不留下半装状态。
- Release 资产名与 `uname -m` 映射不符或平台不受支持时，脚本明确报因并以非零码退出。

## Risks

- 引入 Rust 编译 launcher 的构建链，现在扩为两套目标（Windows MSVC 与 Linux）。launcher 自身的升级需要安装流程支持，版本目录也需要保留规则，保证回滚目标和活跃进程可以继续使用。
- `flock` 一类锁在共享文件系统上的行为未验证，与[会话写入互斥](2026-11-18-session-writer-exclusion.md)中「共享文件系统待实机验收」是同一批风险。
- Linux 上 launcher 忽略 SIGINT 期间，Ctrl+C 只由子进程响应；若子进程也忽略信号，用户需要另发终止手段，行为与没有 launcher 时不同。
- 使用位置参数发送提示的旧脚本需要加上 `-p`。
- `curl | sh` 的信任面：脚本经 TLS 从托管平台取得，但管道执行本身仍是惯例风险。缓解是脚本短小可审计、只信同 Release 的 `SHA256SUMS`，并为保守用户提供「下载、查看、再执行」的文档路径；不因为这份风险退回纯手动解包（见 Problem：手动路径已存在且不解决版本切换）。
- 发布流程新增 `install.sh`、`install.ps1`、`SHA256SUMS` 三个资产后，漏发任一文件都会让一键入口失败；一键入口依赖 Release 资产齐全性，属于新增的发布耦合。
