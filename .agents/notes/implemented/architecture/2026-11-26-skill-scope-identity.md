# Agent Note: Skill Scope Identity

Status: implemented

## Problem

技能发现把项目与用户、`.cooper/skills` 与 `.agents/skills` 四个来源压进一个按名字索引的 Map，先扫到的胜出：

- 项目里的同名技能会**静默覆盖**用户自己的技能，用户敲 `/skill deploy` 时拿到的是仓库版本；
- `.cooper/skills` 和 `.agents/skills` 的关系从未被审查，只是碰巧先扫 `.cooper`；
- 工作区就是家目录时，同一批目录被扫两遍，出现“自己遮蔽自己”的 warning；
- `.cooper/skills` 是指向 `.agents/skills` 的 junction 时，同一物理目录被当成两个技能。

技能名是用户点名的能力，不是常驻上下文。静默选一个必然让一方意外。

## Decision

技能的身份是 `(scope, name)`，catalog 以 `scope:name` 为键。

- 名字在两个 scope 中唯一时，显示名仍是裸名字；
- 两个 scope 都有时，两份都保留，显示名为 `project:name` / `user:name`；
- **裸名字解析到多个 scope 时报歧义**，错误信息列出全部限定名，由用户或模型显式选择；跨 scope 没有优先级；
- **同一 scope 内，`.cooper/skills` 遮蔽 `.agents/skills`**：两个目录属于同一个作者，Cooper 专用目录是显式覆盖层；被遮蔽的路径作为 warning 报告；
- `Skill` 记录 `source: "cooper" | "agents"`；目录项、`/skills`、激活消息都显示 scope 与 source；
- anchor 与技能目录都按 realpath 去重：工作区等于家目录只扫一次，junction 指向同一目录只保留一条；
- 激活消息记录解析后的 `ref` / `scope` / `source`，会话恢复不重新解析名字。

`/skill`、`load_skill`、系统提示里的技能目录共用同一套解析与显示规则。`skill.read` 作为只读动作的接线在 [Permission Action Model](../../proposed/architecture/2026-11-26-permission-action-model.md) 中继续。

## Alternatives considered

**照 Claude Code：Enterprise → Personal → Project。** 个人技能压过项目技能，能防止仓库劫持用户熟悉的名字；但项目自带的工作流会被用户一个过时的同名技能顶掉。

**照 DSH：按 rank，项目优先于用户。** 上下文更正确，但陌生仓库可以覆盖用户显式敲下的技能名。

**始终使用限定名。** 没有歧义，但每个技能都要带前缀，日常输入与提示噪音大。

**只在同名时按固定优先级静默选择。** 两个成熟产品给出的优先级相反，说明没有共识；静默选择必然违背一方预期。

**把 `.cooper` 与 `.agents` 的同名也当成歧义。** 两个目录是同一个作者写的，再要求用户选择只是把实现细节暴露给用户。

## Consequences

- catalog 的键从 `name` 变为 `scope:name`，外部消费者（插件、脚本、测试）必须同步；这是有意的破坏性变更。
- `/skills` 现在显示 `deploy (project · cooper)` 形式；用户能看见技能来自哪个 scope、哪个目录。
- 同名技能不再互相覆盖，`/skill deploy` 会报歧义并列出 `project:deploy`、`user:deploy`；用户需要多打一个前缀。
- 仓库无法再劫持用户显式选择的同名技能；用户也无法用个人技能顶掉项目自带的工作流，除非显式限定。
- 工作区等于家目录、junction 指向同一目录这两种情况不再产生重复条目或自遮蔽警告。
- 被遮蔽的 `.agents` 技能仍留在磁盘上，只是不可通过裸名字访问；需要时改名为不同的技能名。
- 这一决定修订了 [Agent Skills](../feature/2026-11-13-agent-skills.md) 的发现优先级；那份 note 的其余决定（专用只读工具、不采信 `allowed-tools`、skill 不携带授权）继续有效。
