# Agent Note: Bilingual product UI (`zh` and `en`) with fixed English model-facing text

Status: proposed

## Problem

Cooper 的产品界面文案目前全部硬编码英文：TUI（`apps/cli/src/*.tsx`、审批面板 `approval.tsx`）、
Desktop（`apps/desktop/src/index.html` 静态属性、`renderer.ts` 的 `textContent`、`runtime.ts`
的审批与命令展示、`model-setup.ts`、`main.ts` 原生确认框标题），以及斜杠命令注册表描述
（`packages/host/src/commands.ts` 与 `apps/cli/src/commands.ts`）。同时，模型可见文本
（系统提示、工具 `description`、`<cooper-runtime>`、权限拒绝工具结果、reviewer 指令与摘要
指令）也都是英文，但它们的性质与界面文案完全不同。

维护团队人手有限，明确只能支持中文和英文两种语言，没有精力一门一门做更多语言。内部
`docs/` 和 Agent Notes 已确定为中文单语、不做双语配对（见
[Remove Notes i18n Pairing](../../implemented/simplification/2026-12-31-remove-notes-i18n-pairing.md)），
本 Note 只解决**产品 UI 文案的语言切换及其与模型可见文案、持久化数据的边界**。

最容易踩坑的事实是：`Tool.summarize()` 的输出目前在代码里“一身三职”——既显示在审批和工具
行（`agent.ts`），又作为 `SessionToolUi.summary` 落盘到会话 JSONL（`session.ts`），还作为
`summary` 字段进入 reviewer 证据（[reviewer.ts](../../../../packages/core/src/reviewer.ts)）。
而 `shell` 的 `summarize()` 还拼了模型自己写的 `input.description` 入参。若直接让 `summarize()`
按当前 UI 语言返回中文，会导致 JSONL 同一会话混入不同语言、跨语言 resume 后界面混杂、
reviewer 证据语言漂移，并打破断言英文的测试。

## Proposal

### 封闭语言集合与配置

- 语言类型封闭为 `'zh' | 'en'`，不做通用 BCP-47 语言包或插件注册机制。配置项为
  `language?: "auto" | "zh" | "en"`（默认 `"auto"`），存放在用户级 `~/.cooper/config.json`，
  **不写入会话、resume 不恢复**（语言是用户当下偏好，与会话权威无关）。
- `auto` 解析：Desktop 用 Electron `app.getLocale()`；TUI 参考 `LC_ALL`/`LC_MESSAGES`/`LANG`
  与 `Intl.DateTimeFormat().resolvedOptions().locale`，把 `C`、`POSIX`、`C.UTF-8` 归为兜底。
  匹配 `zh`（不区分大小写，含 `zh-CN`、`zh-TW` 等中文 tag）返回 `'zh'`，其余一律回退 `'en'`
  ——只支持中英时，其他语言用户看到完整英文界面优于混杂界面。
- 提供 `/language` 斜杠命令与 Desktop 设置下拉切换语言（保存到 `config.json` 并即时作用于
  界面；busy 时按命令框架现有规则提示或排队到空闲，界面切换本身不改权限模式）。数字格式化
  不再写死 `toLocaleString("en-US")`（`apps/cli/src/onboarding.tsx`、
  `packages/host/src/model-transition.ts`），统一使用当前 locale 或固定纯数字格式。

### 共享词典与类型约束

- 词典放在 `packages/host/src/i18n/`（纯 TS，零 Node/Electron API），在
  [packages/host/package.json](../../../../packages/host/package.json) 增加 `"./i18n"` 子路径
  导出，与现有 `@cooper/host/commands` 被 CLI 与 Desktop 共用的模式一致。
- `en.ts` 导出基准字典并派生 `I18nKey = keyof typeof en`；`zh.ts` 声明为
  `Record<I18nKey, string>`——漏 key 或多 key 直接让 `npm run typecheck` 失败，不需要跨文件
  字典 parity 脚本。运行时 `t(locale, key, params?)` 支持 `{name}` 命名插值，找不到 key 时
  回退英文再回退 key 名本身（防御性兜底，编译期已保证齐全）。
- 英文单复数不引入 ICU/i18next：用 `count === 1` 选 `.one` / `.other` 两个 key，或写免复数
  句式；中文复用 `.other`。两种语言均为从左到右（LTR），不做 RTL 与复杂文字方向处理。
- 轻量测试只断言：每个 key 中英模板的 `{...}` 占位符名集合一致；词典值不含零宽空格
  U+200B 或 BOM U+FEFF。**不做** DeepSeek Harness 那种扫描数百文件的 AST 硬编码文案门禁。
- **禁止在模块顶层静态数组或对象字面量初始化时预先调用 `t()`**：DSH 在自身
  `packages/client/locale/README.md` 的 Known Limitations 中记录过这个坑（注册时翻译的
  命令描述在切换语言后不更新，直到重新注册）。`packages/host/src/commands.ts` 的
  `description` 等用户可见文案改为存 `descriptionKey` 或接收 `t` 的解析函数，在渲染帮助、
  命令面板和补全提示时现取当前语言。同理，UI 组件每次渲染时查 `t()`，不把翻译结果缓存进
  长期静态变量。

### 模型可见文本固定英文

以下文本永远保持英文、不读取 `language` 配置，也不因切换 UI 语言而变化：

- 系统提示 [system-prompt.ts](../../../../packages/host/src/system-prompt.ts) 与
  `<cooper-runtime>` [runtime-notice.ts](../../../../packages/core/src/runtime-notice.ts)
  ——保前缀缓存（硬规则 18）和会话历史一致性。主模型回复语言已由系统提示中现有的
  `Be concise and reply in the same language as the user.` 保证，不需要 i18n 介入。
- 工具的 `description` 和 input schema 描述（发给模型的 `ToolSpec`，`tool.ts`）。
- `agent.ts` 中作为 `role: "tool"` 结果回给模型的拒绝文案（`Permission denied...` 等），
  以及进入会话历史的压缩摘要包装前缀（`budget.ts` 的 `[Earlier conversation summary ...]`）。
- [reviewer.ts](../../../../packages/core/src/reviewer.ts) 的审核 `rules` 与其输出的英文
  `reason`——因为 `agent.ts` 会把 `review.reason` 拼进模型可见的拒绝工具结果。审批界面
  如需展示 reviewer 理由可原样展示该文本。
- [summarize.ts](../../../../packages/core/src/context/summarize.ts) 的 `SUMMARY_SYSTEM`
  （保留 `Write in English`）：摘要回填给主模型继续推理，不是 UI 控件文案。
- headless（`-p`）的 stdout `text`/`json`/`stream-json` 契约与机器可读错误字段保持英文，
  供脚本和自动化环境稳定解析；headless 的模型可见内容同样不受 `language` 影响。

### 工具摘要与审批预览的展示层本地化

- `tool.summarize()` 保持现状输出稳定文本（供 `SessionToolUi.summary` 持久化和 reviewer
  证据使用，硬规则 9 的默认行为不变）。`SessionToolUi.summary` 在 JSONL 里的存量格式不改。
- 界面展示工具行时，host 提供纯展示函数（如 `formatToolSummaryForUi(toolName, input, t)`）：
  对内置工具（`fs` 各工具、`shell`、`job` 各工具、`skill`、`image`、网页工具，共十余个）按
  工具名和解析后的输入用 `t()` 模板组装，路径、命令、模型写的 `description` 等值原样插入；
  MCP 工具和未知工具直接回退显示 `summarize()` 的原文（外部服务器文案不翻译）。会话恢复
  时能拿到对应 `toolCall` 输入的内置工具行按当前 UI 语言重渲染，拿不到参数时回退已存的
  `ui.summary`。
- `ToolPreview` 的数据结构不变。审批面板标题和提示本来就在宿主侧组装（`apps/cli/src/approval.tsx`
  与 `apps/desktop/src/runtime.ts`），把这些硬编码字符串换成 `t()` 即可。reviewer 证据中
  `command` 类 preview 本就不传 `title`（`reviewer.ts` 的 `describePreview` 对 command 返回
  `undefined`），改审批面板界面标签不会改变 reviewer 对命令的证据；`text` 类 preview 的
  `title` 若进入证据，则保留 core 原值、只在 UI 上叠加本地化标签，不改传给 reviewer 的对象。

### 已提交内容与内容语言的边界

- TUI `<Static>` 中已经提交的滚动行**永不因切换语言而重绘或重译**（硬规则 7：append-only
  渲染）。切语言只影响 live region、面板、状态栏和之后新产生的行。
- 会话历史里的 assistant 回复、用户消息原样显示；对话标题与手动改名后的标题是**内容数据**，
  按生成/保存时的语言原样显示，切换 UI 语言不重译旧标题（标题生成语言见已落地的
  [Experimental Session Title](../../implemented/feature/2026-12-31-experimental-session-title.md)）。
- 对外产品 `README.md` 的英文版推迟到中文产品 README 重写定稿之后再做，本次 i18n 实现
  不翻译当前旧 README，也不把 README 双语同步纳入 CI 门禁。

### 实施顺序（避免重复翻译）

先落地 `language` 配置、`@cooper/host/i18n` 骨架和 `t()` 并接入不随档位变动的界面文案；
涉及档位名称、切档命令、辅助模型设置展示的文案，安排在
[Two-Tier Model Selection](../../implemented/architecture/2026-12-31-two-tier-model-selection.md) 的
`/fast` `/pro` 命令与两档选择器定型之后（或同一变更中）再批量抽取，避免先翻译
旧档位命令相关文案后立刻废弃返工（`/fast`、`/pro` 与确认面板现已落地并接入本地化）。

## Current progress

批次 1 已落地（本 Note 仍为 `proposed`，因为全量界面文案尚未收齐）：

- `packages/host/src/i18n/`（`en`/`zh`/`t()`/`resolveLocale`/`systemLocaleFrom`）与 `@cooper/host/i18n` 子路径导出、`Config.language`/`settings.language`（默认 `"auto"`）已生效。
- `CommandSpec` 支持 `descriptionKey`/`descriptionParams` 与 `commandDescription`；`/language`（别名 `/lang`）在 TUI 和 Desktop 均已接入并持久化到 `config.json`，TUI 输入框也可经 `/config language` 修改。
- 已本地化的界面面（批次 1–3 + 批次 4 首段）：TUI `ApprovalPanel` 框架标签/按钮/快捷键提示、斜杠帮助与补全描述、输入框 placeholder 与忙碌行、未知/忙碌命令与模式切换提示、`ModelConfirmationPanel`（含上下文丢弃警示与 `transitionMessage`）、旧 `/sera`/`/cher`/`/thr` 废弃提示、`/rename` 与自动标题提示（`title.*` key，其中 `title.noSession` 已同时覆盖新会话未落盘与 `--no-session` 两种情况，不再只对桌面用户暴露 `--no-session` 误导）、`/status`（含 `auxiliary.*` 行，已去掉误导性的 `context.summaryModel` 重复行并用 `string-width` 对齐 CJK 值）、`/metrics`、`/sessions`、`/mcp`、`/tools`、`/skills`、`/config` 编辑器标签/提示/按键说明（并修正 `mode` 提示漏掉 `acceptEdits` 的旧文案错误）、`/config`/`/reload` 结果提示与主要压缩/恢复/审批结果通知；Desktop 侧栏、空态与起步提示按钮、输入框 placeholder（en/zh 语义已对齐）、模式/语言/档位下拉（语言下拉在运行中禁用）、审批面板标签与徽章及 3 个核心文本预览标题（`stopJob`/`webFetch`/`webSearch`，按结构化 `previewKind`/已知标题映射）、命令/授权/状态/语言对话框（`/status` 的 `state.mode` 改用 `modeOption.*`，`/language` 对话框去掉重复嵌套标签）、模型设置弹窗、原生压缩确认框、侧栏日期分组标签、`/rename` 提示、`#run-detail` 运行状态详情与重连提示（语言切换即时重渲染）、新渲染的 trace 分组标题/工具状态徽章/推理 `Think` 标签/上下文压缩提示（含未知 action 不再误标为 pruned）、代码块 Copy/Copied 按钮、`contextNoteFor` 视图摘要标签、3 个常用配置错误与 `requireIdle`/`unknownCommand` 等 `runtime.ts` 用户可见错误。所有 `/status` 外层行已给 `describeApprover`/`modeDescription` 传 `locale`，不再固定回英文。
- 词典约定：英文模板尽量保持既有字符串以稳定现有测试和肌肉记忆（仅修明确错误如 `costPartialLine` 语病），中文模板写自然中文句式；所有格式化器 locale 参数默认 `"en"`，模块顶层不预先调用 `t()`。Desktop 消息流已有 DOM 在切语言时不整体重建（与 TUI `<Static>` 的 append-only 边界同理），只保证新渲染条目和 `#run-detail`/下拉/静态绑定即时跟随。
- 仍未本地化（批次 4 剩余部分）：工具行 `summarize()` 摘要正文的展示层映射（`formatToolSummaryForUi`）与 core `preview.note`/`preview.reason` 正文（`ui.summary` 落盘与 reviewer 证据不变）、TUI 首次启动引导向导 `onboarding.tsx`（多 JSX 节点句子需先重组为整句模板）、`settingsWarnings` 配置迁移警告正文与权限规则警告正文、core `formatSessionRecoveryNotice` 恢复横幅（需改为结构化计数或宿主侧格式化）、`connection.ts` 模型设置连接校验错误（须先消除 `model-setup.ts` 对英文错误消息的正则匹配耦合）、core 部分 `preview.title`（除已映射 3 个外）与 `preview.ts` 行尾标记/无换行提示，以及 native titlebar 菜单子项（Electron role 文案跟随系统 locale）。
- 协作交叉链接：[配置体验与统一设置目录](../../proposed/feature/2026-12-31-config-experience-and-settings-catalog.md)（`proposed`）同样计划重构 `onboarding.tsx` 并把 `settingsWarnings` 与 `model-setup.ts` 英文正则耦合纳入其设置中心设计。分工约定：本 Note 继续拥有 `language` 配置、`t()`/`I18nKey` 词典与「模型可见文本固定英文」规则；若配置体验提案先落地界面结构，其新文案直接以 `I18nKey` 写入共享词典（不留硬编码英文中间态），并同步从本节剩余清单划掉已完成项。

## Alternatives considered

**做通用多语言框架并像 DSH 一样内置 8 种语言。** DSH 在 `scripts/shipped-locales.ts`（commit
`c66d095`）定义了 `['en', 'zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt']` 并要求各包 locale JSON
parity。团队只有中英人力，引入多语言注册和更多语言字典会直接违背约束；中英双语下重型
i18n 框架也不是必需品。

**让 `summarize()`、系统提示、reviewer `reason` 跟随 UI locale 输出对应语言。** 看似省事，
但 `summarize()` 落盘且给 reviewer 用，系统提示和 reviewer `reason` 直接进模型请求——
会导致前缀缓存失效（规则 18）、跨语言会话记录混杂和 reviewer 行为随界面语言漂移，因此否决。

**审批拒绝文案和 reviewer `reason` 做成双语（如中文 UI 时输出中文 reason）。** 拒绝消息
会作为 `role: "tool"` 进入模型历史并被主模型阅读；混用语言干扰模型上下文一致性，也让现有
英文断言和恢复文本分叉。保持模型可见英文、界面标签本地化的分工更干净。

**首版就引入 AST 硬编码扫描（仿 DSH `verify-client-ui-i18n.ts`）。** DSH 的检查器适配其
450+ UI 源文件和特定属性命名约定；小团队首版上全量 AST 扫描会花费大量时间处理误报和豁免。
首版靠 TS 词典类型对等、占位符测试和 code review，后续真有大量回潮再补窄规则（如只查 JSX
文本节点）。

**为 i18n 同时翻译 `docs/` 与 Agent Notes。** 已由用户明确否决并在
[Remove Notes i18n Pairing](../../implemented/simplification/2026-12-31-remove-notes-i18n-pairing.md)
落地，不在本 Note 重复。

## Acceptance criteria

- `config.json` 支持 `language: "auto" | "zh" | "en"`（默认 `"auto"`）；`zh-CN`/`zh` 等中文
  locale 在 `auto` 下解析为 `zh`，`C`/`POSIX`/非中文 locale 解析为 `en`。`language` 不写入
  会话 JSONL，resume 旧会话不改变当前 `language` 设置。
- `/language` 与 Desktop 语言下拉可切换界面语言并持久化到 `config.json`；切换后 TUI 的
  live 面板、状态栏和审批界面以及 Desktop 界面元素使用对应语言渲染，TUI `<Static>` 中已提交
  的历史行保持原字节不变（有相关组件/纯函数测试）。`@cooper/host/commands` 的帮助与补全
  描述在切语言后反映新语言。
- 编译期测试：`zh.ts` 对 `Record<I18nKey, string>` 的满足性由类型检查强制；运行测试确认
  所有 key 的 `{placeholder}` 集合一致、无 U+200B/U+FEFF，插值正确。
- 在 `language: "zh"` 下运行 agent 循环的集成测试确认：发往 provider 的系统提示、工具
  `description`、`<cooper-runtime>` 文本、`role: "tool"` 的权限拒绝内容、reviewer 请求与
  摘要请求指令与英文模式下逐字节一致；`summarize()` 返回值与写入 JSONL 的 `ui.summary`
  不受 locale 影响；内置工具行在 UI 上以中文摘要渲染而 reviewer 收到的证据不变。
- headless `-p` 在 `language: "zh"` 下仍输出符合现有契约的英文 stdout/结构化字段。`npm run
  typecheck` 与 `npm test` 通过；USAGE 增加 `language` 配置说明。

## Risks

- 大量硬编码字符串分散在 `index.html` 静态属性与 `renderer.ts` 命令式 DOM 更新中，首次
  抽取工作量大且容易漏掉 `aria-label`/`title` 等辅助属性——通过分批抽取、验收时按界面
  清单核对中英文截图来控制质量，不靠一次性大爆炸 PR。
- 开发者图省事用 `"前缀 " + t(...) + " 后缀"` 碎片拼接句子，英文/中文语序差异下会产生
  生硬文案——词典约定整句模板加命名占位符，review 时把关。
- 用户切换语言后，少数在初始化时一次性渲染的 DOM 或静态注册数据未刷新——通过词典 `t()`
  现取纪律与切换后整页状态重渲染（Desktop `displayState` / TUI 状态触发重渲染）覆盖，
  并为斜杠命令帮助补测试。
- 未来有人提议顺手加入第三种语言——类型 `Language = "zh" | "en"` 与 AGENTS.md/本 Note 的
  封闭约束明确拒绝，新增语言必须是显式重新评估人力与契约的独立决策。
