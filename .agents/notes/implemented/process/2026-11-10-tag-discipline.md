# Agent Note: Release Tag Discipline

Status: implemented

## Problem

发布要在 GitHub 和 npm 两侧各留标签，而两侧都没有内建的纪律：git tag 可以随手乱命名、npm 的默认 `latest` 指针会跟随上传方式漂移。没有成文规则时，指针会在某次手滑后指向实验版本、tag 会漏打或打错名、版本号会被不同字节复用，事后无人说得清某个版本该从哪个 commit 来。

本 Note 现在只拥有**公开版本语法、git tag 命名与不可变性、版本号与 tag 纪律（R1/R2/R5/R6/R7 的 tag 部分）以及规则先行原则（R8）**；npm dist-tag 的具体分配（`alpha` / `next` / `latest`）、上传与提升分离、指针快照审计与分阶段发布流水线的决策由 [Staged Preview Dist-tags and Release Promotion](2026-12-29-staged-preview-dist-tags.md) 拥有（部分取代本 Note 原先的 npm 指针分配与直接 `--tag latest` 规则）。包名、bundle 形态与演进路线见 [npm Release Strategy](2026-11-10-release-strategy.md)，x64 原生安装与 alpha.3 空档见 [Preview Release Channels](2026-12-23-preview-release-channels.md)，Windows Desktop 预览安装包纳入后的当前公开资产清单与 Desktop 边界见 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md)。

## Decision

### 版本语法（两侧共同的连接键）

```
{base}-{train}.{N}        train ∈ { alpha | rc }
例：0.2.1-alpha.1   0.2.0-rc.1
```

- 同一 base 内 SemVer 强制 `alpha < rc`（`alpha.10 > alpha.2`，数字段按数值比较）；跨 base 先按 `major.minor.patch` 数值比较，因此 `0.2.1-alpha.1 > 0.2.0-rc.1`。
- **当前只发布带 `-alpha.N` 或 `-rc.N` 的版本**。任何无后缀 `X.Y.Z`（包括 `0.2.0` 这种普通非预发布版本，不要求等到 `1.0.0`）都需要先另立 Note 重审指针规则并扩展脚本；在那之前 `release-lib.mjs` 一律拒绝。
- base 推进与 alpha/rc 并行规则（含“某 base 一旦有已发布 rc，就不再给该 base 发新 alpha”）由 [Staged Preview Dist-tags](2026-12-29-staged-preview-dist-tags.md) 定义。

### GitHub 侧：git tag 体系

- **命名**：`v` + 完整版本号，annotated —— `v0.2.1-alpha.1`、`v0.2.0-rc.1`。alpha/rc 的通道身份编码在版本号里。
- **一一对应**：每个已发布到 npm 的版本（含每个 alpha、rc）恰好一个同名 git tag，指向 `apps/cli/package.json` 的 `version` 恰好等于该版本号的 commit（可以是 bump commit 本身，也可以是包含该版本号的 release PR merge commit；rc.1 的 tag 就指在 merge commit `47e3867` 上）。
- **tag 只做不可变锚点，不承担 npm 指针语义**。GitHub 侧不设可移动的 `alpha` / `latest` 标签；已推送到 origin 的 tag 永不移动、永不删除。
- **tag commit 必须在远端发布分支上**：打 tag 的目标 commit 必须已能从 `origin/main` 或某个 `origin/release/*` 分支到达（本地与 CI 预检都会核对远端分支祖先关系）。串行期 tag commit 在 `origin/main`；当 `main` 已推进到下一个 alpha base 而需要在 `release/<base>` 分支维护旧 rc 时，tag 可打在 `release/<base>` 分支的发布 commit 上，发布后把修复同步回 `main`。
- GitHub Release 挂在同一个 `v` tag 上，`prerelease: true`，公开资产必须由该 tag 的 commit 在 CI 构建；先上传完整资产到 draft，验收后再转为公开（机制见 [Staged Preview Dist-tags](2026-12-29-staged-preview-dist-tags.md)）。

### npm 侧：dist-tag 指针规则归属

npm 的 `alpha`、`next`、`latest` 三个指针的含义、上传 tag 映射（alpha → `alpha`，rc → `next`）、`promote` 提升/回滚与快照校验全部由 [Staged Preview Dist-tags and Release Promotion](2026-12-29-staged-preview-dist-tags.md) 定义，本 Note 不重复维护另一份指针表。核心不变量是：alpha 上传只动 `alpha`，rc 上传只动 `next`，`latest` 只由显式 `promote` 移动到已发布的 `-rc.` 版本。

### 纪律规则

- **R1** 公开版本唯一事实源：`apps/cli/package.json` 的 `version`；`package-lock.json` 的 `packages["apps/cli"].version` 与之同步（`npm run release -- prepare <version>` 一并修改），版本 bump 独立成 commit（`chore(release): <version>`）。
- **R2** 每个发布到 npm 的版本对应一个 `v{version}` annotated git tag。tag 可以提前作为发布预留打在候选 commit 上（允许“有 tag 但发布未完成”的窗口），但绝不能把同一个 tag 改指别的 commit；历史例外 `v0.2.0-alpha.3` 有 tag 与 GitHub Release 而按决策不回填 npm，见 [Preview Release Channels](2026-12-23-preview-release-channels.md)。
- **R3** 禁止裸 `npm publish`（目录或 tarball）：上传必须经 `scripts/publish-release.mjs` 或其驱动的 CI workflow 执行，发布的是预先校验过的确切 `.tgz` 文件，调用者手传 `--tag` 一律拒绝，dist-tag 由脚本按版本线推导。`promote` 命令只负责移动 `latest`，不上传包。
- **R4** 通道指针隔离：alpha 上传只动 `alpha`，rc 上传只动 `next`，`latest` 只由 `promote` 移动且目标必须是已发布 `-rc.` 版本。推进顺序坚持 alpha 优先：修复先发 `alpha` 并只动 `alpha` 指针，`alpha` 验证稳定后再进 `rc` 并显式 `promote` 推 `latest`。快照前后断言见 [Staged Preview Dist-tags](2026-12-29-staged-preview-dist-tags.md)。
- **R5** 不可变纪律：npm 版本号不复用；已推送到 origin 的 tag 不移动、不删除；已发布版本不删除。指针回滚 = 用 `promote`（或 `npm dist-tag add` 恢复被误改的实验指针）把指针拨回旧的已发布版本，不删任何版本或 tag。
- **R6** tag 与发布顺序分两条受控路径（tag commit 的版本号都必须匹配 tag，且 commit 已在远端 `main` 或 `release/*` 分支上）：
  - **CI 主路径**：本地 `prepare` bump → PR 合入 `main`（或 `release/<base>` 分支）→ 在该 commit 打 annotated tag 并 `git push origin refs/tags/v...` → tag 触发 `.github/workflows/release.yml`（也允许用 `workflow_dispatch` 对同一已有 tag 重跑）→ CI 校验 tag/版本/远端分支祖先关系 → draft Release 与资产验收 → npm 上传与 registry audit → Release 转公开与公网冒烟 → 需要时另行 `promote` 移动 `latest`。
  - **本地脚本兜底路径**：bump PR 已合入远端 `main`（或 `release/<base>`）→ 在该 commit 的干净 checkout 上打本地 annotated tag → `npm run release -- check` → `npm run release -- publish [--tarball <ci-tgz>]`（脚本内预检先确认 tag commit 已在远端 `main`/`release/*` 分支，npm 上传后做 registry integrity/tarball 冒烟）→ 加 `--push` 时脚本在 npm audit 通过后执行 `git push origin refs/tags/<tag>` → 用 CI 产物补齐并发布 GitHub Release（`prerelease: true`）→ `audit` 跨侧对账 → 需要时 `promote`。
  - 本地兜底路径的 `--push` 只推 tag 本身，绝不自动推分支；tag 未在本地 HEAD 或与远端同名 tag 冲突时拒绝推送。
- **R7** 校验分三层：
  - **tag 与提交预检**（`publish-release.mjs`）：工作区干净；`refs/tags/v{version}` 存在且 object type 为 annotated `tag`；`tag^{} == HEAD`；manifest version 与 tag 对应；fetch 远端分支后确认 `tag^{}` 在 `origin/main` 或 `origin/release/*` 的祖先链内；registry 与 `@cooper-intelligence:registry` 配置及包内 `publishConfig.registry` 均指向官方 `registry.npmjs.org`。本地非 `--ci` 模式额外检查 `npm whoami` 成功且为包 maintainer，并在非“同 integrity 已上传”的情况下要求目标版本尚未在 npm 发布（查不到明确 404 不视为未发布）。
  - **产物与 npm 校验**：精确 `.tgz` 只含 4 个预期文件（`LICENSE`、`README.md`、`dist/cooper.mjs`、`package.json`），manifest 版本正确，解压后 `cooper.mjs --version` 等于目标版本；本地模式固定 `COOPER_BUILD_VERSION` 只执行一次 `npm pack`，本地跑完整 `npm run typecheck` 与 `npm test`。发布后按 `dist.integrity` 与 dist-tag 快照对账并下载真实 tarball 复核 sha512 与 `--version`（详细规则见 [Staged Preview Dist-tags](2026-12-29-staged-preview-dist-tags.md)）。
  - **跨侧 `audit [version]`**：默认对账 npm 版本与三个 dist-tag 格式归属、origin annotated tag 与本地（若有）一致、GitHub Release 非 draft 且 `prerelease: true`、资产集合恰好等于 `expectedReleaseAssetNames(version)` 给出的 6 个当前版本公开资产（5 个负载文件含 Windows x64 Desktop 预览安装包，加 `SHA256SUMS`）、`SHA256SUMS` 自身哈希与各负载资产 GitHub `digest` 全部一致、`install.sh` 资产哈希等于 tag commit 的源脚本哈希。`audit --npm-only` 跳过 GitHub Release 检查（用于核对早于 6 资产契约的历史版本）。
- **R8** 规则变更先改 Note、再改脚本：tag 命名、不可变性与 tag/commit 顺序先改本 Note；npm dist-tag 分配、`promote` 规则与分阶段发布流水线先改 [Staged Preview Dist-tags](2026-12-29-staged-preview-dist-tags.md)。脚本永远是纪律的执行器而非事实源。

### 机制事实（纪律的依据）

两侧系统完全独立，以下为准确陈述，规则均由此推导：

- **npm 不读 git**。`npm publish` 不校验 commit、tag、工作区干净与否 —— 从脏工作区或未推送 commit 发布任何版本号在机制上可行，只能靠 R6/R7 在发布前强制检查 commit 已在远端分支。
- **`npm publish <tarball>` 与目录发布的生命周期不同**：对 tarball 文件直接 publish 不会执行包内 `prepack` / `prepublishOnly`（npm 12.2.3 dry-run 实测）。这消除了二次重打包，也意味着不能依赖 `prepublishOnly` 拦 tarball 直发，必须靠 R3 与脚本/CI 边界。
- **dist-tag 与 git tag 正交**。npm dist-tag 是可变别名，`npm dist-tag add` 移动指针不产生任何 commit；`latest` 只是用户省略 tag 时的默认别名，机制上不表示“稳定版”。OIDC trusted publishing 只在 `npm publish` 时交换发布令牌，不能用来预先 `npm whoami` 或移动 dist-tag（移动 dist-tag 仍需 maintainer 会话或专门的 stage token）。
- **git tag ≠ GitHub Release**。前者是 commit 引用；后者是挂在 tag 上的对象与资产集合。GitHub REST `/releases/tags/{tag}` 查不到 draft（返回 404），草稿与公开 Release 定位统一用 `releases` 列表接口按 `tag_name` 匹配、用数字 ID PATCH。draft Release 转为公开（`draft=false`）是一个 API 更新，若先把 `draft=false` 再逐个上传资产，就会暴露“公开 Release 缺资产”的窗口。
- **三态 registry 判定与异步落库轮询是可恢复重跑的前提**。npm 写入报错可能实际已经落库；只看退出码决定是否重发会误报失败或撞不可变版本。只有明确 E404/404 表示版本不存在，重试前必须重查 `dist.integrity`。反之 `npm publish` 退出码为 0 也不代表版本立即可见：npm 12.2.3 实测会返回“版本正在处理、可能数分钟后可用”的提示，上传后 audit 最长轮询 10 分钟等版本、`dist.integrity` 和上传指针在 registry 可见后再继续后续公开步骤。
- **版本排序必须用 SemVer 而不是 git 版本排序**。`git tag --sort=version:refname` 会把 `X.Y.Z-rc.1` 排在 `X.Y.Z` 前面，且字符串段排序可能违背 `rc.10 > rc.2`；Cooper 规则代码只对受支持的 `alpha`/`rc` 语法按数值段比较。

## Alternatives considered

非指针类的保留替代方案（指针替代方案与两指针直接 `latest` 规则由 [Staged Preview Dist-tags](2026-12-29-staged-preview-dist-tags.md) 的 Alternatives 承接并部分取代）：

- **用 `npm version` 一条命令完成 bump+commit+tag**：官方工具，但把 commit 与 tag 绑在同一步且不能执行 alpha base 与 registry 占用预检。脚本 `prepare` 只改 manifest 与 lockfile，commit 与 tag 留在 PR 流程之后。
- **只给 rc 与正式版打 git tag，alpha 不打**：alpha 同样发布到 npm 并对外分发，缺 tag 就没有源码锚点，因此 alpha 也打 tag。
- **以 npm 为事实源（从 registry 回拉版本写入仓库）**：构建需要版本在仓库内，离线/内部构建时 registry 不可达；版本事实源保持在 `apps/cli/package.json`。
- **独立 `audit` 在远端缺 tag 时只警告不报错，或本地缺 tag 也一律报错**：只警告会让“已发布但 tag 漏推”返回退出码 0；本地缺 tag 报错则会在换机器或新克隆上误报。选择远端 annotated tag 必须存在且与本地（若有）一致。
- **`--push` 同时自动推本地分支或本地 `main`**：本地分支历史未必等于远端历史；脚本只推已验证在远端 `main`/`release/*` 祖先链内的 commit 所对应的 tag。
- **只靠 npm provenance 不打 git tag**：provenance 证明 CI 构建来源，但原生 Windows/Linux 安装资产不来自 npm，且 git tag 是 GitHub Release、安装脚本 URL 和源码归档的共同锚点，二者互补。
- **允许失败后删除已推送 tag 再重打同名 tag 触发 CI**：能复用版本号假象，但破坏 R5 不可变承诺；改用 `workflow_dispatch` 指定原 tag 重跑与基于 integrity 的幂等步骤。

## Consequences

- **R3/R7 由本地脚本强制并延伸到 CI**：`scripts/publish-release.mjs`（纯规则在 `scripts/release-lib.mjs`）提供 `prepare`、`check`、`publish`、`promote`、`audit`。`check` 不发不推；本地 `publish` 一次 pack 后发布同一 `.tgz`；发布或 audit/推送失败以退出码 2 明确提示切勿重发不同字节，并以三态 integrity 保证重跑安全。
- **tag 预留与发布完成之间的窗口**：CI 主路径先推远端 tag 再上传 npm，tag 存在不蕴含 npm 已有该版本（DSH 的 Note 也记录了同类窗口）；靠 `audit` 对账，alpha.3 这种最终不回填 npm 的已知例外由文档明确记录。反过来本地兜底路径要求源码 commit 已在远端分支、npm 发布成功后才推 tag，消除了“npm 有版本但 commit 不在任何远端分支”的窗口。
- **并行 rc 维护分支的同步责任**：tag 允许落在 `origin/release/*` 分支 commit 上，发布脚本不会自动把 release 分支合回 `main`；维护者须在发布该 rc 后把修复同步回 `main`，避免后续 `prepare` 在 main 丢失修复。
- **npm 登录凭证（2025-12 官方变更）**：自 2025-12-09 起，`npm login` 签发 **2 小时会话 token** 且发布强制 2FA（来源：[GitHub Changelog 2025-12-09](https://github.blog/changelog/2025-12-09-npm-classic-tokens-revoked-session-based-auth-and-cli-token-management-now-available/)）。本地脚本上传与本地 `promote --apply` 仍受此约束（可终端交互 OTP 或传 `--otp`）；CI npm 上传走 OIDC trusted publishing + `--provenance`，不受 2 小时会话限制。npm 官方宣布 2027-01 起弃用 granular token 直接发布权限并推荐 OIDC（[npm access tokens 文档](https://docs.npmjs.com/about-access-tokens)），这也是 CI 上传优先用 OIDC 的原因；`promote` 的 dist-tag 修改因不走 `npm publish` 仍需 stage token（`npm-stage` + `NPM_STAGE_TOKEN`，带 CI/工作流空 token 预检防呆）或本地会话，具体两种执行方式与前置条件见 [Windows Desktop Preview Installer in Public Releases](2027-01-01-desktop-preview-release-assets.md)。
- **多包边界**：本纪律按单一公开 npm 包（`apps/cli`）设计；将来若发布第二个公开包需重审 tag 前缀与锁步版本规则。

## Testing

`apps/cli/test/release-lib.test.mjs` 覆盖 R1–R7 中的纯规则：版本→上传 dist-tag 与 git tag 推导、无后缀版本拒绝、SemVer/base 数值比较、远端分支祖先归属判断、annotated 远端 tag 与可选本地 tag 对账、tarball 四文件断言、三态 integrity 判定、三个 dist-tag 形状与指针隔离快照、`promote` plan/apply 校验、`SHA256SUMS` 与 Release 资产 `digest` 交叉核对。
