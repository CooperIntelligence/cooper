# Agent Note: Preview Release Channels

Status: implemented

## Problem

alpha/rc 预览期已经出现文档与渠道脱节。`0.2.0-alpha.3` 有 git tag 和 GitHub Release，但 npm 版本表里没有它，`alpha` 指针还停在 `0.2.0-alpha.2`；README 的 npm 裸安装走 `latest`，拿到的仍是更旧的 `0.1.0-rc.1`。Linux native launcher 在 alpha.4 进入公开预览，但原来的 `releases/latest/download/install.sh` 一行安装依赖 GitHub 的 `releases/latest`，它不解析 Pre-release，所以 alpha/rc 阶段返回 404；alpha.3 又早于 launcher 的实现，没有安装脚本、launcher 和 `SHA256SUMS`。文档还曾承诺未经验证的 arm64，并把安装脚本写成不需要版本号。

## Decision

公开 Release 只发布 **x64** 资产：CLI 部分为 `CooperSetup-<版本>-windows-x64.exe`、`cooper-<版本>-linux-x64.tar.gz`、`cooper-launcher-<版本>-linux-x64`、`install.sh`，加上 Windows x64 Desktop 预览安装包 `CooperDesktopSetup-<版本>-windows-x64.exe`，以及覆盖其余 5 个负载文件的 `SHA256SUMS` 共 **6 个文件**（完整资产清单与 Desktop 边界由 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md) 拥有），arm64 不进公开 Release，直到有真实测试。alpha.4 起 **Linux native launcher 是公开的预览变更点**，安装脚本沿用 `--version` 显式选版；launcher 的 `setup_version` 对 `-alpha.` 版本记录 `Channel::Alpha`、其他公开版本记录 `Channel::Latest`（源码见 `apps/cli/launcher/src/main.rs`）。因为 GitHub 的 `releases/latest` 不解析 Pre-release，README/USAGE 的 alpha/rc 一行安装必须显式传版本，例如 `curl -fsSL https://github.com/CooperIntelligence/cooper/releases/download/v0.2.0-rc.1/install.sh | sh -s -- --version 0.2.0-rc.1`；每个默认安装跟踪的版本更新时替换命令中的版本号，具体某次 Release 的安装命令以该 Release notes 为准。脚本不自动发现最新 Pre-release，在线安装缺 `--version` 时在发起任何网络请求或创建安装目录前直接报错退出（不回退查询 GitHub `/releases/latest`，也不再解析 API JSON）。安装脚本解析 `SHA256SUMS` 时同时接受双空格与 `*文件名`（Git Bash 默认二进制格式）两种条目，避免因生成端工具不同而误报“无此文件条目”。PATH 软链冲突（`~/.local/bin/cooper` 已存在且非软链接，或 `~/.local/bin` 不是目录）在下载与安装提交之前预检失败（`--skip-path` 跳过软链预检），悬空软链接作为可替换软链允许安装；`HOME` 未设置且缺少显式 `--install-root` 或软链管理未跳过时同样预检失败。资产由 `.github/workflows/release.yml` 在 tag commit 上构建并先传到 draft Release，`SHA256SUMS` 用 `sha256sum -t` 生成（机制与跨侧审计见 [Staged Preview Dist-tags](2026-12-29-staged-preview-dist-tags.md)）。

**Windows x64 Desktop 以预览安装包形式进入公开 Release**：自 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md) 起，原「Desktop 暂不公开、`release.yml` 不构建、`audit` 拒绝 Desktop 资产」的边界被该 Note 部分取代——`CooperDesktopSetup-<版本>-windows-x64.exe`（AppId `Cooper.Desktop`、用户数据目录 `~/.cooper`）进入 `release.yml` 构建与公开 GitHub Release，纳入 `SHA256SUMS` 与 `audit` 的 `digest` 交叉核对。它以显式预览边界发布：未做代码签名、无内置自动更新（在线 `cooper update` 也未接入）、macOS/Linux 仍不提供 Desktop 原生安装包。Desktop 同时仍可通过源码预览（`npm run dev:desktop`）和 [Windows 内部构建](2026-11-22-internal-windows-builds.md) 获取，内部版保持独立 AppId `Cooper.Desktop.Internal` 与 `~/.cooper-internal` 与公开版并存隔离。`audit` 仍通过 GitHub 列表接口定位 Release，对草稿能给出明确的“仍是 draft”报错而不是裸 404。`package-validation.yml` 继续构建并静默安装/卸载测试 Desktop，artifact 命名为 `desktop-windows-installer`（CLI 为 `cli-windows-installer`），与 `release.yml` 的 `release-windows-desktop` 分开。

npm 的 `0.2.0-alpha.3` 缺版不回填：alpha.3 已经以 git tag 和 GitHub Release 公开，版本号不可复用；补发旧代码只会新增一个过时构建和一次发布风险。该版本因此长期保持 npm 版本列表空档，完整 `audit` 对它是已知的未通过项而非已发布版本。npm 的 `alpha`、`next`、`latest` 三指针分配、`latest` 提升规则与 alpha base 列车规则现由 [Staged Preview Dist-tags and Release Promotion](2026-12-29-staged-preview-dist-tags.md) 拥有（部分取代本 Note 原先对 `0.2.0-alpha.4` 之后指针映射的描述）。维护者重申的推进顺序是 **alpha 优先**：修复先发到 `alpha` 渠道只动 `alpha` 指针，`alpha` 验证稳定后再进入 `rc`，`latest` 只由经验证的 `-rc.` 版本经显式 `promote` 推进（alpha 上传绝不动 `latest`）。README/USAGE 的默认 npm 安装命令对应 `latest`（预览期指向已提升的 rc，不写 `@next` 作为默认），`@alpha` 用于实验线说明；每次发布后可用 `npm run release -- audit <version>` 一次性对账 npm、远端 tag 与 GitHub Release 资产（早于 6 资产契约的历史 Release 用 `--npm-only`），不能再把「打了 tag、建了 Release」当成「npm 已发布」。

## Alternatives considered

**从 `v0.2.0-alpha.3` 回填发布到 npm。** 能让 npm 的 alpha 版本连续，但会把两周前的旧构建重新公开，还要为它重复构建、验证和发布；用户真正需要的是 alpha.4，跳过 alpha.3 不违反 semver 或版本不复用规则。

**改 `install.sh` 让它自动解析最新 Pre-release。** 可以继续用不带版本号的 URL，但预览期显式版本更确定、也避免依赖 GitHub API 的通道排序；等发布通道稳定后再考虑自动发现。当前显式版本已经能走通 launcher 的 alpha 分支。

**继续撤下一行安装，并声称 alpha/rc 不能用 native launcher。** 这是错误的归因：launcher 已有 `Channel::Alpha` 并支持 `--version`，实际限制只是 `releases/latest` 不解析 Pre-release。alpha.4 的核心变更点就是 Linux 原生安装，文档应如实展示带版本号的命令。

**继续在文档里承诺 arm64。** 没有测过的架构不应进入公开资产；文档必须按实际发布的 x64 资产写。

**暂缓公开 Desktop，只靠内部构建与源码预览支撑测试。** 这是本 Note 原先的取舍：UI 与交互质量问题在公开安装包里会变成外部用户的支持成本，当时决定内部构建隔离、CI 继续冒烟并把 artifact 与 CLI 分开。维护者后来重新权衡并决定以显式预览边界（写明未签名、无自动更新、平台限制）把 Windows x64 Desktop 纳入与 CLI 同车的公开发布，当前决策由 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md) 拥有；本条保留为被部分取代方案的真实记录。

## Consequences

npm 的版本列表留下 alpha.3 空档（`0.0.0-stage` 等早期 stage 版本也仍在 registry 中，规则扫描 `versions` 时会跳过非 alpha/rc 字符串）。Linux x64 从 alpha.4 起有原生 launcher、显式版本的安装脚本和 `cooper rollback`；在线 `cooper update` 仍不可用，后续预览版需要按新版本号重新运行安装脚本。所有公开原生安装说明只覆盖 x64。Windows x64 Desktop 公开预览安装包的加入让未签名 SmartScreen 提示、覆盖安装升级与桌面支持成本进入公开预览面，具体边界与代价由 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md) 记录；macOS/Linux Desktop 与 arm64 仍无公开原生安装包。早于 6 资产契约发布的旧 Release 资产保持不变，不能用新版完整 `audit` 的资产数硬套。
