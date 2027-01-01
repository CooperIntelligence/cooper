# CLI 与配置

[源码文档](README.md)

这一页面向改动代码的读者：参数解析与入口分流、无头输出契约、流式渲染规则、配置加载与热更新。参数、斜杠命令和配置字段的完整清单见 [使用参考](../USAGE.md)。

## 入口与分流

[`parseArgs()`](../apps/cli/src/args.ts) 是纯函数：不读文件、不读环境变量，因此可以直接单测（[测试](../apps/cli/test/args.test.ts)）。它同时负责组合约束——只允许一个提示、`--resume` 与 `--no-session` 互斥、`--sessions` 不能带提示——并在解析失败时给出可执行的错误信息。

[入口](../apps/cli/src/index.tsx)在解析工作区和读取模型配置前分流 `update [--check]` 和 `rollback`。在线更新当前返回不可用，原生 launcher 直接处理回滚。无头单次请求由 `-p` 或 `--print` 显式启动。`--sessions` 在读取配置之前执行，因此配置缺失时仍能查看会话。工作区由 `--cwd` / `-C` 指定，[`resolveRoot()`](../apps/cli/src/index.tsx) 校验它是存在的目录，随后 `process.chdir()`，使文件工具、命令启动目录、项目指令、项目级 MCP 配置和会话归属同一个根。

## Windows 原生安装包构建

在 Windows x64 上准备仓库依赖、MSVC Rust 工具链和 Inno Setup 7。从仓库根目录构建 CLI 或 Desktop。两条命令都可用 `-InnoCompiler` 指定 `ISCC.exe` 的路径。安装产物分别在 `dist/native-setup/` 和 `dist/desktop-setup/`。

```powershell
./scripts/build-native-setup.ps1 -Version '0.2.0-rc.1'
./scripts/build-desktop-setup.ps1 -Version '0.2.0-rc.1'
```

`build-native-setup.ps1` 的 `-Version` 可省略（默认取 `apps/cli/package.json` 的版本）；显式传入时必须与该文件一致（R1 唯一事实源）。公开构建要求干净的 git 工作区；输出目录下同名 `CooperSetup-*.exe` 已存在时拒绝覆盖（公开与内部一致），需换 `-OutputDirectory` 或先删除旧文件。

`build-desktop-setup.ps1` 的 `-Version` 为必填；**不传 `-InternalBuild` 时构建的就是公开 Desktop**（产品名 `Cooper Desktop`、AppId `Cooper.Desktop`、`COOPER_BUILD_CHANNEL=public`、数据目录 `~/.cooper`），输出 `dist/desktop-setup/CooperDesktopSetup-<版本>-windows-x64.exe`。脚本内部设置 `$env:COOPER_BUILD_CHANNEL` 并在 `finally` 恢复原值，stage 目录也在 `finally` 自动清理；只有传了 `-InternalBuild <YYYYMMDD.N>` 才生成内部身份（`Cooper Desktop Internal`、`~/.cooper-internal`）。注意它与 `build-native-setup.ps1` 的两点差别：脚本自身**不**调用 `Assert-CooperCleanSourceWorktree`，公开模式也不拒绝覆盖输出目录已有的同名安装包（仅内部模式拒绝已存在文件），本地手编前自行确认处于目标 commit 的干净 checkout 并处理旧文件；`release.yml` 在 CI 里先断言 `$version` 等于 `${RELEASE_TAG#v}` 并在全新 runner 上构建。桌面打包只用 Node/esbuild 和 `npm ci` 安装的 Electron 二进制，**不需要 Rust/cargo 工具链**。

SEA 打包需要 Node 26 或更新版本（ESM `mainFormat`）；npm 包本身仍可在 Node 22.13+ 运行（持久会话锁使用免 `--experimental-sqlite` 标志的 `node:sqlite`）。CI 和发布构建使用 Node 26。

两个安装包都不内嵌 PowerShell。Windows 上默认使用系统 Windows PowerShell，`shell` 设置完全生效，可配置 `pwsh`、`cmd`、`git-bash` 等。 [Windows 宿主执行](../.agents/notes/implemented/architecture/2026-11-26-windows-host-shell.md)

### Windows 内部构建

```powershell
./scripts/build-internal-windows.ps1 -Version '0.2.0-rc.1' -Experiment 'windows-policy'
```

不传 `-Version` 时使用 CLI 的 `package.json` 版本，传入时也必须与 `apps/cli/package.json` 版本一致（在分配构建号前校验）。脚本在 `dist/internal/<构建号>/` 生成一对安装包及 `build.json`，构建号格式为 `YYYYMMDD.N`。用 `cooper-internal --version` 查看安装的版本。内部 Desktop 的开始菜单入口是 **Cooper Desktop Internal**。两者的模型设置、MCP 和会话位于 `~/.cooper-internal`。 [内部构建决策](../.agents/notes/implemented/process/2026-11-22-internal-windows-builds.md)

### Windows 安装包验收

- 在干净的 Windows x64 普通用户环境安装 CLI 和 Desktop。检查版本、首次模型连接，以及选中工作区后的读取、修改与测试。
- 在测试工作区分别走 Plan 和 Ask。确认 Plan 拒绝写入与命令，Ask 允许已批准的工作区写入和宿主构建，并显示审批拒绝的结果。用内置文件工具验证工作区外写入被拒绝。
- 中断一个有工具调用的 Desktop 回合，重开后检查恢复横幅、补齐的未确认工具结果与 Continue 续跑。CLI 同时检查 TUI 恢复会话和无头恢复输出（均不强制只读核对回合）。
- 安装新版本并检查用户配置和会话，验证 CLI 本地回滚。公开包与内部包并装后，分别检查启动入口、数据目录和独立卸载。

## Linux 原生安装构建

Linux 上准备 Rust 工具链与 Node 26。launcher 加安装脚本构成 Windows Setup 的对等物：`apps/cli/launcher`（跨平台状态机）+ `scripts/install-native-cli.sh`（对等 `install-native-cli.ps1`）。

```bash
version=$(node -p "require('./apps/cli/package.json').version")
export COOPER_LAUNCHER_BUILD_VERSION=$version
export COOPER_LAUNCHER_BUILD_CHANNEL=alpha   # 与 CI 一致：-alpha. 用 alpha，-rc. 用 rc，其余用 latest
cargo test --manifest-path apps/cli/launcher/Cargo.toml --locked
cargo build --manifest-path apps/cli/launcher/Cargo.toml --locked --release
cp apps/cli/launcher/target/release/cooper "dist/cooper-launcher-$version-linux-$(node -p 'process.arch')"
npm run package && npm run package:linux     # SEA + 运行时 tarball
./scripts/install-native-cli.sh --from dist --version "$version" --install-root /tmp/cooper-test
```

首装走同卷暂存、暂存冒烟与原子改名；升级/修复持 `run.lock` 独占（`flock -n`，已有会话运行时立即报占用）后经 `--launcher-setup` 提交状态。遇到没有 `current.json` 的目录（解包过的 bundle）会拒绝覆盖。CI 的 `linux-runtime` job 构建并测试 launcher、shellcheck 安装脚本、并以 `--from dist` 走完整安装冒烟。

公开预览 Release 固定挂 **6 个 x64 Release 资产**（唯一清单源是 `expectedReleaseAssetNames(version)`）：5 个负载文件为 Windows Desktop 预览 `CooperDesktopSetup-<版本>-windows-x64.exe`、Windows CLI `CooperSetup-<版本>-windows-x64.exe`、Linux `cooper-<版本>-linux-x64.tar.gz`、`cooper-launcher-<版本>-linux-x64`、`install.sh`（内容即 tag 上的 `scripts/install-native-cli.sh`），以及覆盖这 **5 个负载文件**的 `SHA256SUMS`。另有 1 个 npm `.tgz` 通过 npm 发布与 sha512 `dist.integrity` 参与发布审计，不作为文件挂到 GitHub Release。Desktop 安装包只含 Windows x64：不提供 macOS/Linux Desktop 原生安装包，也不发布 arm64。Desktop 安装包参与 `SHA256SUMS`（5 个负载条目），并在 `audit` / `verifyGitHubRelease` / `verifyReleaseAssetSet` 中与各负载的 GitHub API `digest` 交叉核对（`audit` 先下载 `SHA256SUMS` 核对自身 `digest` 再比对 5 行负载哈希，不下载安装包字节）；`assetSha256`（含上述 6 个 Release 文件各自的 sha256）只随候选 `release-manifest.json` 写入 `release-candidate` Actions artifact 留档，`audit` 不读取它、也不上传 GitHub Release。Desktop **不**进入 `install.sh`、Linux 包或 npm tarball（npm tarball 仍严格 4 个文件）。`SHA256SUMS` 由 `release.yml` 在汇总 job 按 `expectedPayloadAssetNames` 生成并执行 `sha256sum -c` 自校验：

```bash
(cd assets-dir && sha256sum -t CooperDesktopSetup-*-windows-x64.exe CooperSetup-*-windows-x64.exe cooper-*-linux-x64.tar.gz cooper-launcher-* install.sh > SHA256SUMS)
```

`-t` 固定输出双空格的文本格式；安装脚本的 `verify_checksum` 同时兼容双空格和 Git Bash 默认的 `*文件名` 二进制格式。在线运行 `install.sh` 必须传 `--version`：缺省时脚本在下载和创建目录前直接报错退出，不会回退请求 GitHub `/releases/latest`。PATH 冲突（`~/.local/bin/cooper` 已存在且不是软链接，或 `~/.local/bin` 不是目录）在下载和改动安装目录之前预检失败，不会留下“报错失败但版本已切换”的状态；`--skip-path` 跳过软链检查。`HOME` 未设置时若未传 `--install-root` 或开启了默认 PATH 软链管理（未加 `--skip-path`），也会在预检阶段直接报错。

## 发版执行（维护者）

规则与实现位于 `scripts/release-lib.mjs`（纯规则）和 `scripts/publish-release.mjs`（执行器），决策依据见 [Release Tag Discipline](../.agents/notes/implemented/process/2026-11-10-tag-discipline.md)、[Staged Preview Dist-tags](../.agents/notes/implemented/process/2026-12-29-staged-preview-dist-tags.md) 与 [Windows Desktop Preview Installer in Public Releases](../.agents/notes/implemented/process/2027-01-01-desktop-preview-release-assets.md)。

先把三件事分开理解，避免发版时混用概念：

- **SemVer 版本号**有严格大小顺序：`0.2.0-alpha.5 < 0.2.0-rc.1 < 0.2.0`，而 `0.2.1-alpha.1 > 0.2.0-rc.1`（先比 `major.minor.patch`）。因此一个 base 一旦发过 rc，就不能再给它发新 alpha；下一个实验版要换更大的 base（常规迭代递增 patch，如 `0.2.1-alpha.1`）。任何无后缀版本（`0.x.0` 或 `1.0.0`）目前一律被脚本拒绝，不在近期计划内。
- **npm dist-tag 是可移动别名**：`alpha` 是实验线指针；`next` 是刚上传待验收的 rc 暂存指针；`latest` 是用户裸 `npm install -g` 拿到的默认预览指针（当前指向已验收的 rc，**不是“正式稳定版”**）。
- **GitHub `prerelease=true`** 只标记该 Release 是预览版；预览期所有 Release 都为 `true`。GitHub 的 `releases/latest` 不解析它们，所以原生安装命令始终显式写 `--version`。

**通道推进顺序（维护者重申：alpha 优先）**：新修复优先发到 `alpha` 线，发布 alpha **只推进 npm `alpha` 指针**，绝不动 `latest`（也不动 `next`），让 `@alpha` 用户先拿到修复。必须等 `alpha` 验证稳定后，才从验证过的代码进入 `rc`（`-rc.` 版本，上传只推进 `next`），再由维护者显式 `promote` 把 `latest` 推到该已验证的 rc。`promote` 只允许 `-rc.` 目标，不能把 `alpha` 直接 promote 到 `latest`。

### 标准流程（CI 主路径）

1. **准备 bump（在干净分支上）**：运行 `npm run release -- prepare <version>`。例如当前是 `0.2.0-rc.1` 时，下一版 rc 是 `0.2.0-rc.2`，下一条并行实验线是 `0.2.1-alpha.1`。脚本会检查版本按 SemVer 高于当前 manifest、npm 上未占用、alpha base 大于所有已发布 rc base，并同步修改 `apps/cli/package.json` 与 `package-lock.json` 的 `packages["apps/cli"].version`。**它不会自动 commit、打 tag 或发布。** 若本次改动改变了 README 默认 `latest` 安装示例的指向版本，手动同步 `README.md` / `USAGE.md`（alpha 实验线不必改默认安装示例）。
2. **合入远端发布分支并打 annotated tag**：走 PR 合入 `main`（若维护并行 rc 分支则合入 `release/<base>`），在目标 commit（manifest 版本必须等于目标版本）上打 tag：
   ```bash
   git tag -a v0.2.0-rc.2 -m "v0.2.0-rc.2"
   git push origin refs/tags/v0.2.0-rc.2
   ```
   tag commit 必须能从 `origin/main` 或某个 `origin/release/*` 分支到达，脚本和 CI 都会预检这一点。远端 tag 推送后不要移动或删除。
3. **`release.yml` 自动执行的阶段**（推 `v*` tag 触发；中途失败可用 `gh workflow run release.yml -f tag=v0.2.0-rc.2` 对**同一个已有 tag** 重跑，不需要删 tag）：
   - `validate`：checkout tag commit，核对 annotated tag、`tag^{} == HEAD`、manifest 版本与 tag 一致、commit 在远端 `main`/`release/*` 分支上，执行 `check --ci`、typecheck 与 core/Desktop/CLI 全部测试（**不再 `--exclude` 排除 `model-tiers.test.tsx`**，其中 `test/release-lib.test.mjs` 也会被默认 `vitest run` 收集执行），再跑 `check:notes`。
   - 并行构建：`pack-npm` 只 `npm pack` 一次生成 `.tgz` 并隔离安装冒烟；`build-linux-native` 产出 tar.gz、launcher、`install.sh` 并做 `--from` 安装冒烟；`build-windows-cli` 构建 `CooperSetup` 并做静默安装/卸载冒烟（含 Rust launcher）；新增 `build-windows-desktop`（Windows x64，纯 Node/esbuild + Electron + Inno，无需 Rust）先跑 `test-setup-redirection.ps1` 验证 `.iss` 的 `RedirectionGuard`，再用 `build-desktop-setup.ps1 -Version <v> -InnoCompiler $env:ISCC`（不传 `-InternalBuild`）构建公开 `CooperDesktopSetup`，断言产物路径精确且非空、目录内仅此一个 `.exe`，随后用 `/VERYSILENT` 安装到 runner 临时目录，断言 `Cooper Desktop.exe` 存在且安装目录 `resources\app\package.json` 的 `name`/`productName`/`version` 为公开身份与目标版本（不启动 GUI、不运行 exe），再运行 `unins000.exe` 卸载并确认无残留运行进程与主程序文件，最后上传 `release-windows-desktop` artifact。
   - `stage-release`：下载 `release-npm`、`release-linux-native`、`release-windows-cli`、`release-windows-desktop` 到候选目录，用 `node --input-type=module` 调用 `expectedPayloadAssetNames(version)` 得到期望负载清单并与 `ls -A1 | sort` 精确比对（缺 Desktop 或多塞任何文件都失败）；对这 5 个负载文件生成 `SHA256SUMS`（`sha256sum -t`）并 `sha256sum -c` 自验；写入候选 manifest（`assetSha256` 为目录里全部 6 个文件含 `SHA256SUMS` 的 sha256，写前核对文件名集合等于 `expectedReleaseAssetNames`），并生成带精确安装命令的 notes（alpha 默认给 `@alpha`、建议显式 `@alpha`/精确版本并说明 `latest` 不受影响；rc 给精确 `@<版本>` 并说明 `latest` 尚未提升）。notes 含 `## Desktop 预览版（Windows x64）` 小节，写明下载链接、未签名 SmartScreen 提示与 `Get-FileHash` 对照 `SHA256SUMS`、`%USERPROFILE%\.cooper`（AppId `Cooper.Desktop`）与内部版隔离及 `config.json` 迁移、覆盖安装升级/回退与平台边界。若 tag commit 中存在 **`docs/releases/<version>.md`**（`<version>` 不带 `v`，如 `0.2.1-alpha.2`），会先把其中的非空 Markdown（建议用二级标题 `##` 分段）插到 `## 安装与升级` 之前，适合写变更亮点、行为边界变化和回滚提示；该文件在 bump PR 里一起提交评审，重跑草稿时会重新生成带入。随后上传到 **draft** GitHub Release。若 Release 已公开，只核对远端 `SHA256SUMS` 与本地一致，不覆盖已发布资产。
   - `publish-npm`：挂在 `npm-publish` environment 后，用 OIDC trusted publishing（`--provenance`，固定 npm 12.2.3）发布同一个 `.tgz` 到上传指针（alpha → `--tag alpha`，rc → `--tag next`），并按三态 integrity 与指针快照对账。**npm 版本现在可能异步处理数分钟才在 `npm view` / packument 上可见**（CLI 成功退出并提示 `Your package is being processed and may take a few minutes to become available` 也正常），脚本最长轮询 10 分钟等版本、`dist.integrity` 和上传指针全部就绪；若超过窗口仍不可见，脚本以退出码 2 失败——**不要重发或换字节**，先在 registry 确认落库后重跑失败 job（三态会跳过同 integrity 上传）或本地执行 `npm run release -- audit <version>` 对账。
   - `publish-github-release`：npm 对账通过后才把 draft 一次性改为 `draft=false, prerelease=true`，随后运行完整 `audit`（6 个 Release 资产集合、`SHA256SUMS` 与 5 个负载 `digest` 等核对）、从 npm registry 全局安装冒烟、从 GitHub 公网 URL 下载 `install.sh` 做真实一行安装冒烟，并用**未认证 `curl`** 从公网下载 `CooperDesktopSetup-<version>-windows-x64.exe` 与 `SHA256SUMS` 核对哈希（不执行不解压，补上 `audit` 只核对 API `digest` 不下载安装包字节的缺口）。**该 workflow 不移动 `latest`**（alpha 的 `alpha` 指针已在上传时移动；rc 的 `latest` 需另行显式 `promote`）。summary 按 `expectedPayloadAssetNames` / `expectedReleaseAssetNames` 动态报告 6 个 Release 资产与 npm tarball 审计结果，并如实给出 `promote` 前置条件。draft 定位使用列表接口按 `tag_name` 匹配（GitHub `/releases/tags/{tag}` 不返回草稿），按数字 ID 更新。
4. **验收后提升 `latest`（仅 rc 需要；前置条件：目标 `-rc.` 版本已经过 `alpha` 验证与发布验收）**：
   `promote` 改的是 `npm dist-tag add`，**不走 `npm publish`**，因此不能使用 OIDC trusted publishing，只有以下两种真实执行方式：

   - **方式 A：本地 maintainer `npm login`（推荐，立即可用，不依赖 GitHub environment/secret）**
     ```bash
     npm login  # 如尚未登录或会话已过 2 小时有效期；账号开启 2FA 时按提示输入 OTP
     npm run release -- promote 0.2.1-rc.1          # dry-run，只打印 latest: 旧值 -> 新值 与 forward/rollback/noop
     npm run release -- promote 0.2.1-rc.1 --apply  # 真正执行 npm dist-tag add，并断言 alpha、next 未变
     # 若 2FA 要求显式验证码：npm run release -- promote 0.2.1-rc.1 --apply --otp 123456
     ```
     这条路径使用本机 `npm login` 会话，不需要 `NODE_AUTH_TOKEN`，也不传 `--ci`（`promote` 参数解析本身拒绝 `--ci`）。dry-run 和 `noop`（`latest` 已指向目标版本）不触发 token 检查。

   - **方式 B：GitHub Actions `promote-preview-dist-tag.yml`（手动运行 **Promote preview npm dist-tag**）**
     - `mode=plan`（默认）：无凭据执行 dry-run plan，随时可跑。
     - `mode=apply` 的**必需前置条件**：仓库 **Settings → Environments** 中已新建 `npm-stage` environment（建议配 required reviewers 审批保护），并在其 Secrets 中添加 `NPM_STAGE_TOKEN`——一个对 `@cooper-intelligence/cooper-code` 具备 `dist-tag`（写）权限的 npm granular access token。job 把它作为 `NODE_AUTH_TOKEN` 传给 `node scripts/publish-release.mjs promote "$TARGET_VERSION" --apply`。
     - 防呆：workflow 在 `apply` 调 promote 前有 shell 预检，`NPM_STAGE_TOKEN` 为空立即打印上述配置方式与本地 `npm login` 替代命令并 `exit 1`（在任何 npm 调用前拦截）；脚本侧由纯函数 `promoteCredentialGuardError` 判定——仅当 `process.env.GITHUB_ACTIONS === "true"` 而 `NODE_AUTH_TOKEN` 缺失或为纯空白时返回错误并由脚本抛出同样清晰的指引（不会落到含义模糊的 `npm whoami failed`），位置在 dry-run 与 noop 提前返回之后、任何 registry 写操作与 `npm whoami`/`dist-tag` 变更之前（脚本在此之前只做了只读 `npm view` 计算 plan）。本地非 GitHub Actions（`GITHUB_ACTIONS` 未设或为 `"false"`，即使本地设了 `CI` 或 `CI="false"`）无 token 时不拦截，继续走原有 `npm login` 路径。
     - **当前远端事实**：截至本次变更，仓库上**尚未创建** `npm-stage` environment 和 `NPM_STAGE_TOKEN`，`promote-preview-dist-tag.yml` 从未运行过——因此在完成上述配置前，`apply` 只会在预检阶段失败，**不要指望直接点 workflow 就能自动 promote**；请先用方式 A（本地 `npm login`）。

   `promote` 只允许把 `latest` 指向已发布的 `-rc.` 版本，支持回滚到更旧的 rc（把旧 rc 版本传给 `promote --apply` 即可）。`next` 在提升后与新 `latest` 同指最新验收 rc。
5. **随时对账**：
   ```bash
   npm run release -- audit 0.2.1-alpha.2               # npm + origin tag + GitHub Release + SHA256SUMS/digest + install.sh 全量核对
   npm run release -- audit 0.2.1-alpha.2 --npm-only     # 只看 npm 与 tag（发布中间态或早于当前 6 资产契约的历史版本）
   npm run release -- audit 0.2.1-alpha.2 --tarball <file.tgz>  # 额外断言给定 tarball 的 sha512 等于 npm 上该版本的 dist.integrity
   ```
   `audit` 不带版本号时取 `apps/cli/package.json` 的版本。它不要求 `latest`/`alpha`/`next` 仍停在该版本（兼容核对历史版本），但要求三个指针各自后缀合法且指向已发布版本，且要求 GitHub Release 已公开（若仍是 draft 会明确报 `still a draft`）。GitHub 部分依赖已登录的 `gh` CLI：只下载几百字节的 `SHA256SUMS`（并核对它自身的 GitHub digest），再用 GitHub 资产 API 返回的 `digest` 核对 **5 个负载资产**（含 `CooperDesktopSetup-<版本>-windows-x64.exe`）的 SHA-256 并要求资产集合恰为 `expectedReleaseAssetNames` 的 6 个文件（多塞未声明文件或缺 Desktop 都失败），以及核对 `install.sh` 是否与 tag commit 上的源脚本字节一致，`audit` 本身不下载大安装包字节。公网匿名下载 URL 的 Desktop 字节核对由 `release.yml` 发布冒烟补充（本地要手动核对某个 Release 的安装包，可下载 exe 后在 PowerShell 跑 `Get-FileHash .\CooperDesktopSetup-<版本>-windows-x64.exe -Algorithm SHA256` 对照 `SHA256SUMS`）。早于 6 资产契约的历史 Release（例如只含 5 个 CLI 资产的 `0.2.0-rc.1`）资产列表不同，完整 `audit` 会如实报错，核对它们请用 `--npm-only`。`0.2.0-alpha.3` 按决策不在 npm 上，属于已知空档，完整 `audit` 不会把它判为通过。

### 首次启用 CI 路径前的外部配置

仓库代码不会自动创建以下 GitHub/npm 网页侧配置；当前这些 environment 尚未在远端创建：

1. **npm trusted publisher**：在 npm 包 `@cooper-intelligence/cooper-code` 设置里添加 GitHub Actions trusted publisher，仓库 `CooperIntelligence/cooper`、workflow 文件名 `release.yml`、environment `npm-publish`。
2. **GitHub environment `npm-publish`**：用于 OIDC 发布审批门（必须配置 required reviewers 或等效部署限制，否则任何能推 `v*` tag 的账号都可能不经审批触发发布；无需长期 `NPM_TOKEN`）。未配置 npm trusted publisher 前推送 tag，流水线会在 `stage-release` 建好 draft Release 后停在 `publish-npm` 审批/认证阶段，不会移动 `latest`。
3. **GitHub environment `npm-stage` 与 secret `NPM_STAGE_TOKEN`**（仅使用 `promote-preview-dist-tag.yml` 的 `apply` job 需要；当前远端尚未创建，workflow 从未运行过）：在 GitHub 仓库 **Settings → Environments → New environment** 输入名称 `npm-stage` 并保存（建议配置 Required reviewers 审批保护）；进入该 environment 的 **Environment secrets → Add secret**，名称填 `NPM_STAGE_TOKEN`，值为对 `@cooper-intelligence/cooper-code` 有 `dist-tag` 权限的 npm granular access token。原因是 npm `dist-tag add` 不走 `npm publish`，不能使用 publish 的 OIDC trusted publishing。不配好之前 `apply` 会被预检明确拦下并给出本地替代命令；也可完全不用这个 workflow，直接本地 `npm login` + `npm run release -- promote <rc-version> --apply`（`plan` 模式无需配置）。

### 本地脚本兜底路径（不依赖上述 GitHub environment 配置）

适用于 CI environment 尚未配好或应急本地发布。前提：bump PR 已合入远端 `main`（或 `release/*`），本地 checkout 在 tag commit（`HEAD == tag^{}`）、工作区干净，maintainer `npm login` 在 2 小时有效期内。

1. **预检**：`npm run release -- check`（可加 `--tarball <ci-tgz>` 校验 CI tarball 而不在本机打包；不加时本机只做一次 `npm pack`）。检查 annotated tag 指向 HEAD、tag commit 在远端 `main`/`release/*` 分支祖先链内、官方 registry、登录身份为 maintainer、tarball 恰含 4 个文件且解压后 `--version` 等于目标版本、跑完整 `npm run typecheck` 和 `npm test`。此命令不发布、不推 tag。若版本已存在且 integrity 与本次 tarball 完全一致，`check` 也通过（重跑安全）；integrity 不同立即失败。
2. **上传与对账**：`npm run release -- publish [--push] [--tarball <ci-tgz>] [--otp <6位码>]`。发布的是校验过的那个 `.tgz` 文件——`npm publish <tgz>` 不会再触发 `prepack` / `prepublishOnly`（本机实测 npm 12.2.3），不存在二次构建字节漂移。上传用版本线推导的 tag（alpha→`alpha`，rc→`next`），规则自动拒绝手传 `--tag`。`--push` 在 npm 对账通过后只推 tag（commit 在预检时已确认在远端分支上）。
3. **三态幂等与退出码**：版本未在 npm（明确 404）→ 上传；已存在且 `dist.integrity` 相同 → 跳过上传且不强改指针；已存在但 integrity 不同 → 拒绝执行。`npm publish` 返回非零但版本已落库且 integrity 相同，按已发布继续 audit。退出码 `1` 表示预检或上传失败且版本未落库（可修复原因后用同一 tarball 重跑）；退出码 `2` 表示版本已落库但后续 audit 或 tag 推送未完成——**禁止修改内容后用同版本号重发**，直接用同一 tarball/参数重跑会自动跳过上传并继续对账，或按报错提示手动补推 tag。
4. **补齐 GitHub Release 与提升**：本地脚本发布 npm 后，可以跑 `gh workflow run release.yml -f tag=v<version>` 让 CI 完成资产构建、draft 暂存与 GitHub Release 发布（npm 侧会因 integrity 相同自动跳过重复上传）；补齐公开 Release 后执行完整 `audit` 和 `promote`。
5. **禁止绕过脚本**：不要在 `apps/cli` 裸跑 `npm publish`（尤其是目录发布，会重新触发 `prepack` 且不校验 tag/registry/commit）。`apps/cli` 的 `prepublishOnly` 的 `AUTHORIZED` 检查只拦截目录发布，挡不住 tarball 直发，所以纪律边界在脚本与 CI。

## Linux shell

Linux 的 shell 与 Windows、macOS 一样以当前用户直接在宿主执行，不需要单独构建助手或安装 `bubblewrap`。源码运行只需要 Node.js，发布产物只包含 SEA 入口。命令的影响范围就是用户权限范围，见[运行条件](../USAGE.md#shell-执行)。

## 无头输出契约

[`runHeadless()`](../apps/cli/src/headless.ts)默认把回答写 stdout，其余一律 stderr：工具进度、会话状态与 id、模式提示、指令来源、MCP 状态、诊断，以及 `--show-reasoning` 打开时的推理。stdout 保持「只有回答」，才能安全地重定向给脚本。

`-p` 还支持考试/评测用的机器输出：

- `--output-format json`：stdout 只写一条 `run.finished` JSON，额外带 `answer`；不再直接输出回答文本。
- `--output-format stream-json`：stdout 每行一条运行账本记录，最后一条是带 `answer` 的 `run.finished`。
- `--metrics-out <file>`：把同一份账本写成 JSONL；无论 stdout 选哪种格式都会写。
- `--json` 是 `--output-format json` 的简写。

账本定义、token 分桶、时间和退出码语义见[运行指标与考试接入](run-metrics.md)。输出模式只在 `-p` 下有效；TUI 用 `/metrics` 查看最近一次 run。

- 退出码：成功 `0`；请求错误、空提示、Skill 解析失败或达到轮次上限 `1`；运行正常结束且期间有工具被拒绝 `2`；被中断 `130`。
- 无人可审批：`plan` 直接拒绝写、命令、网络与 MCP；`ask` 模式下 `ask` 一律拒绝；`acceptEdits` 只自动放行工作区文件写入；`auto` 由 reviewer 回答 `ask`（拿不准即拒绝）。规则、`--allow` 与 `--allow-exec` 可以放行对应动作，但不能放宽 `plan` 的上限；被拒绝的工具让退出码为 2（若之后达到轮次上限、失败或被中断，仍为 1 或 130）。
- 会话写入失败只报告 `session not saved: …`，不改变退出码；恢复会话时若补齐了未作答的工具结果、闭合了未完成运行或截断了损坏尾部，以非阻塞提示说明实际修复内容（撕裂/损坏字节在写入前备份到 `<file>.bak` 后截除），不因此拒绝恢复。
- 中断通过 `SIGINT` 触发同一个 `AbortSignal`，同时终止模型请求与可取消的工具。`SIGINT` 的账本终态是 `stopped`，`exitCode` 为 `130`。

## TUI 流式渲染

[`stream-lines.ts`](../apps/cli/src/stream-lines.ts)把增量拆成行：每个完整行只向 Ink 的 `<Static>` 提交一次，动态渲染区只保留未完成的尾行。Ink 无法擦除已经滚进回滚缓冲的行，若把整段不断增长的文本实时重绘，会在终端历史里重复内容（Windows 上尤其明显）。推理行遵循同样的追加规则。恢复的历史由 [`session-view.ts`](../apps/cli/src/session-view.ts) 重建。

## 界面语言与文案边界

界面语言与模型可见语言是两套数据：

- **共享词典**：`packages/host/src/i18n/`（纯 TS，不依赖 Node/Electron API）通过子路径导出 `@cooper/host/i18n` 提供给 CLI、Desktop 主进程和沙箱 renderer。`en.ts` 的 key 定义 `I18nKey` 联合，`zh.ts` 类型为 `Record<I18nKey, string>`，漏 key 或多 key 由 `tsc` 直接拦截；测试另校验中英 `{placeholder}` 占位符集合一致且无 U+200B/U+FEFF。`t(locale, key, params)` 做 `{name}` 插值，未提供的占位符原样保留。语言集合封闭为 `"zh" | "en"`。
- **配置与解析**：`settings.ts` 的 `language` 字段接受 `"auto" | "zh" | "en"`（默认 `"auto"`），`config.ts` 将其放入 `Config.language` 与 `sources.language`。`resolveLocale(preference, systemLocale)` 是纯函数：显式 `zh`/`en` 直接返回，`auto` 把 `zh*` 归为 `zh`、其余（含缺失与 `C`/`POSIX`）归为 `en`；TUI 的 `systemLocaleFrom` 按 `LC_ALL`、`LC_MESSAGES`、`LANG`、`Intl` 顺序取系统 tag，Desktop 主进程注入 `app.getLocale()`。语言保存在用户级 `config.json`，不写会话、resume 不恢复。
- **切换与 `<Static>`**：TUI 的 `/language`（别名 `/lang`）只更新 `config.json`、内存语言状态与不含 provider 重建的 `config` 引用，不触碰消息历史或模型请求；切换只影响 live 区域、面板、补全框和之后新提交的 `notice`，已提交到 `<Static>` 的行不重译（硬规则 7）。Desktop 通过 `/language`（无参弹当前语言对话框）或输入框旁快捷键 popover 内的语言 `Dropdown` 调用 `setLanguage`（`cooper:language` IPC），更新 `DesktopState.locale`/`language` 后由 renderer 重新套用静态绑定表 `ui-strings.ts`、`updateControls()`（含 `#run-detail` 运行状态横幅与重连提示）和 `t()`。Desktop 消息流里已挂载的 trace/工具/上下文卡片 DOM 不因切语言整体重建（与 TUI `<Static>` 的 append-only 边界一致），切语言后新渲染或新产生的条目按新语言显示（代码块 Copy 按钮例外会原地刷新）；语言下拉在运行中禁用，与模式/档位下拉一致。
- **命令元数据**：`CommandSpec` 的 `description` 保留英文回退，新增可选 `descriptionKey` / `descriptionParams`；`commandDescription(spec, t)` 在渲染帮助、补全弹窗时现查词典，不在模块顶层静态数组里预先翻译。`parseCommand`/`filterCommands`/`completeCommand` 与语言无关。
- **不随语言变化的文本**：`buildSystemPrompt`、`<cooper-runtime>`、工具 `description`、`agent.ts` 的 `Permission denied` 工具结果、`reviewer.ts` 的规则和英文 `reason`（拼入模型拒绝文本）、`SUMMARY_SYSTEM`（含 `Write in English`）固定英文；headless（`-p`）stdout 与错误契约保持英文；`Tool.summarize()` 保持英文稳定文本以兼容 JSONL `ui.summary` 与 reviewer 证据。模型可见的 `runtime` 工具/预览正文（如 shell `purpose`、`preview.note`、MCP 描述）原样传给界面，不做二次猜测翻译。
- **分批范围**：批次 1–3 及批次 4 首段已接入 TUI 审批面板、输入框/忙碌状态、斜杠帮助与补全描述、`ModelConfirmationPanel`、`/rename` 与标题提示、`/status`（含 `auxiliary.*` 行，已移除易误导的 `context.summaryModel` 重复行并改用 `string-width` 做 CJK 对齐）、`/metrics`、`/sessions`、`/mcp`、`/tools`、`/skills`、`/config` 编辑器与主要运行/压缩/恢复通知；Desktop 侧栏、空态与起步提示按钮、审批区、输入框、命令/授权/状态/语言对话框（`state.mode` 用 `modeOption.*` 本地化显示）、模型设置弹窗、原生压缩确认框、`#run-detail` 运行状态详情、新渲染的 trace 分组/工具状态徽章/推理标签/上下文压缩提示，以及部分 `runtime.ts` 用户可见 `command-error`/守卫错误。格式化器（`formatStatus`、`formatRunMetrics`、`formatSessions` 等）均接受默认 `"en"` 的可选 locale 参数，英文模板尽量保持原字符串，中文模板采用自然中文句式；不从模块顶层预先调用 `t()`。仍未本地化的项：工具行 `summarize()` 摘要正文（计划的展示层映射 `formatToolSummaryForUi`）、TUI 首次启动引导向导 `onboarding.tsx`、`settingsWarnings`/权限规则警告正文、core `formatSessionRecoveryNotice` 横幅，以及 `connection.ts` 模型设置连接校验错误（注意 `model-setup.ts` 有用英文消息正则判断显示“重新加载配置”按钮的耦合，本地化时须先改为结构化错误标识）。

## 配置生命周期

[`settings.ts`](../packages/host/src/settings.ts) 负责读取与写入 `~/.cooper/config.json`：

- 文件不存在是正常状态；JSON 语法错误是硬错误，且错误信息不回显文件内容，避免把凭据带进日志。
- 未知字段、疑似密钥的其他键、旧的 `env` 对象、`mode: "auto"` 只警告并忽略——打字不会静默改变行为，但也不会被吞掉。
- 类型或取值不匹配是硬错误（[测试](../apps/cli/test/settings.test.ts)）。
- 保存先写同目录临时文件（POSIX 上 `0600`，目录 `0700`）、`fsync`、检查保存期间文件是否被外部修改，再 `rename` 替换；失败时清理临时文件。

[`config.ts`](../packages/host/src/config.ts) 从解析结果计算有效值：四个连接字段缺失时抛 [`IncompleteConfigError`](../packages/host/src/config.ts)（携带缺失字段与警告），`baseURL` 必须是绝对 http(s) 地址，窗口按模型表推断或取配置值，`sources` 记录每个值来自 flag、配置文件还是默认值，供 `/status` 展示。

- **首次引导**：只有 `IncompleteConfigError` + 交互式 TUI + stdin/stdout 都是 TTY 时才进入；[引导](../apps/cli/src/onboarding.tsx)会用实际配置发起一次请求检查连接，取消则退出并提示手工写入路径。无头与其他配置错误一律直接失败。
- **配置编辑器 / `/config`**：[`config-editor.tsx`](../apps/cli/src/config-editor.tsx) 中 Enter 进入编辑并暂存（数字字段校验正整数、布尔字段校验 `true|false`，非法输入留在当前输入行提示、不进草稿也不写滚屏历史）、Ctrl+S 保存并应用，编辑态的 Esc 先清空输入退回浏览、再按一次才关闭编辑器；API 密钥遮罩显示，未设置字段显示真实默认值（来自 host/core 默认解析，`context.window` 按当前草稿 `model` 经 `resolveContextWindow` 推导），可编辑字段是固定的一张表（12 项：4 个连接字段、`maxOutputTokens`、`showReasoning`、`mode`、`shell`、`language` 与 `context.window`/`reserveOutputTokens`/`compact`；已废弃的 `context.summaryModel` 以及 `autoTitle`、`webSearch`、`imageInput`、`permissions`、`defaultTier`、`modelTiers`、`auxiliary` 不在其中，但表单草稿会保留 `document.raw` 里这些未编辑字段并随保存写回；`autoTitle` 手改 `config.json` 后用 `/reload` 应用）。保存采用与 `/reload` 相同的原子激活管线：纯加载候选权限规则 → 预算检查/确认压缩 → 原子写盘（先写同目录临时文件再替换并检查外部修改）与 `saveModelSelection` → 同一提交点更新模型、provider、工具与 `permissionRules.current`（保留 `flagRules` 与内存会话 grants），成功才报告 `Configuration saved and applied` 并提示规则 warnings；若写盘后 `saveModelSelection` 失败则保留旧模型与旧权限规则并提示「Configuration saved. The running session kept its previous model and permission rules. ...」，不提交新权限规则。`mode` 仅作启动默认：写盘前会从草稿清洗 `mode: "auto"`，并在写盘成功后给出本地化清理提示（取消压缩或写盘/校验失败时磁盘不改也不出现该提示）；其它非法 `mode` 值由 schema 校验拒绝并提示保存失败，不会写盘。当前权限模式保持不变。
- **`/reload`**：重新读取并校验外部编辑的 `config.json` 与工作区权限规则文件（`.cooper/permissions.local.json`、`.cooper/permissions.json`）；采用「先纯加载候选规则、在激活点一次性提交」语义，只有模型/provider/工具与权限规则全部成功激活（含必要的超预算确认压缩和 `saveModelSelection` 成功）后才显示 `Configuration reloaded` 并提示权限规则 warnings。provider 构建失败、规则解析失败、压缩取消或失败、`saveModelSelection` 失败时，`active` 配置、`history` 与 `permissionRules.current` 全部保持原值，也不打印重载成功或规则 warnings（提示 `Still using the previous settings` 或直接取消）。切换端点后现有对话从下一轮起发往新端点；只改 `imageInput` 也会重建 provider。协议续传数据仍按 [Provider 的身份规则](providers.md)过滤（[测试](../apps/cli/test/reload.test.tsx) 与 [状态一致性测试](../apps/cli/test/config-consistency.test.tsx)）。
- `--show-reasoning` 覆盖文件中的 `showReasoning`。

## 模式选择

[`resolveStartupMode()`](../apps/cli/src/args.ts) 的优先级是 `--mode` > `config.json` 的 `mode` > `ask`；配置只接受 `plan`、`ask`、`acceptEdits`。会话从不保存或恢复模式：恢复会话时入口生成 `modeNotice`，说明当前进程实际使用的模式（TUI 显示、无头写 stderr）。配置文件与环境变量都不能选择 `auto`，它只能来自 `--mode auto` 或界面里的显式选择。系统提示保持模式中立，模式由[运行时通知](../packages/core/src/runtime-notice.ts)携带，见 [架构总览](architecture.md)。

相关测试：[参数](../apps/cli/test/args.test.ts)、[配置](../apps/cli/test/config.test.ts)、[设置](../apps/cli/test/settings.test.ts)、[无头](../apps/cli/test/headless.test.ts)、[运行指标](../packages/core/test/metrics.test.ts)、[引导](../apps/cli/test/onboarding.test.ts)、[热更新](../apps/cli/test/reload.test.tsx)、[流式行](../apps/cli/test/stream-lines.test.ts)、[恢复视图](../apps/cli/test/session-view.test.ts)。
