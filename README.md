# Cooper Code

Cooper Code 是 AI 编码助手，跑在终端和 Windows 桌面里。你用自然语言交代任务，它读代码、改文件、跑测试，把结果带回同一个对话；工作区的每一次改动和命令执行，都先经过你的批准。

## 特性

- **权限先于执行。** `plan` 只读梳理代码，`ask` 逐条审批，`acceptEdits` 自动接受文件改动，`auto` 由独立 reviewer 审核命令、网络与 MCP，拿不准即拒绝。[权限模式](USAGE.md#权限模式)
- **终端与桌面双端。** 同一套配置与会话；TUI 里用 `/help` 查看命令，桌面端可视化审批、切换模式、继续被中断的回合。[交互界面](USAGE.md#交互界面)
- **会话可续，运行可查。** 会话按工作区保存，`--resume` 接着上次做；每次运行的 token 用量、耗时与审批次数自动记入会话账本。[会话](USAGE.md#会话) · [运行指标](docs/run-metrics.md)
- **模型自选。** 支持 OpenAI Chat Completions、OpenAI Responses 和 Anthropic Messages 三种协议；模型 ID、服务地址与 API 密钥由你配置，`fast` / `pro` 双档位与跨厂商辅助模型可灵活分工。[模型档位](USAGE.md#模型档位)
- **按需扩展。** Skills 按需加载你写的工作流，MCP 接入外部工具服务器，内置网页抓取与搜索，Git 等仓库命令统一经 shell 与权限审批执行。[工具](USAGE.md#工具) · [Skills](USAGE.md#skills) · [MCP](USAGE.md#mcp)

## 安装

### Windows x64

公开安装包只提供 CLI：下载并运行 [`CooperSetup-0.2.0-rc.1-windows-x64.exe`](https://github.com/CooperIntelligence/cooper/releases/download/v0.2.0-rc.1/CooperSetup-0.2.0-rc.1-windows-x64.exe)（其他版本见 [GitHub Releases](https://github.com/CooperIntelligence/cooper/releases)），装好后在新终端运行 `cooper`。

CLI 安装包不内嵌 PowerShell：Windows 上默认使用系统 Windows PowerShell，`shell` 配置在所有入口生效，可配置 `pwsh`、`cmd`、`git-bash` 等。首次启动时选择 API 协议，填写模型 ID、服务地址和 API 密钥。安装、修复与卸载见 [使用参考](USAGE.md#windows-x64-setup)。

**Cooper Desktop（Windows x64 预览）**：支持它的新预览 Release 会与 CLI 一起提供公开桌面安装包 `CooperDesktopSetup-<版本>-windows-x64.exe`（在 [GitHub Releases](https://github.com/CooperIntelligence/cooper/releases) 选对应版本，查看 Release 说明与资产列表；在此之前发布的历史 Release 如 `v0.2.0-rc.1` 不含该文件，也可继续用源码 `npm run dev:desktop` 预览）。它是未做代码签名的预览包：SmartScreen 可能提示，请先 `Get-FileHash` 对照该 Release 的 `SHA256SUMS` 再选择「更多信息 → 仍要运行」。公开版 AppId 为 `Cooper.Desktop`、数据目录 `~/.cooper`，与内部测试版 `Cooper Desktop Internal`（`~/.cooper-internal`）可并存；从内部版迁移需自行复制 `.cooper-internal\config.json`（含 `apiKey`）到 `.cooper\config.json`。Desktop 暂无内置自动更新，升级用新版安装包覆盖安装；macOS/Linux 暂不提供 Desktop 原生安装包（macOS 也无 CLI 原生安装包，npm 包官方验证平台为 Windows x64 与 Linux x64）。

### Linux x64 原生安装

alpha.4 起提供 Linux x64 原生启动器，支持多版本安装与 `cooper rollback`。预览期请显式指定版本（GitHub 的 `releases/latest` 不解析 pre-release）：

```bash
curl -fsSL https://github.com/CooperIntelligence/cooper/releases/download/v0.2.0-rc.1/install.sh | sh -s -- --version 0.2.0-rc.1
```

脚本安装到 `~/.local/share/cooper`，在 `~/.local/bin/cooper` 建启动软链；目前只支持 x64，需要 `curl`（或 `wget`）、`tar`、`sha256sum` 与 `flock`。后续预览版请替换命令中的版本号。安装、升级、回滚与卸载见 [使用参考](USAGE.md#linux-x64-原生安装)。

### npm

预览期 `latest` 是默认安装通道，指向已验收提升的 `rc` 候选版（不是正式稳定版承诺）。修复优先发到 `alpha` 线（基线比当前 rc 更新，只推进 `alpha` 指针），`alpha` 验证稳定后进入 `rc`（先落在 `next` 暂存指针），验收后再由维护者把 `latest` 显式提升过去；alpha 发布不动 `latest`。用 `@alpha` 获取最新修复实验线：

```bash
npm install -g @cooper-intelligence/cooper-code
cooper --version
```

需要 Node.js 22.13.0 或更高版本。切换实验线执行 `npm install -g @cooper-intelligence/cooper-code@alpha`；安装指定版本（不受指针提升时机影响）在包名后加 `@<版本号>`；用 `npm view @cooper-intelligence/cooper-code dist-tags` 查看当前各指针指向。

### 从源码运行

```bash
npm install
npm run dev
```

桌面端开发预览：

```bash
npm run dev:desktop
```

Desktop 与 CLI 共用 `~/.cooper/config.json`，缺少模型配置时会在打开工作区前提供引导。[配置文件](USAGE.md#配置文件)

## 快速开始

首次交互启动时，按引导选择 API 协议，填写模型 ID、服务地址和 API 密钥。试着输入：

> 找出处理登录请求的代码，解释调用链，并给出需要补测的场景

在输入框键入 `/help` 查看交互命令。常用启动方式：

```bash
npm run dev -- --mode plan                          # 只读梳理代码
npm run --silent dev -- -p "解释这个项目的入口"      # 单次请求，回答可重定向
npm run dev -- --sessions                           # 列出当前工作区的会话
npm run dev -- --resume <id>                        # 继续已有会话
```

桌面端在窗口中选择工作区即可发送消息，可在 `plan`、`ask`、`acceptEdits`、`auto` 之间切换；审批面板提供本次允许、本会话允许和拒绝。Enter 发送、Shift+Enter 换行，可在 **Send with** 中更改。被停止或中断的回合可点 **Continue** 恢复。

## 权限模式

| 模式 | 行为 |
| --- | --- |
| `plan` | 只读。拒绝写入、命令、网络与 MCP 调用 |
| `ask` | 每个动作先审批：允许一次、本会话允许或拒绝 |
| `acceptEdits` | 自动接受工作区文件改动，命令仍需审批 |
| `auto` | 独立 reviewer 审批命令、网络与 MCP，拿不准即拒绝 |

完整语义、受保护路径与规则配置见 [权限模式](USAGE.md#权限模式)。

## 文档

- [使用参考](USAGE.md) — 命令行参数、交互命令、配置文件、权限模式、扩展接入
- [源码与设计](docs/README.md) — 架构、模块边界与实现约束，面向改动代码的开发者
- [贡献指南](CONTRIBUTING.md) — 开发环境、测试与 Pull Request 流程

## 许可证

[MIT](LICENSE)
