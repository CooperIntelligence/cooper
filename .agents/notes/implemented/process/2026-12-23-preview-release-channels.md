# Agent Note: Preview Release Channels

Status: implemented

## Problem

alpha/rc 预览期已经出现文档与渠道脱节。`0.2.0-alpha.3` 有 git tag 和 GitHub Release，但 npm 版本表里没有它，`alpha` 指针还停在 `0.2.0-alpha.2`；README 的 npm 裸安装走 `latest`，拿到的仍是更旧的 `0.1.0-rc.1`。Linux native launcher 在 alpha.4 进入公开预览，但原来的 `releases/latest/download/install.sh` 一行安装依赖 GitHub 的 `releases/latest`，它不解析 Pre-release，所以 alpha/rc 阶段返回 404；alpha.3 又早于 launcher 的实现，没有安装脚本、launcher 和 `SHA256SUMS`。文档还曾承诺未经验证的 arm64，并把安装脚本写成不需要版本号。

## Decision

预览期只发布 **x64** CLI 资产，arm64 不进公开 Release，直到有真实测试。Desktop 是独立发布路线，不进 npm，也不列入本次 CLI 发布。alpha.4 起，**Linux native launcher 是一个公开的预览变更点**：每个预览 Release 同时发布 `cooper-<版本>-linux-x64.tar.gz`、`cooper-launcher-<版本>-linux-x64`、`install.sh` 与 `SHA256SUMS`，安装脚本沿用 `--version` 显式选版（launcher 的 setup 会按版本记录 `Channel::Alpha`）。因为 GitHub 的 `releases/latest` 不解析 Pre-release，README/USAGE 的 alpha/rc 一行安装必须显式传版本，例如 `curl -fsSL https://github.com/CooperIntelligence/cooper/releases/download/v0.2.0-alpha.4/install.sh | sh -s -- --version 0.2.0-alpha.4`；每个后续预览版替换命令中的版本号。脚本不自动发现最新 Pre-release，在线安装缺 `--version` 时在发起任何网络请求或创建安装目录前直接报错退出（不回退查询 GitHub `/releases/latest`，也不再解析 API JSON）。安装脚本解析 `SHA256SUMS` 时同时接受双空格与 `*文件名`（Git Bash 默认二进制格式）两种条目，避免因生成端工具不同而误报“无此文件条目”。

npm 的 `0.2.0-alpha.3` 缺版不回填：alpha.3 已经以 git tag 和 GitHub Release 公开，版本号不可复用；补发旧代码只会新增一个过时构建和一次发布风险。下一版直接发 `0.2.0-alpha.4`，发布时显式 `--tag alpha`，把 npm 的 `alpha` 指针从 alpha.2 移到 alpha.4，不动 `latest`。npm 安装命令按列车分开写：发 alpha 时 README 用 `@alpha`（因为 `latest` 指 rc）；进入 rc 列车（`0.2.0-rc.1`）后，`latest` 已指向最新 rc，README/USAGE 默认安装命令改为裸包名或 `@latest`，`@alpha` 仅保留给 alpha 实验线说明。发布后必须检查 `npm view @cooper-intelligence/cooper-code versions dist-tags --json` 与 git tag 是否一致；不能再把「打了 tag、建了 Release」当成「npm 已发布」。

## Alternatives considered

**从 `v0.2.0-alpha.3` 回填发布到 npm。** 能让 npm 的 alpha 版本连续，但会把两周前的旧构建重新公开，还要为它重复构建、验证和发布；用户真正需要的是 alpha.4，跳过 alpha.3 不违反 semver 或版本不复用规则。

**改 `install.sh` 让它自动解析最新 Pre-release。** 可以继续用不带版本号的 URL，但预览期显式版本更确定、也避免依赖 GitHub API 的通道排序；等发布通道稳定后再考虑自动发现。当前显式版本已经能走通 launcher 的 alpha 分支。

**继续撤下一行安装，并声称 alpha/rc 不能用 native launcher。** 这是错误的归因：launcher 已有 `Channel::Alpha` 并支持 `--version`，实际限制只是 `releases/latest` 不解析 Pre-release。alpha.4 的核心变更点就是 Linux 原生安装，文档应如实展示带版本号的命令。

**继续在文档里承诺 arm64。** 没有测过的架构不应进入公开资产；文档必须按实际发布的 x64 CLI 资产写。

## Consequences

npm 的版本列表会留下一个 alpha.3 空档；`alpha` 指针从 alpha.2 直接到 alpha.4。Linux x64 在 alpha.4 起有原生 launcher、显式版本的安装脚本和 `cooper rollback`；在线 `cooper update` 仍不可用，后续预览版需要按新版本号重新运行安装脚本。所有公开安装说明按当前 reality 只覆盖 x64。
