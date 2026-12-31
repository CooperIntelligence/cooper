# 为 Cooper Code 作贡献

感谢你抽出时间参与贡献！每一份深思熟虑的缺陷报告、文档改进和代码变更，都会让 Cooper Code 变得更好。

仓库：[Cooper Code](https://github.com/CooperIntelligence/cooper)

目标分支：**main**，而非 master。

## 开发环境准备

1. Fork 仓库并克隆你的 fork。
2. 安装项目文档中列出的前置条件与依赖。
3. 为本次变更创建分支。

## 测试你的变更

在提交 Pull Request 前，运行与你的变更及 Agent Note 相关的检查。修复缺陷时请附带回归测试，并说明你如何验证这些改动。

## 提交 Issue

首先调查现有 Issue。提交缺陷报告时，请附带复现步骤、预期行为与实际行为，以及你的环境信息。

如发现安全问题，请向我们发送邮件，不要公开提交 Issue，以避免有人利用这些漏洞。

## Pull Request

开始工作前，请先讨论实质性变更。

确保 Pull Request 聚焦于单一变更。说明问题、你的方案以及你的测试。关联相关 Issue，并建设性地回应评审意见。

`main` 分支受仓库规则集（ruleset）保护：禁止直接向 `main` 提交或推送代码，也不要自行合并 PR。请从最新的 `main` 切出临时分支（如 `feat/...`、`fix/...`），推送到远端后向 `main` 提请 Pull Request，按 `.github/pull_request_template.md` 完整填写（约定式提交标题、互斥的 Agent Note 项、如实写明验证命令与结果、`npm run check:notes` 通过确认），待 CI 与评审通过后合并。

## 不止于代码

贡献不限于代码。你可以改进文档、复现 Issue、提出更清晰的措辞，或向朋友、同事和老板介绍 Cooper Code。
