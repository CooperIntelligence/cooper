# Agent Note: Windows Desktop Preview Installer in Public Releases

Status: implemented

## Problem

Windows Desktop 的 Inno 安装包构建与静默安装/卸载冒烟早已在 `package-validation.yml` 的 `inno-installers` job 持续验证，但公开预览 Release 只发布 CLI 资产：原 [Preview Release Channels](2026-12-23-preview-release-channels.md) 明确把 `CooperDesktopSetup` 排除在 `release.yml`、公开资产契约和 `audit` 之外。结果是外部 Windows 用户无法直接下载桌面端安装包试用，只能跑源码 `npm run dev:desktop` 或找内部构建。

维护者在 2027-01-01 拍板：公开 Windows x64 Desktop 以**预览**形式进入 `release.yml` 的公开 GitHub Release，与 CLI 一起发布。落地这一决定要解决三个只属于资产与 Desktop 边界的问题：① 原资产契约、`SHA256SUMS` 与 `audit` 都把 Desktop 排除在外，扩展后仍须只有一份资产清单事实源，任何缺包、多包或哈希错配都能机械拦截；② Desktop 预览有不可掩盖的硬边界（未做 Authenticode 代码签名、macOS/Linux 没有 Desktop 原生包、无内置自动更新且在线 `cooper update` 尚未接入、与内部测试版 AppId 和数据目录不同），必须随每次自动生成的 Release notes 如实写出，不能让用户误读为已具备完整商业分发能力；③ 常规 `audit` 只核对 GitHub API 的 `digest` 而不下载大安装包字节，约百余 MB 的 Desktop 安装包在用户实际点击的公网下载 URL 上是否字节一致，需要专门的冒烟补充。npm 三指针分配、alpha 优先推进顺序与 `promote` 凭据/防呆由既有 owner Note 承载，不属于本 Note 的决策范围。

## Decision

本 Note 只拥有三件事：**公开预览 Release 的资产清单与 Desktop 资产边界**、**Desktop 预览安装包的对外平台/签名/升级与数据目录边界**、以及 **Desktop 专属构建/冒烟与 Release notes 的 Desktop 小节内容边界**。npm 三指针分配、alpha 优先推进顺序、`promote` 规则/执行方式/凭据防呆，以及通用 CI 分阶段流水线机制（`validate` 测试集与超时参数、`stage-release` 汇总上传流程、`publish-npm`、`publish-github-release` 通用步骤、notes 模板整体结构与 `docs/releases/<version>.md` 插段机制）均由 [Staged Preview Dist-tags and Release Promotion](2026-12-29-staged-preview-dist-tags.md) 拥有，本 Note 只引用、不重复维护。

### 公开预览 Release 资产契约（本 Note 拥有）

`scripts/release-lib.mjs` 的 `expectedPayloadAssetNames(version)` 是负载资产清单的唯一事实源，返回排序后的 5 个文件：

1. `CooperDesktopSetup-<version>-windows-x64.exe`（公开 Windows x64 Desktop 预览安装包）
2. `CooperSetup-<version>-windows-x64.exe`（Windows x64 CLI 安装包）
3. `cooper-<version>-linux-x64.tar.gz`
4. `cooper-launcher-<version>-linux-x64`
5. `install.sh`（内容即 tag commit 上的 `scripts/install-native-cli.sh`）

`expectedReleaseAssetNames(version)` 为这 5 个负载文件加 `SHA256SUMS` 并排序，共 **6 个 GitHub Release 资产**。npm `.tgz` 不挂到 GitHub Release，而是经 npm 侧 `dist.integrity`（sha512）发布审计；npm tarball 仍严格只含 4 个文件，Desktop **不进入** `install.sh`、不进入 Linux runtime tarball，也不进入 npm tarball。

Desktop 安装包与 CLI 负载享受同等的资产契约校验：纳入精确文件名集合比对与 `SHA256SUMS`（`sha256sum -t` 双空格文本格式，覆盖且只覆盖 5 个负载，不允许自列 `SHA256SUMS` 条目，生成端做 `sha256sum -c` 自验）。Desktop 安装包与 `SHA256SUMS` 中的 5 个负载条目在 `audit` / `verifyGitHubRelease` / `verifyReleaseAssetSet` 中与 GitHub 资产 API `digest` 交叉核对——`audit` 只下载 `SHA256SUMS` 并用 `verifySha256Digest` 核对 `sumsAsset.digest`，再用 `SHA256SUMS` 的 5 行与各负载 `digest` 比对（默认 `requireDigests: true` 要求每个负载 digest 合法且相等），外加 `install.sh` 与 tag commit 源脚本哈希核对，因此 `audit` 无需下载安装包字节。**`assetSha256` 不被 `audit` 读取**（`assetSha256` 含 6 个文件的哈希，沿用生成顺序语义在 `SHA256SUMS` 写完后遍历 `assets` 目录计算，随候选 `release-manifest.json` 只写入 `release-candidate` Actions artifact，不上传 GitHub Release）。任何缺失、重复或多出的文件（包括其他平台 Desktop 包、旧版本号安装包，即使同时塞进 `SHA256SUMS`）都使资产集合或校验清单校验失败；早于 6 资产契约的历史 Release 由 `--npm-only` 对账（机制见 [Staged Preview Dist-tags](2026-12-29-staged-preview-dist-tags.md)）。

### Desktop 专属构建与冒烟边界

- `release.yml` 的 `build-windows-desktop` job（`needs: validate`、`runs-on: windows-latest`）从 tag commit 构建公开 Desktop 安装包：checkout tag commit、`actions/setup-node@v4`（Node `26.13.0`、`cache: npm`）、根目录 `npm ci`、非 8.3 短路径 `C:\Temp`、固定 URL `innosetup-7.1.1-x64.exe` + 精确 SHA-256（`8a5a6711c3766a6e5fb74f280ba0e3551e719ce94538d901fdbd1f8f9920b3f0`）校验安装 Inno Setup 7.1.1（写 `ISCC` 到 `GITHUB_ENV`）。Desktop 打包只用 Node/esbuild（`apps/desktop/build.mjs` 打 `main.cjs`/`preload.cjs`/`renderer.js` 并复制 html/css/png）加 `npm ci` 安装的 Electron 二进制和 Inno `ISCC.exe`，**不需要 Rust/cargo 工具链**。
- 该 job 先跑 `./scripts/windows/test-setup-redirection.ps1 -InnoCompiler $env:ISCC` 验证两个 `.iss` 的 `RedirectionGuard` 不向子进程传播，再跑 `./scripts/build-desktop-setup.ps1 -Version $version -InnoCompiler $env:ISCC`（**不传 `-InternalBuild`**：`setup-build-identity.ps1` 默认返回 `Channel = 'public'`、`InnoInternal = 0`；脚本内设置 `$env:COOPER_BUILD_CHANNEL = 'public'` 并在 `finally` 恢复原值；`apps/desktop/build.mjs` 通过 esbuild `define` 把 `COOPER_BUILD_CHANNEL` 编进 bundle，`packages/core/src/home.ts` 据此选 `.cooper` 数据目录）。CI 先断言版本等于 `${RELEASE_TAG#v}`，并核对 `dist/desktop-setup/CooperDesktopSetup-<version>-windows-x64.exe` 存在、非空且目录下恰有这一个 `.exe`（`build-desktop-setup.ps1` 自身不像 `build-native-setup.ps1` 那样调 `Assert-CooperCleanSourceWorktree`，公开模式也不拒绝覆盖同名旧产物，干净性由全新 runner checkout tag 保证；stage 目录在脚本 `finally` 删除）。上传 `release-windows-desktop` artifact（`if-no-files-found: error`），路径精确为 `dist/desktop-setup/CooperDesktopSetup-*-windows-x64.exe`。
- 该 job 的冒烟只在临时 runner 上把安装包装到 `$RUNNER_TEMP` 下（`/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=...`，`[Run]` 有 `skipifsilent` 不会启动 GUI，绝不启动 exe 验版本），断言安装命令退出码为 0、`Cooper Desktop.exe` 存在、安装目录 `resources\app\package.json` 的 `name=cooper-desktop`、`productName=Cooper Desktop`、`version` 等于目标版本（不依赖已被清理的构建 stage），随后跑 `unins000.exe /VERYSILENT`（检查退出码）并轮询（最多 60s）确认没有从该安装目录运行的残留进程且主程序已删除。
- Desktop 资产的公网字节冒烟规则（挂在 `publish-github-release` 通用流程中的位置归 Staged Preview Dist-tags 拥有）：Release 转公开后用未认证的 `curl -fsSL` 从公网下载 URL 下载 `CooperDesktopSetup-<version>-windows-x64.exe` 与 `SHA256SUMS`，用 `awk -v f=... '$2 == f'` 精确匹配该文件名行交给 `sha256sum -c -` 核对一致（不执行、不解压；空匹配时 `sha256sum` 报错并在 `set -euo pipefail` 下失败），验证用户点击的匿名公网 URL 提供与清单一致的字节。

### Desktop 预览边界与 Release notes 小节（本 Note 拥有）

公开 Desktop 预览包的对外硬边界：只提供 Windows x64 原生安装包；AppId `Cooper.Desktop`、默认安装目录 `%LOCALAPPDATA%\Programs\Cooper Desktop`、产品名与主程序 `Cooper Desktop` / `Cooper Desktop.exe`、用户数据目录 `%USERPROFILE%\.cooper`（`~/.cooper`）；与内部测试版 **Cooper Desktop Internal**（AppId `Cooper.Desktop.Internal`、数据目录 `%USERPROFILE%\.cooper-internal`，隔离机制见 [Internal Windows Builds](2026-11-22-internal-windows-builds.md)）互不影响、可并存；未做 Authenticode 代码签名、无内置自动更新、在线 `cooper update` 尚未接入；macOS 与 Linux 暂不提供 Desktop 原生安装包（macOS 也不提供 CLI 原生安装包，npm 包理论上可经 Node.js 在 macOS 安装但官方验证平台仅为 Windows x64 与 Linux x64），也不发布 arm64。

Release notes 模板的整体结构、alpha/rc npm 安装命令分支与 `docs/releases/<version>.md` 插段归 [Staged Preview Dist-tags](2026-12-29-staged-preview-dist-tags.md) 拥有；本 Note 拥有其中的 Desktop 内容边界：顶部平台说明不得再写「不含 Desktop 安装包」或暗示 macOS/Linux 有原生包，并写明上述平台边界；必须包含 `## Desktop 预览版（Windows x64）` 小节，按 `info.version` 动态写出 `[CooperDesktopSetup-<version>-windows-x64.exe](<baseUrl>/<file>)` 链接与 `SHA256SUMS` 链接、`未进行 Authenticode 代码签名` 与 SmartScreen「更多信息 → 仍要运行」提示及 `Get-FileHash .\CooperDesktopSetup-<version>-windows-x64.exe -Algorithm SHA256` 代码块、AppId `Cooper.Desktop` 与 `%USERPROFILE%\.cooper` 隔离说明及从内部版复制 `.cooper-internal\config.json`（含 `apiKey`）到 `.cooper\config.json` 的步骤、覆盖安装升级/旧包回退（`~/.cooper` 配置会话不受影响）和 `cooper update` 未接入提示；CLI 原生版 `cooper rollback` 提示随 CLI 段落保留。模板中不写死某一个具体发布版本号。

三指针分配、alpha 优先推进顺序与 `promote` 规则/两种执行方式/凭据防呆（含 `npm-stage` 与 `NPM_STAGE_TOKEN` 前置配置、`npm dist-tag` 不支持 OIDC、防呆纯函数条件与触发时机、报错指引）由 [Staged Preview Dist-tags and Release Promotion](2026-12-29-staged-preview-dist-tags.md) 唯一拥有；该 Note 已完整承载这些规则全文，本 Note 不重复。

## Alternatives considered

**继续把 Desktop 排除在公开 Release 之外（原 Preview Release Channels 的决定）。** 能完全避免未签名预览桌面的外部支持成本，但外部 Windows 用户始终没有一键安装包可用。维护者重新权衡后接受“以显式预览边界发布未签名 Windows 包”的支持成本；macOS/Linux 原生包仍不在本期范围。

**只把 Desktop 发到单独的非 `release.yml` Release，或只上传 CI artifact 不入资产契约。** 绕开 `expectedPayloadAssetNames` / `SHA256SUMS` / `audit` 会制造第二套不受版本契约约束的安装包来源，用户无法确认它与同 Release 的 CLI、npm 包来自同一 commit。纳入同一 `release.yml` 和同一资产契约后，缺包、多包或哈希不一致都会在转公开前后被机械拦截。

**本期同时为 Desktop 补齐 macOS/Linux 原生包、Authenticode 签名或内置自动更新。** macOS/Linux 原生打包与签名基础设施不存在，`cooper update` 在线更新也未实现；为了“看起来完整”而拖延 Windows 预览发布或在文案里暗示已支持，代价更大。选择如实写明边界先交付 Windows 预览包。

## Consequences

- 公开预览 GitHub Release 固定为 6 个资产（5 个负载 + `SHA256SUMS`），其中新增一个约百余 MB 量级的 Windows Desktop 安装包；`stage-release` 上传与公网 Desktop 字节核对会带来少量额外网络耗时。
- 早于当前 6 资产契约的历史 Release（包括只有 4 个负载 + `SHA256SUMS` 共 5 个 CLI 资产的 `0.2.0-rc.1`、`0.2.1-alpha.1` 等）不会自动多出 Desktop 安装包，且新版不带 `--npm-only` 的 `audit` 会因资产集合不符而报错；核对这类历史版本应使用 `audit <version> --npm-only`（`stage-release` 对已公开 Release 的重跑行为归 Staged Preview Dist-tags 的流水线规则约束，不会覆盖已公开资产）。
- Desktop 公开预览把未签名 SmartScreen 拦截、手动下载覆盖安装升级、`config.json` 手动迁移（从内部版）和潜在桌面端用户支持问题带入公开预览面；`Cooper.Desktop` 与 `Cooper.Desktop.Internal` 的 AppId 隔离和数据目录隔离保证与内部测试版并存互不污染（隔离机制见 [Internal Windows Builds](2026-11-22-internal-windows-builds.md)）。
- 本 Note 部分取代 [Preview Release Channels](2026-12-23-preview-release-channels.md) 中「Desktop 暂不公开、`release.yml` 不构建、`audit` 拒绝 Desktop 资产、公开 Release 固定 5 个 CLI 资产」的条款（其 x64-only/arm64 不发布、Linux 安装脚本显式 `--version`、`0.2.0-alpha.3` npm 不回填决定继续有效）。三指针、alpha 优先推进顺序、`promote` 执行方式与凭据防呆及由此产生的 `promote-preview-dist-tag.yml` 配置后果均由 [Staged Preview Dist-tags and Release Promotion](2026-12-29-staged-preview-dist-tags.md) 拥有；git tag / R1 版本唯一事实源纪律见 [Release Tag Discipline](2026-11-10-tag-discipline.md)。

## Testing

- `apps/cli/test/release-lib.test.mjs` 由 `apps/cli` 的 `vitest run` 默认收集执行（默认 include 覆盖 `test/*.test.mjs`，本地 `npm test` 与 CI 中 `release.yml` / `package-validation.yml` 的 `npm test --workspace @cooper-intelligence/cooper-code` 都会跑到它），覆盖资产契约：5 个负载资产与 6 个 Release 资产精确清单和排序确定性、返回值可变副本不污染后续调用、非预览版本拒绝；Desktop 在 `SHA256SUMS` 与 `digest` 交叉核对中通过；缺 Desktop 资产项、缺 Desktop `SHA256SUMS` 行、Desktop 哈希不匹配/缺失 `digest`（默认 `requireDigests: true`）、重复 Desktop 资产、`SHA256SUMS` 自列条目、额外未声明文件（含 mac Desktop 包、旧版本 Desktop 包，即使塞入 `SHA256SUMS` 也拒绝）均失败；`requireDigests: false` 仅容忍 `digest == null` 但仍拒绝错误 `digest`。
- `release.yml` 在临时 Windows runner 上执行 Inno 7 安装、`test-setup-redirection.ps1`、公开 Desktop `/VERYSILENT` 安装与卸载冒烟（不启动 GUI）与公网未认证 `curl` 下载 Desktop 哈希核对；本机开发纪律禁止运行公开安装包 exe，因此本地只验证仅编译产物与脚本断言，不拿本机安装冒烟充当验证。`promote` 凭据防呆纯函数的测试归属见 [Staged Preview Dist-tags](2026-12-29-staged-preview-dist-tags.md)。
