# CLI 与配置

[源码文档](README.md)

这一页面向改动代码的读者：参数解析与入口分流、无头输出契约、流式渲染规则、配置加载与热更新。参数、斜杠命令和配置字段的完整清单见 [使用参考](../USAGE.md)。

## 入口与分流

[`parseArgs()`](../apps/cli/src/args.ts) 是纯函数：不读文件、不读环境变量，因此可以直接单测（[测试](../apps/cli/test/args.test.ts)）。它同时负责组合约束——只允许一个提示、`--resume` 与 `--no-session` 互斥、`--sessions` 不能带提示——并在解析失败时给出可执行的错误信息。

[入口](../apps/cli/src/index.tsx)在解析工作区和读取模型配置前分流 `update [--check]` 和 `rollback`。在线更新当前返回不可用，原生 launcher 直接处理回滚。无头单次请求由 `-p` 或 `--print` 显式启动。`--sessions` 在读取配置之前执行，因此配置缺失时仍能查看会话。工作区由 `--cwd` / `-C` 指定，[`resolveRoot()`](../apps/cli/src/index.tsx) 校验它是存在的目录，随后 `process.chdir()`，使文件工具、命令启动目录、项目指令、项目级 MCP 配置和会话归属同一个根。

## Windows 原生安装包构建

在 Windows x64 上准备仓库依赖、MSVC Rust 工具链和 Inno Setup 7。从仓库根目录构建 CLI 或 Desktop。两条命令都可用 `-InnoCompiler` 指定 `ISCC.exe` 的路径。安装产物分别在 `dist/native-setup/` 和 `dist/desktop-setup/`。

```powershell
./scripts/build-native-setup.ps1 -Version '0.2.0-alpha.2'
./scripts/build-desktop-setup.ps1 -Version '0.2.0-alpha.2'
```

SEA 打包需要 Node 26 或更新版本（ESM `mainFormat`）；npm 包本身仍可在 Node 22.12+ 运行。CI 和发布构建使用 Node 26。

两个安装包都包含完整的 `powershell/` 运行时。构建脚本使用官方 PowerShell 7 发布包并校验 SHA-256。源码调试可运行 `./scripts/build-windows-runtime.ps1`，将输出目录赋给 `COOPER_WINDOWS_RUNTIME_DIR`。这个环境变量只由未打包的入口读取。 [Windows 宿主执行](../.agents/notes/implemented/architecture/2026-11-26-windows-host-shell.md)

### Windows 内部构建

```powershell
./scripts/build-internal-windows.ps1 -Version '0.2.0-alpha.2' -Experiment 'windows-policy'
```

不传 `-Version` 时使用 CLI 的 `package.json` 版本。脚本在 `dist/internal/<构建号>/` 生成一对安装包及 `build.json`，构建号格式为 `YYYYMMDD.N`。用 `cooper-internal --version` 查看安装的版本。内部 Desktop 的开始菜单入口是 **Cooper Desktop Internal**。两者的模型设置、MCP 和会话位于 `~/.cooper-internal`。 [内部构建决策](../.agents/notes/implemented/process/2026-11-22-internal-windows-builds.md)

### Windows 安装包验收

- 在干净的 Windows x64 普通用户环境安装 CLI 和 Desktop。检查版本、首次模型连接，以及选中工作区后的读取、修改与测试。
- 在测试工作区分别走 Plan 和 Ask。确认 Plan 拒绝写入与命令，Ask 允许已批准的工作区写入和宿主构建，并显示审批拒绝的结果。用内置文件工具验证工作区外写入被拒绝。
- 中断一个有工具调用的 Desktop 回合，重开后检查状态和只读核对，再验证继续。CLI 同时检查恢复会话和无头输出。
- 安装新版本并检查用户配置和会话，验证 CLI 本地回滚。公开包与内部包并装后，分别检查启动入口、数据目录和独立卸载。

## Linux 原生安装构建

Linux 上准备 Rust 工具链与 Node 26。launcher 加安装脚本构成 Windows Setup 的对等物：`apps/cli/launcher`（跨平台状态机）+ `scripts/install-native-cli.sh`（对等 `install-native-cli.ps1`）。

```bash
version=$(node -p "require('./apps/cli/package.json').version")
export COOPER_LAUNCHER_BUILD_VERSION=$version
export COOPER_LAUNCHER_BUILD_CHANNEL=alpha   # 版本含 -alpha. 时用 alpha，否则 latest
cargo test --manifest-path apps/cli/launcher/Cargo.toml --locked
cargo build --manifest-path apps/cli/launcher/Cargo.toml --locked --release
cp apps/cli/launcher/target/release/cooper "dist/cooper-launcher-$version-linux-$(node -p 'process.arch')"
npm run package && npm run package:linux     # SEA + 运行时 tarball
./scripts/install-native-cli.sh --from dist --version "$version" --install-root /tmp/cooper-test
```

首装走同卷暂存、暂存冒烟与原子改名；升级/修复持 `run.lock` 独占（`flock -n`，已有会话运行时立即报占用）后经 `--launcher-setup` 提交状态。遇到没有 `current.json` 的目录（解包过的 bundle）会拒绝覆盖。CI 的 `linux-runtime` job 构建并测试 launcher、shellcheck 安装脚本、并以 `--from dist` 走完整安装冒烟。

发布时向 Release 追加的资产：`cooper-<版本>-linux-<arch>.tar.gz`、`cooper-launcher-<版本>-linux-<arch>`、`install.sh`（内容即 `scripts/install-native-cli.sh`）与 `SHA256SUMS`：

```bash
(cd dist && sha256sum cooper-*-linux-*.tar.gz cooper-launcher-* > SHA256SUMS)
```

## Linux 沙箱助手构建

在 Linux 上运行 `npm run build:linux-sandbox`。脚本从锁定的 Rust 依赖构建当前架构的助手，将它放进 CLI 与 Desktop 的输出目录。构建前需要 Rust 和发行版的 `bubblewrap`。源码调试可通过 `COOPER_LINUX_RUNTIME_DIR` 指定独立运行时目录。 [运行条件与网络配置](../USAGE.md#linux-沙箱)

真实内核验收可用 `node --import tsx scripts/test-linux-sandbox.mjs apps/cli/dist/sandbox/linux-x64`，ARM64 使用对应目录。添加 `--online` 验证依赖安装，添加 `--gpu` 验证设备透传，添加 `--next` 验证使用已安装依赖的 Next 构建。容器内需要允许建立嵌套命名空间。

## 无头输出契约

[`runHeadless()`](../apps/cli/src/headless.ts)默认把回答写 stdout，其余一律 stderr：工具进度、会话状态与 id、模式提示、指令来源、MCP 状态、诊断，以及 `--show-reasoning` 打开时的推理。stdout 保持「只有回答」，才能安全地重定向给脚本。

`-p` 还支持考试/评测用的机器输出：

- `--output-format json`：stdout 只写一条 `run.finished` JSON，额外带 `answer`；不再直接输出回答文本。
- `--output-format stream-json`：stdout 每行一条运行账本记录，最后一条是带 `answer` 的 `run.finished`。
- `--metrics-out <file>`：把同一份账本写成 JSONL；无论 stdout 选哪种格式都会写。
- `--json` 是 `--output-format json` 的简写。

账本定义、token 分桶、时间和退出码语义见[运行指标与考试接入](run-metrics.md)。输出模式只在 `-p` 下有效；TUI 用 `/metrics` 查看最近一次 run。

- 退出码：成功 `0`；请求错误、空提示、Skill 解析失败或达到轮次上限 `1`；运行正常结束且期间有工具被拒绝 `2`；被中断 `130`。
- 无人可审批：`plan` 直接拒绝写、命令、网络与 MCP；`ask` 模式下 `ask` 一律拒绝；`acceptEdits` 只自动放行工作区文件写入；`auto` 由 reviewer 回答 `ask`（拿不准即拒绝）。规则、`--allow`、`--allow-exec`、`--allow-host` 与 `--allow-network` 可以放行对应动作，但不能放宽 `plan` 的上限；被拒绝的工具让退出码为 2（若之后达到轮次上限、失败或被中断，仍为 1 或 130）。
- 会话写入失败只报告 `session not saved: …`，不改变退出码；恢复会话时会报出修复的无效行数。
- 中断通过 `SIGINT` 触发同一个 `AbortSignal`，同时终止模型请求与可取消的工具。`SIGINT` 的账本终态是 `stopped`，`exitCode` 为 `130`。

## TUI 流式渲染

[`stream-lines.ts`](../apps/cli/src/stream-lines.ts)把增量拆成行：每个完整行只向 Ink 的 `<Static>` 提交一次，动态渲染区只保留未完成的尾行。Ink 无法擦除已经滚进回滚缓冲的行，若把整段不断增长的文本实时重绘，会在终端历史里重复内容（Windows 上尤其明显）。推理行遵循同样的追加规则。恢复的历史由 [`session-view.ts`](../apps/cli/src/session-view.ts) 重建。

## 配置生命周期

[`settings.ts`](../packages/host/src/settings.ts) 负责读取与写入 `~/.cooper/config.json`：

- 文件不存在是正常状态；JSON 语法错误是硬错误，且错误信息不回显文件内容，避免把凭据带进日志。
- 未知字段、疑似密钥的其他键、旧的 `env` 对象、`mode: "auto"` 只警告并忽略——打字不会静默改变行为，但也不会被吞掉。
- 类型或取值不匹配是硬错误（[测试](../apps/cli/test/settings.test.ts)）。
- 保存先写同目录临时文件（POSIX 上 `0600`，目录 `0700`）、`fsync`、检查保存期间文件是否被外部修改，再 `rename` 替换；失败时清理临时文件。

[`config.ts`](../packages/host/src/config.ts) 从解析结果计算有效值：四个连接字段缺失时抛 [`IncompleteConfigError`](../packages/host/src/config.ts)（携带缺失字段与警告），`baseURL` 必须是绝对 http(s) 地址，窗口按模型表推断或取配置值，`sources` 记录每个值来自 flag、配置文件还是默认值，供 `/status` 展示。

- **首次引导**：只有 `IncompleteConfigError` + 交互式 TUI + stdin/stdout 都是 TTY 时才进入；[引导](../apps/cli/src/onboarding.tsx)会用实际配置发起一次请求检查连接，取消则退出并提示手工写入路径。无头与其他配置错误一律直接失败。
- **配置编辑器**：[`config-editor.tsx`](../apps/cli/src/config-editor.tsx) 中 Enter 进入编辑并暂存、Ctrl+S 保存并应用，编辑态的 Esc 先清空输入退回浏览、再按一次才关闭编辑器；API 密钥遮罩显示，可编辑字段是固定的一张表（`webSearch`、`defaultTier`、`modelTiers` 不在其中）。
- **`/reload`**：重新校验并应用外部编辑；校验或保存失败时继续使用已生效的配置。切换端点后，现有对话从下一轮起发往新端点，协议续传数据仍按 [Provider 的身份规则](providers.md)过滤（[测试](../apps/cli/test/reload.test.tsx)）。
- `--show-reasoning` 覆盖文件中的 `showReasoning`。

## 模式选择

[`resolveStartupMode()`](../apps/cli/src/args.ts) 的优先级是 `--mode` > `config.json` 的 `mode` > `ask`；配置只接受 `plan`、`ask`、`acceptEdits`。会话从不保存或恢复模式：恢复会话时入口生成 `modeNotice`，说明当前进程实际使用的模式（TUI 显示、无头写 stderr）。配置文件与环境变量都不能选择 `auto`，它只能来自 `--mode auto` 或界面里的显式选择。系统提示保持模式中立，模式由[运行时通知](../packages/core/src/runtime-notice.ts)携带，见 [架构总览](architecture.md)。

相关测试：[参数](../apps/cli/test/args.test.ts)、[配置](../apps/cli/test/config.test.ts)、[设置](../apps/cli/test/settings.test.ts)、[无头](../apps/cli/test/headless.test.ts)、[运行指标](../packages/core/test/metrics.test.ts)、[引导](../apps/cli/test/onboarding.test.ts)、[热更新](../apps/cli/test/reload.test.tsx)、[流式行](../apps/cli/test/stream-lines.test.ts)、[恢复视图](../apps/cli/test/session-view.test.ts)。
