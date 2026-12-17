<!-- Pull Request Template since 2026/12/16 -->

## 摘要 Summary

<!-- 本次变更的背景，变更的主要内容。不要复述 diff。 -->

## 关联议案 Related Issue

<!-- 
如果变更源于 issue，关闭issue时使用 Fixes #123 或 Closes #456，仅关联而不关闭时使用 See #789。
如果变更无 issue，请编写决策来源。
-->

## 影响 Impact

<!-- 涉及 Agent 行为、Prompt、工具与权限契约、会话/配置格式、评估、数据迁移等时填写；否则填写“无” -->

## Agent Note

<!-- 判定标准来自 .agents/notes/README.md。以下两题互斥，应当选择其中一题填写，不得均留空。 -->

- Note from <path to the Note>.
- Note **free** because <reason for no Note>. 

## 验证 Check

<!-- 填写“命令 + 结果”，不得只填写命令。未运行或失败的检查应当如实写出。UI变更时，应当附上截图或视频。 -->

## 确认 Confirmation

- [ ] 我确认标题符合“约定式提交规范”，类型与主要变更一致无误
- [ ] 我确认文档同步，或无需变更
- [ ] 我确认针对本次变更，修改了测试，或无需变更测试
- [ ] 我确认本地执行 `npm run check:notes` 通过
