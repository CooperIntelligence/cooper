# Agent Note: Staged Preview Dist-tags and Release Promotion

Status: implemented

## Problem

`0.2.0-rc.1` 发布后暴露出三件事同时成立、却没有一个统一流程承载它们：

1. **alpha 是持续存在的并行实验线，rc 是面向默认预览用户的候选线，但旧两指针规则把 rc 上传直接绑定到 `latest`。** 发 rc 时 npm 默认指针在 GitHub Release 草稿、Windows/Linux 原生资产和公网冒烟完成之前就已经移动；上传失败重跑与发布后被提升成了同一个动作。
2. **版本号顺序与通道别名此前没有分开讲清楚。** `latest` 是 npm 的默认安装别名，不等于“稳定版”；`0.2.0`（无预发布后缀）在 SemVer 里也是非预发布版本，不要求等到 `1.0.0`。如果 alpha 在同一 base 进入 rc 后继续发 `0.2.0-alpha.5`，SemVer 会把它排在 `0.2.0-rc.1` 前面（更小），用户切 `@alpha` 反而拿到按版本号排序更旧的构建。Cooper 发完 rc.1 后 `origin/main` 的 `apps/cli/package.json` 仍停在 `0.2.0-rc.1`，main 也没有声明下一个实验 base。
3. **执行链分裂。** Tag Discipline R6 写“先 publish 后推 commit/tag”，脚本 `--push` 却要求 tag commit 已在 `origin/main` 上；release-strategy Note 写发布用 CI 的 `package-npm` 产物，脚本却在发布者本机目录 `npm publish` 并触发 `prepack` 二次构建；`audit` 只核对 npm 与 git tag，不核对 GitHub Release、5 个资产、`SHA256SUMS` 或 Desktop 是否混入。rc.1 实际出现过 GitHub Release 已公开、资产尚未传完的窗口。Windows CI 还把 CLI 和 Desktop 安装包打进同一个 `windows-installers` artifact，而 README 把尚未达到对外质量要求的 `CooperDesktopSetup` 列进公开安装表。

参考对象 DeepSeek Harness 的公开事实（读取于 2026-12-29，代码固定在 commit [`c66d0951286d8351e85186dc50d660ae2703ba4c`](https://github.com/deepseek-ai/deepseek-harness/tree/c66d0951286d8351e85186dc50d660ae2703ba4c)）：npm `dist-tags` 当时为 `latest=0.4.0-rc.2`、`next=0.4.0-rc.2`、`alpha=0.4.1-alpha.1`、`stage=0.0.0-stage.1`；[`families.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/scripts/release/families.ts#L386-L392) 让 alpha 落同名 `alpha`、rc 落 `next`，[`npm-dist-tag.yml`](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/.github/workflows/npm-dist-tag.yml) 再单独移动 `latest`；[`publish.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/scripts/release/publish.ts#L192-L213) 用 registry `dist.integrity` 做“缺则发、同则跳、异则败”的三态判定；[`release.yml`](https://github.com/deepseek-ai/deepseek-harness/blob/c66d0951286d8351e85186dc50d660ae2703ba4c/.github/workflows/release.yml) 注释规定本地 bump、合入后人工打 tag、CI 不写仓库。Cooper 只借与自身约束吻合的部分：Cooper 只有一个公开 npm 包，却多一条 Windows/Linux 原生安装资产链，也没有近期发布无后缀版本的计划。

## Decision

本 Note 拥有**预览版本列车（含 alpha 优先推进顺序）、npm dist-tag 分配与提升分离（含 `promote` 规则、两种执行方式与凭据防呆）、tarball 完整性幂等发布、通用 CI 分阶段发布流水线与跨侧 `audit` 机制**。git tag 命名与不可变性、annotated tag 和 Note 先行纪律仍由 [Release Tag Discipline](2026-11-10-tag-discipline.md) 拥有（其对 npm 指针规则的部分决策由本 Note 取代）；x64 范围、Linux 原生安装显式 `--version` 与 alpha.3 不回填见 [Preview Release Channels](2026-12-23-preview-release-channels.md)；当前完整公开 Release 资产清单（含 Windows Desktop 预览安装包）、Desktop 预览边界、Desktop 专属构建/冒烟细节与 notes 的 Desktop 小节内容归 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md) 拥有，本 Note 的流水线段落引用这些边界而不另立第二份 owner。

### 预览版本列车与 alpha base

- 公开版本语法保持 `X.Y.Z-alpha.N`、`X.Y.Z-rc.N`，git tag 为同名加 `v` 的 annotated tag。带 `-alpha.` / `-rc.` 的版本一律是 SemVer 预发布版本，GitHub Release 一律 `prerelease: true`。
- **任何无预发布后缀的版本（无论 `0.x.0` 还是 `1.0.0`）都不在近期计划内**，脚本与规则继续拒绝。决定引入无后缀版本前另写新 Note 重审指针与发布策略；不把 `0.x.0` 和 `1.0.0` 混为一谈，也不把 `latest` 解释为正式稳定承诺。
- **base 列车规则**：常规迭代 base 递增 patch（如 `0.2.0` → `0.2.1`），里程碑级变化递增 minor（如 `0.3.0`）。一个 base 一旦在 npm 出现任何 `-rc.` 版本，后续新上传的 alpha 的 base 必须严格大于所有已发布 rc 的 base（`0.2.0` 进入 rc 后，下一条 alpha 从 `0.2.1-alpha.1` 或更高 base 开始，不再发 `0.2.0-alpha.5`）。发 alpha 时版本必须按 SemVer 严格高于当前 `alpha` 指针目标；同一 base 内 N 递增。跨通道指针（`latest` 与 `alpha`）之间互不比较大小，各自独立移动。
- `prepare <version>` 负责在干净工作区把 `apps/cli/package.json` 与 `package-lock.json` 的 `packages["apps/cli"].version` 改成目标版本（不自动 git commit、不打 tag），校验目标版本高于当前版本、npm 上未占用、alpha base 满足上述规则。默认 README/USAGE 的安装说明跟踪已提升的 `latest`（rc）线；alpha 版本的安装命令由该 Release 的 notes 与脚本输出给出（`@alpha`）。
- tag 指向的 commit 其 `apps/cli/package.json` 版本必须等于 tag 版本，并且该 commit 必须已经在远端 `origin/main` 或 `origin/release/*` 分支上（发布前校验，避免 npm 已发布而源码 commit 还只在某台机器上）。串行期 rc 修复合入 `main`；当 `main` 已推进到下一个 alpha base 而又需维护旧 rc base 时，可从对应 tag 切 `release/<base>` 分支发布后续 rc，再把修复同步回 `main`。

### 三个 npm dist-tag 与提升分离

预览期使用三个 npm dist-tag，各自含义固定：

| dist-tag | 含义 | 移动方式 |
|---|---|---|
| `alpha` | 当前实验线最新 alpha | 发布 alpha 时由脚本/CI 显式 `npm publish <tgz> --tag alpha` 移动，只动 `alpha` |
| `next` | 已上传、尚未完成全部发布验收的最新 rc | 发布 rc 时显式 `--tag next` 移动，只动 `next`，**不动 `latest`** |
| `latest` | 完成发布验收后推荐给默认预览用户的版本（预览期指向 `-rc.` 版本，非稳定版承诺） | 只由 `promote <version>`（脚本或专用 workflow）移动 |

- **通道推进坚持 alpha 优先（维护者重申）**：新修复先发布到 `alpha` 线并只推进 npm `alpha` 指针（绝不动 `latest` 与 `next`），让 `@alpha` 用户先拿到修复；必须等 `alpha` 验证稳定后，才从验证过的代码进入 `rc`（`-rc.` 版本，上传只动 `next`），再由维护者显式 `promote` 把 `latest` 推进到该已验证的 rc。`alpha` 发布不在同一次流程里直接推 `latest`。
- `promote <version>` 默认是 **dry-run plan**，打印当前 `latest`、目标版本和动作（`forward` / `rollback` / `noop`），不改 registry；加 `--apply` 才执行 `npm dist-tag add`。目标必须是已在 npm 发布的 `-rc.` 版本，不允许把 `latest` 指向 alpha。`--apply` 校验并断言 `alpha` 与 `next` 指针未被改动。`promote` 允许回拨 `latest` 到更旧的已发布 rc，用于回滚。
- 上传后的发布审计断言：本次上传只移动了本线上传指针（alpha → `alpha`，rc → `next`），其余指针快照保持不变；所有存在的 `latest`/`alpha`/`next` 指针都必须指向已发布且后缀匹配的版本（`next` 在首次 rc 上传到 `next` 之前允许不存在）。

### 精确 tarball、`dist.integrity` 三态与发布幂等

- **发布步骤永远发布一个确切的 `.tgz` 文件，不发布目录**：本地 `publish`（不带 `--tarball`）预检只执行一次 `npm pack` 生成临时 `.tgz`，校验四文件（`LICENSE`、`README.md`、`dist/cooper.mjs`、`package.json`）、解压运行 `--version` 后直接发布该文件；`publish --tarball <path>` 直接校验并发布调用者给定的 `.tgz`（例如 CI 产物），不在本机重打包。这样避免了“预检打包一次、publish 时 `prepack` 再打包一次”的字节不一致。
- 实测 npm 12.2.3 对 `npm publish <tarball>` 不执行 `prepack` 与 `prepublishOnly`（本地 dry-run 探针记录），因此发布护栏完全由脚本、CI 审批和 npm 权限承担；`prepublishOnly` 的 `AUTHORIZED` 环境变量检查只继续拦截直接的目录发布。R3 禁止在脚本/CI 之外裸跑 `npm publish`。
- 上传前用 `npm view <pkg>@<version> dist.integrity` 读取 registry 状态，**只有明确 E404/404 才算未发布**（网络错误直接失败，不误判为可发布）：
  - 未发布 → 上传本地/CI tarball；
  - 已存在且 `dist.integrity` 等于本地 `.tgz` 的 `sha512-<base64>` → 视为同一批产物重跑，跳过上传且**不强改指针**（若上传指针当前不指向该版本，则只核对版本与 integrity，不回拨已被更新版本占用的指针）；
  - 已存在但 integrity 不同 → 立即失败，提示版本号对应内容已变，禁止重发。
- `npm publish` 返回非零但版本已在 registry 出现时，重查 `dist.integrity`：与本次 tarball 一致按已发布继续对账，不一致报错。发布成功后核对 registry `dist.integrity` 与本地 tarball 一致，并下载 registry 真实 tarball 再次校验其 sha512 与 `--version`。npm 12.2.3 的上传可以在 `npm publish` 返回退出码 0 后仍处于异步处理队列（CLI 提示 `Your package is being processed and may take a few minutes to become available`），叠加 packument CDN 缓存，版本可见可能延迟数分钟；发布后 registry audit 因此按最多 10 分钟的截止时间轮询（间隔 15 秒），超时以退出码 2 报出并提示只跑 `audit`、切勿换字节重发。
- 本地模式预检继续要求 `npm whoami` 为包 maintainer、跑完整 `npm run typecheck` 与 `npm test`；`--ci` 模式跳过 `npm whoami` 和重复测试（CI validate job 已在 tag commit 上跑过 typecheck 和测试），因为 OIDC trusted publishing 的令牌是在 `npm publish` 内部交换的，发布前调 `npm whoami` 反而会失败。

### CI 分阶段流水线、promote 入口与跨侧 audit

- **预览发布 workflow** `.github/workflows/release.yml` 支持 `push` 到 `v*` tag，以及 `workflow_dispatch` 传入已有 `tag`（用于不删除、不重打 tag 地恢复失败发布；`concurrency` 不取消进行中的发布）。构建公开交付面：npm `.tgz`（一次 `npm pack`）、Linux x64 runtime tarball、Linux x64 launcher、`install.sh`、Windows x64 `CooperSetup`，以及 Windows x64 公开 Desktop 预览安装包 `CooperDesktopSetup`（不构建 macOS/Linux Desktop 包）。
  1. `validate`：checkout 指定 tag commit，校验 annotated tag、`tag^{} == HEAD`、manifest 版本等于 tag 去掉 `v`、commit 在远端 `origin/main` 或 `origin/release/*` 上，跑 typecheck 与 core/Desktop/CLI 全部测试（不排除 `model-tiers.test.tsx`，job `timeout-minutes: 30` 以容纳全量测试；`package-validation.yml` 在 main 合入 #86 后同样不排除测试文件），执行 `check --ci` 与 `check:notes`。
  2. 并行构建 job 从该 tag commit 产出各自产物并做冒烟：npm tarball 在 Linux 隔离 prefix 安装验证 `--version`/`--help`；Linux native 产物经 shellcheck 和 `--from` 安装验证；Windows CLI job 构建 `CooperSetup` 并做静默安装/卸载验证；`build-windows-desktop` job（`needs: validate`、`windows-latest`）构建公开 `CooperDesktopSetup` 并上传 `release-windows-desktop` artifact——其构建参数/公开身份（无需 Rust、不传 `-InternalBuild`）、RedirectionGuard 与静默安装/卸载断言细节由 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md) 拥有。
  3. `stage-release`：`needs` 包含上述全部构建 job（`pack-npm`、`build-linux-native`、`build-windows-cli`、`build-windows-desktop`），下载各产物到同一 `candidate/assets`（npm `.tgz` 单独放 `candidate/npm`），用 `expectedPayloadAssetNames(version)`（唯一事实源）与 `ls -A1 | sort` 精确比对恰好 5 个负载资产（含 Windows Desktop 预览 Setup），为这 5 个文件生成 `SHA256SUMS`（`sha256sum -t`，双空格文本格式）并本地 `sha256sum -c` 自验，写候选 `release-manifest.json`（版本、git tag、commit、npm tarball sha512 integrity、`uploadDistTag`、`movesLatestOnPublish: false`，以及 `assetSha256` 记录 `assets` 目录全部 6 个文件含 `SHA256SUMS` 的 sha256——`assetSha256` 随 `release-manifest.json` 只进 `release-candidate` Actions artifact 留档，不被 `audit` 读取；写前断言目录文件名恰等于 `expectedReleaseAssetNames`）。生成与版本线匹配的 Release notes（模板机制：按 `info.version`/`info.line` 生成，alpha 写 `@alpha` 并建议显式 `@alpha`/精确版本、说明 `latest` 不受影响，rc 写精确 `@<版本>` 并说明 `latest` 需 `promote` 后才移动，Node 版本取 `engines.node`；其中 `## Desktop 预览版（Windows x64）` 小节及平台边界的内容归 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md) 拥有）。若 tag commit 中存在 `docs/releases/<version>.md`（`<version>` 不带 `v` 前缀，如 `0.2.1-alpha.2`），将其非空内容作为变更亮点/行为变化与回滚说明段插在安装说明之前；该文件随 bump PR 进入 tag 并在重跑草稿时自动带入 notes。随后上传到 **draft** GitHub Release。GitHub REST 的 `/releases/tags/{tag}` 对 draft 返回 404，因此 `stage-release`、`publish-github-release` 与脚本 `audit` 统一定位方式：调用列表接口 `releases?per_page=100`（对持有写权限的调用者包含 draft），用 `findReleaseByTag` 按 `tag_name` 精确匹配并用返回的数字 `id` 做后续 PATCH。重跑时复用已有 draft 并覆盖同名资产，不重新创建 tag；已公开的 Release 不会被重新覆盖资产（只 diff 远端 `SHA256SUMS`）。
  4. `publish-npm`：job 级 `concurrency: npm-publish` 串行化 npm 写入，`environment: npm-publish`，`id-token: write` + `--provenance`（固定安装 npm `12.2.3` 保证 trusted publishing 支持），调用 `node scripts/publish-release.mjs publish --tarball <tgz> --ci --provenance` 完成三态发布与 registry 对账。
  5. `publish-github-release`：npm 对账通过后才把已挂齐资产的 draft Release 一次性改为 `draft=false`、`prerelease=true`，随后运行完整 `node scripts/publish-release.mjs audit <version>`（核对 6 个 Release 资产集合、`SHA256SUMS` 与 5 个负载 `digest`、npm 与远端 tag；不读 `assetSha256`）、从 GitHub 公网 URL 下载 `install.sh` 的真实一行安装冒烟、npm 全局安装冒烟，以及按 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md) 的 Desktop 公网字节冒烟规则用未认证 `curl` 下载公网 Desktop 安装包核对 `SHA256SUMS`（不执行不解压）。**此 workflow 不移动 `latest`**：alpha 已由上传移动 `alpha`；summary 按真实资产口径报告（6 个 Release 资产 + npm tarball），rc 在 summary 里如实写明本地 `npm login` 与 workflow `npm-stage`/`NPM_STAGE_TOKEN` 两种 `promote` 前置条件。
- **`promote` 的两种执行方式与凭据防呆（本 Note 唯一拥有）**：`promote` 改的是 `npm dist-tag add`，**不走 `npm publish`**，npm 的 OIDC trusted publishing 只覆盖 `npm publish`，因此 `promote` 不存在“无需凭据点一下 workflow 自动 promote”，只有以下两种真实执行方式：
  1. **本地维护者会话（推荐、立即可用，不依赖 GitHub environment/secret）**：maintainer `npm login`（npm 会话 token 2 小时有效）后先 `npm run release -- promote <rc-version>` 看 dry-run，再 `npm run release -- promote <rc-version> --apply`（开启 2FA 时交互输入 OTP 或传 `--otp <code>`）。这条路径使用本机登录会话，不要求 `NODE_AUTH_TOKEN`，也不传 `--ci`（`promote` 参数解析本身拒绝 `--ci`）。
  2. **`promote-preview-dist-tag.yml` workflow**：只接受 `workflow_dispatch`，输入 `version`（`-rc.` 版本）与 `mode`（默认 `plan`）。`plan` job 无凭据执行 dry-run plan，**有仓库写权限的用户可手动触发（无需 `NPM_STAGE_TOKEN`）**（`workflow_dispatch` 要求仓库写权限）。`apply` job 在 `mode == 'apply'` 时运行，挂在 `npm-stage` environment（建议配 required reviewers 审批保护）之后，把 secret `NPM_STAGE_TOKEN` 作为 `NODE_AUTH_TOKEN` 传给 `node scripts/publish-release.mjs promote "$TARGET_VERSION" --apply`。凭据防呆有两层：
     - **workflow shell 预检**：`apply` 在 promote 步骤之前检查 `[ -z "$NPM_STAGE_TOKEN" ]`，为空即打印配置 `npm-stage`/`NPM_STAGE_TOKEN` 与本地 `npm login` 两条指引并 `exit 1`，在任何 npm 调用前拦截。
     - **脚本内检查**：`release-lib.mjs` 的纯函数 `promoteCredentialGuardError({ githubActions, nodeAuthToken })`（不读 `process.env`）仅当 `githubActions === "true"` 且 `nodeAuthToken` 缺失/非字符串/为纯空白时返回错误消息字符串，否则返回 `null`；`publish-release.mjs` 的 `promoteCommand` 把 `{ githubActions: process.env.GITHUB_ACTIONS, nodeAuthToken: process.env.NODE_AUTH_TOKEN }` 传给该纯函数并在返回非空时抛 `Error`。调用位置在 dry-run 与 noop（`latest` 已指向目标版本）提前 return 之后、`verifyRegistryConfig()`/`verifyNpmLogin()`/`npm dist-tag` 之前（此前脚本只做了两次只读 `npm view` 计算 plan），因此在任何 registry 写操作、`npm whoami` 与 `dist-tag` 变更前拦截。当 `GITHUB_ACTIONS` 未设或为 `"false"`（哪怕本地设了 `CI` 或 `CI="false"`）时不拦截，继续走原有本地 `npm login` 的 `npm whoami` 路径；dry-run 与 noop 不需要 token。报错消息明确给出两条出路：建 `npm-stage` 配 `NPM_STAGE_TOKEN`，或本地 `npm login` 后执行 `npm run release -- promote <version> --apply`（加 `--otp <code>`）。
- **外部配置前提**：GitHub environment 与 npm trusted publisher 属于网页侧配置，不在仓库内自动创建。CI 自动 npm 发布首次使用前，维护者必须在 npm 包设置里配置绑定 `release.yml` 与 `npm-publish` environment 的 trusted publisher，并在 GitHub **Settings → Environments** 建 `npm-publish` environment（必须配 required reviewers 或等效部署限制，否则能推 `v*` tag 的账号可不经审批触发发布）；若要用 `promote-preview-dist-tag.yml` 的 `apply` job，还要在同一 **Settings → Environments** 页面新建 `npm-stage` environment（建议配 required reviewers），并在其 Secrets 中添加 `NPM_STAGE_TOKEN`——一个对 `@cooper-intelligence/cooper-code` 有 `dist-tag`（写）权限的 npm granular access token。截至 2027-01-01 已查明：远端不存在 `npm-stage` environment 与 `NPM_STAGE_TOKEN`（只有 `npm-publish`），`promote-preview-dist-tag.yml` 从未运行过（`plan` 模式不需要 secret）。未配置时 tag 触发的流水线只会在草稿 Release 或发布前安全失败，不会移动 `latest`；`promote` 的 `apply` 会明确报配置指引失败，不会动 registry；本地 `publish --tarball` / `promote --apply` 用 maintainer 登录即可独立完成同样动作。
- **`audit [version]` 跨侧对账**：默认核对 npm 版本与 `dist.integrity` 存在、三个 dist-tag 形状合法（`latest`/`next` 为 `-rc.`、`alpha` 为 `-alpha.` 且都在 `versions` 中，不要求历史版本仍是指针尖端）、`origin` 上同名 annotated tag 存在且与本地同名 tag（若有）同 commit、GitHub Release 存在且非 draft、`prerelease: true`、`tag_name` 匹配、资产集合恰好等于 `expectedReleaseAssetNames(version)` 给出的 6 个公开资产（`expectedPayloadAssetNames` 的 5 个负载文件含 Windows Desktop 预览安装包，加 `SHA256SUMS`；任何多余、缺失或重复文件都拒绝）。`audit` 只下载几百字节的 `SHA256SUMS` 资产，并校验其自身 SHA-256 等于 GitHub 资产元数据的 `digest`；随后解析 5 行校验和并与 GitHub 各负载资产的 `digest`（`sha256:...`）逐项比对，再用 tag commit 上的 `scripts/install-native-cli.sh` 内容哈希核对 `install.sh` 资产 digest，因此无需在 `audit` 内下载几十/上百 MB 的安装包就能发现资产错配或漏传（公网 URL 字节核对由 `release.yml` 的 Desktop 下载冒烟补充）。`audit --npm-only` 只核对 npm 与远端/本地 tag（供发布中间态或早于 6 资产契约的历史版本使用）。`0.2.0-alpha.3` 缺 npm 版本是 [Preview Release Channels](2026-12-23-preview-release-channels.md) 已决定不回填的例外，`audit` 不会把它伪装成通过。

## Alternatives considered

**维持两指针，rc 上传直接 `--tag latest`。** 少一个 dist-tag、脚本分支少，但默认安装指针会在原生安装资产未验收前先移动，失败后只能事后拨回。选择 `next` 承接 rc 上传、`latest` 显式提升，成本只是多一个主要作暂存用的指针。

**保持旧两指针但把 `latest` 也改成上传后手工 `npm dist-tag add` 移动。** 同样能解耦提升，但需要 publish 用一个临时 tag 上传；`next` 名字直接表达“已上传待推广的预览候选”，且与 DSH 的 rc 上传去向一致。`next` 在 promote 后与 `latest` 同指最新已验收 rc，下一次 rc 上传时再前进。

**alpha 继续留在当前 rc 的同一 base（如 `0.2.0-rc.1` 后再发 `0.2.0-alpha.5`）。** 实现上不用算新 base，但违反“同 base 内 alpha 早于 rc”的直觉顺序：`0.2.0-alpha.5 < 0.2.0-rc.1`，且 alpha 与 rc 在同一代码基线上角色重叠。改用严格大于所有已发布 rc base 的规则。

**继续在本机目录 `npm publish` 或发布时重新 `prepack`。** 预检通过的是第一次 pack 的字节，真正上传的是第二次构建的字节；本机 Node/esbuild/未跟踪文件状态也会影响产物。改为一次 pack 后发布确切 `.tgz`，跨机重跑用 sha512 对账。

**在 `release.yml` 末尾自动把 `latest` 切到新 rc。** 少一次人工点击，但公网 `install.sh` 冒烟或人工验收发现问题时，`latest` 已经被改动；保留显式 `promote` 给维护者一个清晰的放行闸门，并天然支持回滚拨针。

**照抄 DSH 的 `dsh-v*` tag 前缀与多包 plan/apply 指针脚本。** Cooper 只有一条公开 npm 包序列，没有 vendor/native 多版本序列共用仓库 tag 的冲突，也没有多包分次移动指针的中间不一致问题；单包一次 `npm dist-tag add` 已是原子操作。故只保留 `v{version}`。

**为了 CI 重跑而允许删除、移动或重打远端 tag。** 与 R5 不可变纪律直接冲突，也会改变已经公开链接指向的 commit；`workflow_dispatch` 传入已有 tag 加上基于 integrity 和 draft 状态的幂等步骤，不需要动 tag。

**`audit` 每次都下载全部 Release 资产重新算 SHA-256。** 最强但也最慢（早期约 85 MB，加入约百余 MB 的 Desktop 安装包后更大），早期实测下载 CI 大 artifact 多次超时。GitHub Release 资产 API 已提供服务端计算的 `digest` 字段（rc.1 当时实测其 5 个 CLI 资产均存在且与 `SHA256SUMS` 一致），用其交叉核对校验清单可把常规审计控制在秒级；`release.yml` 的公网冒烟阶段仍会真实下载并运行 CLI 安装、另用未认证 `curl` 下载 Desktop 安装包核对一次哈希（见 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md)）。

**alpha 修复未经验证就直接推 `latest`，或修复一律绕过 `alpha` 直接发 `rc`。** 前者跳过预览验证窗口直接冲击默认用户，违背指针隔离初衷；后者让 `@alpha` 实验线失去先行承接修复与快速试错的定位。维护者明确重申 alpha 优先：修复先发 `alpha`（只动 `alpha`），`alpha` 验证稳定后再进入 `rc` 并经显式 `promote` 推 `latest`。

**`promote` 空 token 时静默回退或依赖 OIDC 完成 dist-tag 提升。** `npm dist-tag` 不走 `npm publish`，npm 的 OIDC trusted publishing 覆盖不到它；空 secret 只会导致 `npm whoami` 报隐晦错误。改为 workflow shell 与 CI 脚本双层提前检查，引导配置 `NPM_STAGE_TOKEN` 或本地 `npm login`。

## Consequences

- npm 上会一直保留 `next` 指针；rc 上传后到 `promote --apply` 之前，裸 `npm install -g` 仍安装上一个已提升的 `latest`，`@next` 安装的是刚上传待验收的 rc。文档必须如实区分这两个指针，不再把 `latest` 描述成随每次 rc 上传自动更新。
- 规则代码集中在 `scripts/release-lib.mjs`（纯函数）与 `scripts/publish-release.mjs`（命令执行器），命令集合为 `prepare <version>`、`check [--tarball <tgz>] [--ci]`、`publish [--tarball <tgz>] [--push] [--otp <code>] [--ci] [--provenance]`、`promote <version> [--apply] [--otp <code>]`、`audit [version] [--npm-only] [--tarball <tgz>]`。
- `audit` 对 GitHub 侧的检查依赖 runner/本机可用且已登录的 `gh` CLI；早于当前 6 资产约定（5 个负载文件含 Windows Desktop 预览安装包 + `SHA256SUMS`）的历史 Release（如只有 5 个 CLI 资产的 `0.2.0-rc.1`）资产集合不同，完整 `audit` 会如实报错，核对它们应使用 `--npm-only`。
- CI trusted publishing 与 `npm-stage` token 属于 GitHub/npm 网页侧配置，不在仓库内自动创建；配置前本地脚本发布精确 tarball 与本地 `promote` 是可用兜底（`promote-preview-dist-tag.yml` 的 `plan` 无需 token 可直接用）。
- 仓库 `apps/cli/package.json` 的版本号（`main` 上当前为 `0.2.1-alpha.1`）只由独立 bump PR 中的 `prepare` 显式推进，不由发布 workflow 自动 bump 或回写仓库。

## Testing

`apps/cli/test/release-lib.test.mjs` 由 `apps/cli` 的 `vitest run` 默认收集（`test/release-lib.test.mjs` 匹配默认 include 的 `.test.mjs`），在本地 `npm test` 和 CI 的 `npm test --workspace @cooper-intelligence/cooper-code` 中均会执行。它覆盖：alpha→`alpha`、rc→`next` 映射与无后缀版本拒绝；预览版本 SemVer 比较与 base 比较（含 `alpha.10 > alpha.2`、跨 base 比较）；alpha base 大于所有已发布 rc base 且高于旧 `alpha` 指针（含 registry `0.0.0-stage` 等非列车版本不误解析）；alpha/rc 上传只动对应上传指针、其余指针快照不变；`latest` 提升 plan 的前进/回滚/noop、`--apply` 后只动 `latest` 的结果校验、禁止把 alpha promote 到 `latest`；`sha512` integrity 计算与三态判定（missing 发布、同 integrity 跳过、异 integrity 拒绝、缺 integrity 拒绝）；tag commit 远端分支归属（`origin/main` 与 `origin/release/*` 通过、普通 feature 分支拒绝）；`prepare` 同步改 manifest 与 lockfile 且不修改原对象；5 个预期负载资产（含 Windows Desktop 预览安装包）与 6 个预期 Release 资产集合及排序确定性、缺失 Desktop（资产列表或 `SHA256SUMS`）拒绝、Desktop `digest` 不匹配/重复拒绝、额外未声明文件（含塞入 `SHA256SUMS`）拒绝、`SHA256SUMS` 双空格与 `*文件名` 解析、重复/畸形校验和行拒绝、自列 `SHA256SUMS` 拒绝、`install.sh` 与 tag 源脚本哈希核对、`findReleaseByTag` 对 draft/已公开 Release 列表的精确匹配与重复拒绝、GitHub Release `tag_name`/`draft`/`prerelease` 校验。`promote` 凭据防呆纯函数 `promoteCredentialGuardError` 由 `release-lib.test.mjs` 的单元测试覆盖：`githubActions="true"` 配缺失/空/纯空白 token 返回含 `NPM_STAGE_TOKEN` 与 `npm login` 指引的错误字符串、配有效 token 返回 `null`；`githubActions` 未设（含环境中 `CI="false"` 时传给它的值）或为 `"false"` 等非 `"true"` 值时无 token 也返回 `null`，并断言函数源码不直接读 `process.env`。其行为位置事实是：在任何 registry 写操作、`npm whoami` 与 `dist-tag` 变更前拦截（脚本内先执行只读 `npm view` 计算 plan；workflow shell 预检则在任何 npm 调用前拦截），且检查位于 dry-run 与 noop 提前返回之后，本地非 GitHub Actions 的 `npm login` 路径不需要 token。

本机另做了两项一次性机制验证（未写入仓库测试，记录当时状态）：GitHub API 上 rc.1 当时的 5 个 CLI 资产 `digest` 与其 `SHA256SUMS` 完全一致；npm 12.2.3 对 `npm publish <tarball> --dry-run` 不执行探针包的 `prepack` / `prepublishOnly`。
