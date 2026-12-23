# Agent Note: Preview Release Channels

Status: implemented

## Problem

alpha/rc 预览期已经出现文档与渠道脱节。`0.2.0-alpha.3` 有 git tag 和 GitHub Release，但 npm 版本表里没有它，`alpha` 指针还停在 `0.2.0-alpha.2`；README 的 npm 裸安装走 `latest`，拿到的仍是更旧的 `0.1.0-rc.1`。Linux 文档又给了 `releases/latest/download/install.sh` 一行安装命令，但所有现有 Release 都是 GitHub 的 Pre-release，`releases/latest` 返回 404；alpha.3 的资产里也没有安装脚本、launcher、`SHA256SUMS`。文档还承诺了未经测试的 arm64 和当时尚不存在的 Desktop 公开发布资产。

## Decision

预览期只发布 **x64** CLI 资产，arm64 不进公开 Release，直到有真实测试。Linux x64 在 alpha/rc 阶段只提供从 GitHub Release 下载运行时 tarball、解压运行 `bin/cooper`；README 和 USAGE 不再给出一行安装命令，`install-native-cli.sh` 与 launcher 仅由 CI 构建和测试，等稳定版再启用发布与升级入口。Desktop 是独立发布路线，不进 npm，也不列入本次 CLI 发布。

npm 的 `0.2.0-alpha.3` 缺版不回填：alpha.3 已经以 git tag 和 GitHub Release 公开，版本号不可复用；补发旧代码只会新增一个过时构建和一次发布风险。下一版直接发 `0.2.0-alpha.4`，发布时显式 `--tag alpha`，把 npm 的 `alpha` 指针从 alpha.2 移到 alpha.4，不动 `latest`。README 的 npm 安装命令在预览期显式使用 `@alpha`，因为 `latest` 指向 rc。发布后必须检查 `npm view @cooper-intelligence/cooper-code versions dist-tags --json` 与 git tag 是否一致；不能再把「打了 tag、建了 Release」当成「npm 已发布」。

## Alternatives considered

**从 `v0.2.0-alpha.3` 回填发布到 npm。** 能让 npm 的 alpha 版本连续，但会把两周前的旧构建重新公开，还要为它重复构建、验证和发布；用户真正需要的是 alpha.4，跳过 alpha.3 不违反 semver 或版本不复用规则。

**修好 Linux 一行安装脚本，让它解析最新 Pre-release。** 可以保留一键体验，但 alpha/rc 的安装状态、升级与回滚还没有经过稳定验证；预览期直接撤下入口比把一个未验证的安装器暴露给用户更安全。稳定版前再重新启用。

**继续在文档里承诺 arm64 和一行安装。** 没有测过的架构和从未随预览 Release 存在的资产会把用户带进死路；文档必须按实际发布的 x64 CLI 资产写。

## Consequences

npm 的版本列表会留下一个 alpha.3 空档；`alpha` 指针从 alpha.2 直接到未来的 alpha.4。预览期 Linux 用户需要手动下载 x64 tarball，没有一行安装、自动升级或回滚入口；Windows x64 CLI 安装包仍是主路径。所有公开安装说明都比实现更保守，稳定版前不得重新加入未经验证的入口。
