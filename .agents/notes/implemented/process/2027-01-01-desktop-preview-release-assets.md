# Agent Note: Windows Desktop Preview Installer in Public Releases

Status: implemented

## Problem

Windows Desktop 的 Inno 安装包构建与静默安装/卸载冒烟早已在 `package-validation.yml` 的 `inno-installers` job 持续验证，但公开预览 Release 只发布 CLI 资产：原 [Preview Release Channels](2026-12-23-preview-release-channels.md) 明确把 `CooperDesktopSetup` 排除在 `release.yml`、公开资产契约和 `audit` 之外。结果是外部 Windows 用户无法直接下载桌面端安装包试用，只能跑源码 `npm run dev:desktop` 或找内部构建。

维护者在 2027-01-01 拍板两件事：第一，公开 Windows x64 Desktop 以**预览**形式进入 `release.yml` 的公开 GitHub Release，与 CLI 一起发布；第二，重申版本列车推进顺序——修复优先发 `alpha` 到 `alpha` 指针，`alpha` 验证稳定后才进入 `rc` 并由维护者显式 `promote` 推进 `latest`。同时有硬边界必须如实对外说明、不能让用户误读为已支持：Desktop 安装包未做代码签名、macOS/Linux 没有 Desktop 原生包、Desktop 没有内置自动更新且在线 `cooper update` 尚未接入。此外，`promote` 要改的 `npm dist-tag` 不走 `npm publish`，不能用 OIDC trusted publishing；仓库目前没有 `npm-stage` environment 和 `NPM_STAGE_TOKEN`，`promote-preview-dist-tag.yml` 也从未运行过，空 secret 直接跑 apply 只会撞到含义模糊的 `npm whoami failed`。

## Decision

### 公开预览 Release 资产契约（本 Note 拥有）

`scripts/release-lib.mjs` 的 `expectedPayloadAssetNames(version)` 是负载资产清单的唯一事实源，返回排序后的 5 个文件：

1. `CooperDesktopSetup-<version>-windows-x64.exe`（新增，公开 Windows x64 Desktop 预览安装包）
2. `CooperSetup-<version>-windows-x64.exe`（Windows x64 CLI 安装包）
3. `cooper-<version>-linux-x64.tar.gz`
4. `cooper-launcher-<version>-linux-x64`
5. `install.sh`（内容即 tag commit 上的 `scripts/install-native-cli.sh`）

`expectedReleaseAssetNames(version)` 为这 5 个负载文件加 `SHA256SUMS` 并排序，共 **6 个 GitHub Release 资产**。npm `.tgz` 不挂到 GitHub Release，而是经 `npm publish` 的 `dist.integrity`（sha512）与发布后 tarball 下载复核参与 npm 侧审计，因此 `release.yml` 的跨侧验收同时覆盖 6 个 Release 资产与 1 个 npm tarball。

Desktop 安装包与 CLI 安装包享受同等的校验待遇：参与 `stage-release` 的精确文件名集合比对（`ls -A1 | sort` 对 `expectedPayloadAssetNames` 输出）、参与 `SHA256SUMS`（`sha256sum -t` 双空格文本格式并本地 `sha256sum -c` 自验）、写入 `release-manifest.json` 的 `assetSha256`（沿用既有语义：在 `SHA256SUMS` 写完后遍历 `assets` 目录所有文件，因此 `assetSha256` 含全部 6 个文件的哈希），并在 `audit` / `verifyGitHubRelease` / `verifyReleaseAssetSet` 中与 GitHub 资产 API 返回的 `digest` 逐项交叉核对。任何缺失或多出的文件（包括其他平台 Desktop 包、旧版本号安装包）都使资产集合校验失败；`SHA256SUMS` 自身不允许出现在 `SHA256SUMS` 条目里。

Desktop **不进入** `install.sh`、不进入 Linux runtime tarball，也不进入 npm tarball（npm tarball 仍严格只含 4 个文件）。常规 `audit` 保持轻量：只通过 `gh` 下载几百字节的 `SHA256SUMS` 并核对自身 `digest`，再比对各资产 API `digest`，不下载大安装包；作为补充，`release.yml` 的 `publish-github-release` 冒烟在 Release 转公开后用未认证的 `curl -fsSL` 从公网下载 URL 真实下载 `CooperDesktopSetup-<version>-windows-x64.exe` 与 `SHA256SUMS`，用 `sha256sum` 核对一致（不执行、不解压），验证用户点击的公网 URL 与字节完整性。

### `release.yml` 构建、验证与 notes 边界

- `validate` 不再 `--exclude "**/model-tiers.test.tsx"`，按 workspace 跑 core、Desktop、CLI 全部测试（`timeout-minutes` 调到 30 以容纳 model-tier TUI）。`package-validation.yml` 的测试排除策略不属于本次改动范围。
- 新增 `build-windows-desktop` job（`needs: validate`，`windows-latest`）：checkout tag commit、Node `26.13.0`、`npm ci`、非 8.3 短路径 `C:\Temp`、固定 URL 与 SHA-256 哈希校验安装 Inno Setup 7.1.1（写 `ISCC` 到 `GITHUB_ENV`）。Desktop 打包只用 Node/esbuild（`apps/desktop/build.mjs` 打 `main.cjs`/`preload.cjs`/`renderer.js` 并复制静态资源）加 `npm ci` 安装的 Electron 二进制和 Inno `ISCC.exe`，**不需要 Rust/cargo 工具链**。
- 该 job 先跑 `./scripts/windows/test-setup-redirection.ps1 -InnoCompiler $env:ISCC` 验证两个 `.iss` 的 `RedirectionGuard` 不向子进程传播，再跑 `./scripts/build-desktop-setup.ps1 -Version $version -InnoCompiler $env:ISCC`（**不传 `-InternalBuild`**：`setup-build-identity.ps1` 默认返回 `Channel = 'public'`、`InnoInternal = 0`；脚本内设置 `$env:COOPER_BUILD_CHANNEL = 'public'` 并在 `finally` 恢复原值；`apps/desktop/build.mjs` 通过 esbuild `define` 把 `COOPER_BUILD_CHANNEL` 编进 bundle，`packages/core/src/home.ts` 据此选 `.cooper` 数据目录）。CI 先断言版本等于 `${RELEASE_TAG#v}`，并核对 `dist/desktop-setup/CooperDesktopSetup-<version>-windows-x64.exe` 存在、非空且目录下恰有这一个 `.exe`（`build-desktop-setup.ps1` 自身不像 `build-native-setup.ps1` 那样调 `Assert-CooperCleanSourceWorktree`，干净性由全新 runner checkout tag 保证；stage 目录在脚本 `finally` 删除）。
- 该 job 的冒烟只在临时 runner 上把安装包装到 `$RUNNER_TEMP` 下（`/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=...`，`[Run]` 有 `skipifsilent` 不会启动 GUI），断言 `Cooper Desktop.exe` 存在、安装目录 `resources\app\package.json` 的 `name=cooper-desktop`、`productName=Cooper Desktop`、`version` 等于目标版本（不依赖已被清理的构建 stage，也不运行 exe 来验版本），随后跑 `unins000.exe /VERYSILENT` 并轮询确认没有从该安装目录运行的残留进程且主程序已删除。上传 artifact `release-windows-desktop` 由 `stage-release` 下载进 `${{ runner.temp }}/candidate/assets`（各构建 job 在不同 runner 上运行，输出目录互不冲突）。
- `stage-release` 的 Release notes 模板按 `info.version` / `info.line` 动态生成，不写死单一版本号；保留 `docs/releases/<version>.md` 插段逻辑与 alpha/rc 分支安装命令。模板明确写出上述平台边界、Desktop 预览包下载链接、未签名 SmartScreen 提示与 `Get-FileHash` 对照 `SHA256SUMS` 方法、`Cooper.Desktop` / `%USERPROFILE%\.cooper` 与内部版隔离及 `config.json`（含 `apiKey`）迁移步骤、覆盖安装升级/回退与 `cooper rollback` / `cooper update` 现状。alpha 提示建议显式用 `@alpha` 或精确版本安装，因为 `latest` 不会随 alpha 上传推进。

### 通道推进原则：alpha 优先修复（重申既有指针规则的应用顺序）

- 新修复与实验改动先进入 `alpha` 线（base 仍须满足大于所有已发布 rc base 的列车规则），发布到 `alpha` 只推进 npm `alpha` 指针，**绝不推进 `latest`**（也不动 `next`），让 `@alpha` 用户先拿到修复。
- 必须等 `alpha` 验证稳定后，才从验证过的代码进入 `rc`（`X.Y.Z-rc.N` 版本，上传只动 `next`），再由维护者显式 `promote` 把 `latest` 推进到该已验证的 rc。`promoteTargetInfo` 只允许 `-rc.` 版本作为 `latest` 目标，这条指针规则本次不改；README/USAGE 的默认裸 `npm install` 示例继续跟踪 `latest`（已提升 rc），不为 alpha 改默认示例，也不在 release workflow 中 bump 版本号。

### `promote` 的两种真实执行方式与防呆

`npm dist-tag add` 修改指针不走 `npm publish`，OIDC trusted publishing 只覆盖 `npm publish`，因此 `promote` 必须用以下两条路径之一，不存在“点一下 workflow 无需凭据即可 promote”：

1. **本地维护者会话（默认推荐，不依赖 GitHub environment）**：维护者 `npm login`（npm 会话 token 2 小时有效）后，先 `npm run release -- promote <rc-version>` 看 dry-run，再 `npm run release -- promote <rc-version> --apply`（开启 2FA 时交互输入 OTP 或传 `--otp <code>`）。这条路径用本地登录会话，不要求 `NODE_AUTH_TOKEN`，也不传 `--ci`。
2. **`promote-preview-dist-tag.yml` workflow**：`plan` job（默认 `mode: plan`）无凭据跑 dry-run，任何人可手动触发查看计划；`apply` job 需要 `mode: apply`、挂在 `npm-stage` environment（可配审批保护）之后，并要求仓库已创建 `npm-stage` environment 且配置 secret `NPM_STAGE_TOKEN`——一个有 `@cooper-intelligence/cooper-code` `dist-tag` 权限的 npm granular access token，作为 `NODE_AUTH_TOKEN` 传给 `promote <version> --apply`。

防呆有两层，都在真正改 registry 前失败：workflow `apply` job 在调用 promote 前用 shell 检查 `NPM_STAGE_TOKEN` 为空即打印配置 token 的两种解决路径并 `exit 1`；`scripts/publish-release.mjs` 的 `promoteCommand` 在非 noop 的 `--apply` 且 `process.env.CI` 非空时若 `NODE_AUTH_TOKEN` 为空/纯空白也提前抛出同样清晰的错误，不再落入 `npm whoami failed`。dry-run（不带 `--apply`）和 noop（`latest` 已指向目标版本）不需要 token；本地非 CI 环境的 `npm login` 路径完全不变。截至本决策落地，远端**尚未创建** `npm-stage` environment 与 `NPM_STAGE_TOKEN`，`promote-preview-dist-tag.yml` 也从未运行过。

## Alternatives considered

**继续把 Desktop 排除在公开 Release 之外（原 Preview Release Channels 的决定）。** 能完全避免未签名预览桌面的外部支持成本，但外部 Windows 用户始终没有一键安装包可用。维护者重新权衡后接受“以显式预览边界发布未签名 Windows 包”的支持成本；macOS/Linux 原生包仍不在本期范围。

**只把 Desktop 发到单独的非 `release.yml` Release，或只上传 CI artifact 不入资产契约。** 绕开 `expectedPayloadAssetNames` / `SHA256SUMS` / `audit` 会制造第二套不受版本契约约束的安装包来源，用户无法确认它与同 Release 的 CLI、npm 包来自同一 commit。纳入同一 `release.yml` 和同一资产契约后，缺包、多包或哈希不一致都会在转公开前后被机械拦截。

**本期同时为 Desktop 补齐 macOS/Linux 原生包、Authenticode 签名或内置自动更新。** macOS/Linux 原生打包与签名基础设施不存在，`cooper update` 在线更新也未实现；为了“看起来完整”而拖延 Windows 预览发布或在文案里暗示已支持，代价更大。选择如实写明边界先交付 Windows 预览包。

**给 `promote` 改用 OIDC trusted publishing，或空 token 时静默回退。** npm `dist-tag` 不支持 OIDC（官方机制只覆盖 `npm publish`）；空 secret 传给 `NODE_AUTH_TOKEN` 会变成空串并触发隐晦的 `npm whoami` 失败，回退到 runner 上并不存在的交互式登录更不可行。选择显式检查并在本地保留 `npm login` 路径。

## Consequences

- 公开预览 GitHub Release 从此固定为 6 个资产（5 个负载 + `SHA256SUMS`），其中新增一个约百余 MB 量级的 Windows Desktop 安装包。`stage-release` 上传与 `publish-github-release` 公网下载核对会增加少量耗时；`publish-github-release` 的 summary 按 `expectedPayloadAssetNames` / `expectedReleaseAssetNames` 动态计数并如实写明审计范围。
- 早于当前 6 资产契约的历史 Release（包括只有 4 个负载 + `SHA256SUMS` 共 5 个 CLI 资产的 `0.2.0-rc.1`、`0.2.1-alpha.1` 等）不会自动多出 Desktop 安装包，且新版不带 `--npm-only` 的 `audit` 会因资产集合不符而报错；核对这类历史版本应使用 `audit <version> --npm-only`，或在文档中说明其资产集属于历史契约。`stage-release` 对已公开 Release 重跑时只 diff `SHA256SUMS`，若远端是旧契约则 `SHA256SUMS` 不同而失败，不会覆盖已公开资产。
- Desktop 公开预览把未签名 SmartScreen 拦截、手动下载覆盖安装升级、`config.json` 手动迁移（从内部版）和潜在桌面端用户支持问题带入公开预览面；`Cooper.Desktop` 与 `Cooper.Desktop.Internal` 的 AppId 隔离和数据目录隔离保证与内部测试版并存互不污染（隔离机制见 [Internal Windows Builds](2026-11-22-internal-windows-builds.md)）。
- `promote-preview-dist-tag.yml` 的 `plan` 仍可无配置直接运行；在维护者配好 `npm-stage` / `NPM_STAGE_TOKEN` 之前，`apply` 会在预检阶段以明确的可执行指引失败（说明 `npm dist-tag` 不支持 OIDC、如何建 `npm-stage` 加 `NPM_STAGE_TOKEN`，或改用本地 `npm login` + `npm run release -- promote <version> --apply` 加 `--otp`）而不触碰 registry，本地 `npm login` + `promote --apply` 立即可用。
- 本 Note 部分取代 [Preview Release Channels](2026-12-23-preview-release-channels.md) 中「Desktop 暂不公开、`release.yml` 不构建、`audit` 拒绝 Desktop 资产、公开 Release 固定 5 个 CLI 资产」的条款（其 x64-only/arm64 不发布、Linux 安装脚本显式 `--version`、`0.2.0-alpha.3` npm 不回填决定继续有效），并在 [Staged Preview Dist-tags and Release Promotion](2026-12-29-staged-preview-dist-tags.md) 的 CI 流水线与三指针机制上补充资产清单、alpha 优先推进顺序与 `promote` 凭据防呆；指针快照断言与 tarball 三态幂等仍归后者拥有。git tag / R1 版本唯一事实源纪律见 [Release Tag Discipline](2026-11-10-tag-discipline.md)。

## Testing

- `apps/cli/test/release-lib.test.mjs` 由 `apps/cli` 的 `vitest run` 默认收集执行（默认 include 覆盖 `test/*.test.mjs`，本地 `npm test` 与 `release.yml` / `package-validation.yml` 的 `npm test --workspace @cooper-intelligence/cooper-code` 都会跑到它），覆盖：5 个负载资产与 6 个 Release 资产精确清单和排序确定性、返回值可变副本不污染后续调用、非预览版本拒绝；Desktop 在 `SHA256SUMS` 与 `digest` 交叉核对中通过；缺 Desktop 资产项、缺 Desktop `SHA256SUMS` 行、Desktop 哈希不匹配/缺失 `digest`（默认 `requireDigests: true`）、重复 Desktop 资产、`SHA256SUMS` 自列条目、额外未声明文件（含 mac Desktop 包、旧版本 Desktop 包，即使塞入 `SHA256SUMS` 也拒绝）均失败；`requireDigests: false` 仅容忍 `digest == null` 但仍拒绝错误 `digest`。
- `release.yml` 在临时 Windows runner 上做真实的 Inno 7 安装、RedirectionGuard 子进程检查、公开 Desktop `/VERYSILENT` 安装与卸载冒烟（本机开发纪律禁止运行公开安装包 exe，因此本地只做编译与静态/模拟校验），并在公网发布后做未认证 `curl` 下载 Desktop 哈希核对。`promote` 凭据防呆由 workflow shell 预检与 `publish-release.mjs` 的 CI 空 token 提前报错共同保证。
