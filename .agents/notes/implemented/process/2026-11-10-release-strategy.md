# Agent Note: npm Release Strategy

Status: implemented

## Problem

Cooper 目前没有任何分发渠道：用户只能 clone 仓库自己构建。开始发 npm 时会遇到
一组互相牵连、且改名成本随时间上升的一次性决策 —— 包名、发布什么、以什么形态
发布。npm 上无 scope 的 `cooper` 已被他人占用；组织 `cooper-intelligence` 与
发布账号已创建但从未使用。如果不把理由固定下来，半年后的维护者会重新
调研一遍，或者随手选一个「看起来合理」的名字，而包名一旦发布就很难再改
（用户肌肉记忆、文档、搜索排名都会锁死它）。

## Decision

发行策略分三层：**包名、首发形态、演进路线**。三层参照 Anthropic 发布
Claude Code 的实际做法（拆包核对过 0.2.x、1.0.x、2.1.322 三个阶段的 tarball）。
git tag 与不可变纪律见
[Release Tag Discipline](2026-11-10-tag-discipline.md)；npm 三指针、分阶段 CI 发布与 `promote` 提升规则见
[Staged Preview Dist-tags and Release Promotion](2026-12-29-staged-preview-dist-tags.md)。

### 包名与命令

- 包名 **`@cooper-intelligence/cooper-code`**，bin 命令 **`cooper`**。
- 产品名定为 **Cooper Code**：`-code` 后缀是品类信号，并给未来的「Cooper」
  产品族留出空间。

### 首发形态（阶段 1）

- **只发一个包**：CLI。`@cooper/core` 不单独发布，保持 `private`，随
  esbuild bundle 内置。
- 产物复用 `scripts/build.mjs`：单文件 ESM（入口自带 shebang），与 SEA
  管线共用同一 bundle。输出在**包根内**的 `apps/cli/dist/cooper.mjs`
  （不是仓库根 `dist/`）—— npm 的 `files` 白名单不能逃出包目录，SEA 的
  `sea-config.json` `main` 已同步指向该路径。
- `apps/cli/package.json` 具备：`name`、`bin`（`cooper` →
  `dist/cooper.mjs`）、`files` 白名单（只含 bundle，npm 自动附带
  `package.json` / `README` / `LICENSE`；顺带排除 `.env`、源码、
  `cooper.blob`、`cooper.exe`）、`publishConfig.access: "public"`
  （scoped 包默认按私有处理）、`license: "MIT"`、`engines.node >= 22.13.0`（持久会话锁的 `node:sqlite` 自该版本免标志）、
  `repository`、`description`、`keywords`；无 `private`。
- **发布包的 `dependencies` 为空**：bundle 已内联全部运行时依赖，
  workspace 的运行时依赖（`@cooper/core`、ink、react 等）一律在
  `devDependencies` —— 若留在 `dependencies`，用户安装时 npm 会去
  registry 解析根本不存在的 `@cooper/core@0.1.0`，直接装不上。
- `esbuild` 为直接 devDependency（此前只是 `tsx` 的传递依赖）。
- 发布护栏：`prepublishOnly` 在未设置 `AUTHORIZED` 环境变量时拒绝发布
  （思路抄 Claude Code，但落在 `prepublishOnly` 而非 `prepare`：
  `prepare` 在 workspace 的 `npm install` 时也会触发，会打断日常开发）。
  同一脚本里再跑 `npm test` 作为发布前检查；`prepack` 负责自动 build，
  保证 tarball 里永远是新 bundle。

### 演进路线

| 阶段 | 形态 | 对照 Claude Code | 触发条件 |
|---|---|---|---|
| 1（已落地） | 单文件 bundle 发 npm，零运行时依赖 | 0.2.x（`bin: cli.mjs`，35 MB） | 包装链路已验证，首发绑定开源日 |
| 2 | SEA 单文件可执行（`scripts/package.mjs` 已有），走 GitHub Releases | 与 npm 并行的原生分发 | 阶段 1 链路跑通后 |
| 3 | 平台子包 + `optionalDependencies` + postinstall 覆盖占位符 | 2.x（主包 200 KB + 8 个平台包） | 有真实用户、需要免 Node 运行时 |

阶段 3 的设计要点：子包带
`os`/`cpu`/`libc` 让 npm 自动选平台；子包版本与主包**精确锁定**（无 `^`）；
`bin` 放占位符，postinstall 把真二进制覆盖上去；占位符本身要能在安装被
跳过时打印清晰的修复指引。

### 发布流程

- **CI 主路径（`.github/workflows/release.yml`）**：tag 推送或手动 dispatch 触发后，从 tag commit 的 Linux 构建任务生成唯一的 npm `.tgz`（在 Linux 隔离 prefix 安装验证后，CI Windows 验证与正式发布不再重新打包它），并由 Linux、Windows CLI 与 Windows Desktop job 分别产出 Linux 原生资产、`CooperSetup` 与 Windows 公开预览 `CooperDesktopSetup`（Desktop 资产边界与未签名/无自动更新前提见 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md)）。候选资产先进入 draft GitHub Release；npm 上传通过 OIDC trusted publishing（`--provenance`）发布同一个 `.tgz` 到版本对应的**上传指针**（alpha → `alpha`，rc → `next`），registry 对账通过后才把 Release 转公开并做公网冒烟。
- **alpha 优先、`latest` 与 `promote`**：修复优先发 `alpha` 并只移动 npm `alpha` 指针，`alpha` 验证稳定后才进入 `rc`（上传只动 `next`）；`latest` 不随上传自动移动，验收通过后由 `npm run release -- promote <version>`（dry-run）与 `--apply` 显式提升。两种真实执行方式：① 本地 maintainer `npm login` 会话（2FA 加 `--otp`，不依赖 GitHub secret）；② `promote-preview-dist-tag.yml` workflow，其 `plan` 无凭据可跑，`apply` 要求已创建 `npm-stage` environment 并配置 `NPM_STAGE_TOKEN`（`npm dist-tag` 不支持 OIDC；缺 token 时 workflow shell 与脚本 CI 检查会提前报清晰错误）。完整三指针、列车规则与 `promote` 防呆由 [Staged Preview Dist-tags](2026-12-29-staged-preview-dist-tags.md) 与 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md) 拥有。
- **本地脚本兜底（`scripts/publish-release.mjs`）**：支持 `prepare <version>` 改 manifest 与 lockfile、`check`/`publish` 本地模式（固定 `COOPER_BUILD_VERSION` 只做一次 `npm pack`，本地完整 typecheck/test，随后把该确切 `.tgz` 传给 `npm publish <tarball>`，不再二次触发 `prepack`）以及 `publish --tarball <ci-tgz>`（直接发布已构建的 CI tarball，不重打包）。`publish --ci` 用于 CI OIDC job（跳过 `npm whoami` 与重复测试）。发布后核对 registry `dist.integrity` 与上传 tarball 一致、下载真实 tarball 复核 sha512 和 `--version`，`--push` 只推已在远端 `main`/`release/*` 分支祖先链内的 annotated tag。tag 与不可变纪律见 [Release Tag Discipline](2026-11-10-tag-discipline.md)。

## Alternatives considered

- **`@cooper-intelligence/cli`**：语义清楚、与目录对应，但包名不带品牌与
  品类信息，`npm i -g` 之后用户记住的是命令而非包名，npm 页面孤立看也不
  知道产品叫什么。输给了带产品名的方案。
- **`@cooper-intelligence/cooper`**：产品名 = 包名 = bin，三者一条线；
  「品牌零改动」看似稳，实为伪收益 —— 此刻尚未发布任何东西，改名成本是
  零，以后才是真的贵。且名字不带品类信号。
- **无 scope 的 `cooper-code`**：名字可用（已查 404），但归属个人账号
  而非组织；组织包才能多人共管、脱离个人账号存续，也与已建好的
  `cooper-intelligence` org 意图一致。
- **core + cli 双包发布**：core 的 `main` 目前直指 TS 源码，发它需要
  一整套 tsc 构建 + `exports` 映射 + 版本联动，而 npm 上没有任何库消费者，
  纯属提前优化。单包方案零依赖解析问题、单版本号即可发版。
- **只删除发布环境里的 `COOPER_BUILD_VERSION`，不显式赋值**：依赖
  `cliVersion` 在非字符串常量时回退到 `package.json` 确实等价，但显式赋目标版本
  意图更直白，也不依赖运行时回退分支。同时 `build.mjs` 仍对空串做忽略处理。
- **只在本地预检校验 bundle 的 `--version`，不拉远端 tarball 冒烟**：`npm publish`
  会在上传前再次触发 `prepack` 二次构建，本地预检通过不等于 registry 上的产物被
  验证过；发布后冒烟多花几秒下载，换取直接验证用户实际拿到的 tarball。
- **首发即上 GitHub Actions + provenance**：一步到位，但首次排错成本高
  （token、权限、构建环境全未知）；先手动跑通链路再自动化。
- **首发就做平台子包（阶段 3）**：需要 CI 矩阵构建、每平台约 340 MB 的
  上传，且 SEA 管线尚未在 CI 验证过；等有真实用户再做。

## Consequences

- 包名、bundle 路径、依赖布局、护栏均已落地；包已进入公开预览发布（npm 上已有
  `0.1.0-rc.1`、`0.2.0-alpha.x`、`0.2.0-rc.1` 等公开版本），早期“首发绑定开源日”的闸门已完成使命。
  预览期不发布无后缀正式版，相关重审条件见 [Release Tag Discipline](2026-11-10-tag-discipline.md)。
- **品牌一致性成本**：包叫 Cooper Code，README 及对外文案必须同步改，
  否则心智分裂。
- **单文件 bundle 的代价**：包体积数 MB；依赖升级必须发新版才能到达
  用户（没有运行时依赖树可增量更新）。阶段 1 接受此代价。
- **手滑发布**：`prepublishOnly` 护栏已实现并实测（未设 `AUTHORIZED`
  即失败；`npm install` 不受影响）；发布前 `npm pack` 人工检查；首发
  手动本身是一层验证。
- **scoped 包默认私有**：漏掉 `publishConfig.access: "public"` 会在
  发布时报错（显式失败，非静默），风险可控。
- **阶段演进不换名**：阶段 2/3 只改包内结构与分发通道，包名与 bin 保持
  不变；若未来要改名，须写新 Note 交叉链接本条。

## Testing

- 发布脚本规则测试：`apps/cli/test/release-lib.test.mjs`（由 CLI workspace 的 `vitest run` 自动执行；版本→上传 tag 推导与无后缀版本拒绝、SemVer/base 比较、`releaseBuildEnv` 固定版本且不修改原环境、`isOfficialRegistry` 官方源判定、`verifyAuditTags` 远端/本地 tag 对账、npm tarball 四文件断言、三态 integrity、三 dist-tag 隔离与 `promote` 规则、远端发布分支归属、`prepare` lockfile 同步、5 个负载资产含 Windows Desktop 预览安装包/6 个 Release 资产集合与 `SHA256SUMS`/`digest` 对账及缺包/多包拒绝、npm 12 JSON 归一化）。发布后 registry 冒烟在临时目录下载 tarball 解压（`tar` 调用传纯文件名避免 GNU tar 把 Windows 盘符冒号当远程主机），结束后清理临时目录。
- 早期首发验证记录：`npm run typecheck` 与 `npm test` 通过（core 470 + CLI 158 + Desktop 32，2 个平台相关跳过）。
- `npm pack` 内容恰为 4 文件（bundle + `package.json` + `README` +
  `LICENSE`），无源码、`.env`、blob、exe。
- 本地 tarball `npm i -g` 后 `cooper --help` 冒烟通过。
- SEA 管线（`npm run package`）在 bundle 路径变更后验证通过；ESM 嵌入需要
  Node 26+，npm 包本身仍运行在 Node 22.13+。
- GitHub Actions `Package validation` 在 Windows 上验证 npm tarball 的隔离安装、
  SEA 的 `--version`、CLI 与 Desktop 的 Inno Setup 构建及静默安装/卸载，并分别上传
  `cli-windows-installer` 与 `desktop-windows-installer` artifact。
  它使用 Node 26.13.0，并在其 workflow 中排除 CI 上耗时过长的 model-tier TUI 渲染测试；
  `release.yml` 的 `validate` 不再排除该测试，完整本地测试仍是本地脚本发布的预检项。公开预览 CI 发布由 `release.yml` 执行，
  规则见 [Staged Preview Dist-tags](2026-12-29-staged-preview-dist-tags.md)；外部 npm trusted
  publisher 与 GitHub environment 配置前提也在该 Note 中列明。
