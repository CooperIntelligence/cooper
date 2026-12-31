# Agent Note: Remove Agent Notes and docs translation pairing

Status: implemented

## Problem

Cooper 从 DeepSeek Harness 的 Notes 契约中保留了可选的翻译对应文件（`<name>.<lang>.md`）
与 `.i18n.yaml` 配对记录机制，写在 `.agents/notes/README.md` 的 Language 一节，并由
`scripts/check-notes.mjs` 做可选校验。维护团队人手有限，只能保证中文和英文两种语言，
没有能力也不打算按多语言逐门翻译；连可选的配对路径保留下来都会诱导贡献者或 agent 误以为
需要为改动补齐双语文件。

同时，这套简化版配对检查本身存在缺陷：

- 文件名正则 `COUNTERPART_NAME` 接受任意两位语言码，未限定中英文。
- 检查要求源文件与翻译件的 `##`~`######` 标题文本逐字相等，导致含中文子标题
  （如 `### 选择与配置`）的中文 Note 若配英文对应文件，英文文件也必须保留中文标题原文。
- `.i18n.yaml` 绑定整文件 sha256，任一侧改一个字都失效，两个分支修改不同段落也会在
  yaml 记录上冲突；且对应文件分支提前 `continue`，没有走 `checkNote()` 的正文骨架检查。

仓库中实际没有任何 `.zh.md` / `.i18n.yaml` 配对文件，删除无存量迁移成本。`docs/` 下
现有文档与 Agent Notes 正文事实上已经使用中文，规则应当与这一现状对齐。

## Decision

- `docs/` 下的文档与 `.agents/notes/` 下的 Note 正文统一用中文编写，不维护翻译对应文件，
  也不再支持 `.i18n.yaml` 配对记录。
- `.agents/notes/README.md` 的 Language 一节改为规定“正文中文、结构 token 英文原文
  （`# Agent Note: `、`Status:`、`Archived:` 与规范章节标题）”。根 `AGENTS.md` 与
  `.agents/notes/` 下的契约元文件（`README.md`、`AGENTS.md`）继续保持英文。
- `scripts/check-notes.mjs` 删除 `COUNTERPART_NAME` 与整个配对分支；分类目录只接受匹配
  `yyyy-mm-dd-topic-title.md` 的文件，因此残留的 `.i18n.yaml` 或 `<slug>.<lang>.md`
  会作为非法文件名直接报错。归档封印检查（`manifest.json` 哈希与 `--baseline` 对比）不变，
  `archived/` 下冻结文件不做任何改动。
- `.agents/notes/README.md` 中移动、合并、删除和归档流程里引用配对文件/翻译件的句子同步删除；
  [Adopt Agent Notes](../process/2026-11-09-adopt-agent-notes.md) 与
  [Test Integrity](../testing/2026-12-14-test-integrity.md) 中的覆盖范围事实同步更新，
  `docs/README.md` 维护约定注明中文单语。
- 历史 Note 中描述“当时没有 `.i18n.yaml` 配对记录”的删除核对记录（如
  `2026-12-29-remove-git-tool.md`）属于当时事实陈述，保留不改。

## Alternatives considered

**保留可选配对机制，只把允许的语言码收紧到 `zh`/`en`。** 用户已明确决定不再支持双语配对
方案；保留死代码仍需维护正则与分支，还会让贡献者误以为写配对文件是被鼓励的。

**照搬 DeepSeek Harness 的按 section 哈希配对与 `verify-translation-pairing` 门禁。**
该机制面向多协作者、英中双权威维护场景，要求每个 PR 同步改两份正文并 `--write` 重录哈希，
在本人力规模下会让每次决策修改成本翻倍，且门禁绿也不代表翻译质量可靠（其官方 README 亦明确
声明这一点）。详见本次移除对应的外部机制原文（仓库 `deepseek-ai/deepseek-harness`
commit `c66d0951286d8351e85186dc50d660ae2703ba4c` 的 `docs/i18n/README.md`）。

## Consequences

- Notes 与 `docs/` 的修改只需维护一份中文正文，PR diff 与审查面减半；`AGENTS.md` 与 Notes
  结构 token 仍是英文，agent 解析骨架不受影响。
- 想读英文资料的读者无法从仓库内 Notes 直接获得官方英文对应版；如有对外说明需求，走产品
  README 等单独门面，不回填到内部 Notes 配对体系。
- `npm run check:notes` 和 `npm test` 覆盖本次脚本变更。
