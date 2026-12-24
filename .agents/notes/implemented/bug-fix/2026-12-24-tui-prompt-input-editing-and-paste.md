# Agent Note: TUI Prompt Input Editing and Root-Level Paste Routing

Status: implemented

## Problem

TUI 主输入框与 `/config` 字段编辑框直接使用 `ink-text-input` 配合普通 `useInput`（无 `usePaste`），在实机/模拟 stdin 测试下暴露出以下可复现缺陷：

- **右移到末尾后光标消失、再按退格无反应**：`ink-text-input` 的右移先执行 `nextCursorOffset++`，再用旧闭包变量 `cursorOffset` 做 clamp（`if (cursorOffset > originalValue.length)`）。在 `cursorOffset === value.length` 时多按一次右键会存入 `length + 1`，此时渲染循环没有任何索引满足光标条件、末尾补光标的 `cursorOffset === value.length` 也不成立，光标块完全消失；从 `length + 1` 退格 `slice(0, cursor-1) + slice(cursor)` 不删除任何字符。
- **同一批按键只移动/删除一步**：`ink-text-input` 的 `useInput` 闭包捕获当次 render 的 `originalValue` 与 `cursorOffset`。终端自动重复或合并读取使连续 `\x7f` / 方向键落在同一 stdin chunk 时，Ink 拆成多个同步事件，但所有回调从同一旧快照计算再互相覆盖——实测 11 字符输入发送 5 个连续退格只删 1 个字符，连按 3 次左移只移动 1 格，用户以为已到末尾时实际停在倒数第二个位置，输入会把末字符往后推。
- **Emoji 被拆成孤立代理项**：`cursorOffset` 按 UTF-16 code unit 增减，渲染循环 `for (const char of value)` 却按 code point 计数；光标左移落在代理对中间再插入字符会产生 `😀X` → 两个半字符 `X`（`\uD83DX\uDE00`），退格一次留下半对残码 `�`。这类字符串发给模型 API 会带非法 Unicode 转义。
- **控制键 / Alt 组合键把字母名插进输入框**：`ink-text-input` 只排除 `ctrl+c` 与 `tab`，其余 `key.ctrl` 落入普通文本分支拼接 `input`；而 Ink 对 `ctrl` 把 `input` 设为 `keypress.name`（`'u'`、`'w'`、`'a'`、`'e'` 等），导致 `Ctrl+U`/`W`/`A`/`E` 直接往草稿里插字母，readline 编辑功能完全不可用，且不支持多行换行。
- **粘贴没有 bracketed paste 保护**：当前 Ink 只在 `usePaste` 挂载期间向终端开启 bracketed paste（`?2004h`）；未使用 `usePaste` 时粘贴走普通 `useInput`，多行里的 `\r` 不被 `input-parser` 拆分而原样混入字符串（渲染回车覆盖），一旦 chunk 边界单独切出 `\r` 又被解析成 `key.return` 提前提交半截 prompt，粘贴里的 Tab 也会丢或被补全劫持。
- **审批面板对单字符粘贴无防护（PR #26 遗留）**：在 PR #26 评审中（[discussion_r4874647770](https://github.com/CooperIntelligence/cooper/pull/26#discussion_r4874647770)），评审者建议用 `usePaste` 覆盖真实粘贴路径，作者未采用（回复 [discussion_r4882676806](https://github.com/CooperIntelligence/cooper/pull/26#discussion_r4882676806)：“会全局开启 bracketed paste，属于行为扩张”），文档当时注明“没有对粘贴做专门过滤”。因此通过 bracketed 粘贴送入的单个 `"1"` 仍会触发审批快捷键。

## Decision

主输入框与 `/config` 字段编辑统一改用本地受控组件 [`apps/cli/src/prompt-input.tsx`](../../../../apps/cli/src/prompt-input.tsx) 与纯状态转移函数 [`apps/cli/src/prompt-editor.ts`](../../../../apps/cli/src/prompt-editor.ts)，由 [`app.tsx`](../../../../apps/cli/src/app.tsx) 根级常驻 `usePaste` 统一路由粘贴（`onboarding.tsx` 首次引导使用独立 `render` 实例，不在本次改动内）。

### 编辑状态机

- 状态为 `{ text, cursor }`（`cursor` 是 UTF-16 code-unit 插入点，但始终落在字素边界上）。组件内用同步更新的 `stateRef` 读取最新状态并在事件处理时立即写回，不依赖上一次 render 的闭包快照；`cursor` 每次计算后都严格夹在 `[0, text.length]` 内，不存在 `length + 1` 状态。
- 按 `Intl.Segmenter`（`granularity: "grapheme"`）按字素簇移动和删除：Emoji（含 ZWJ 组合序列）与代理对不会被截半。
- 键位：`←`/`→`（`Ctrl+B`/`F`）移动字素，`Ctrl`/`Alt + ←/→` 按词移动；`Home`/`End` 与 `Ctrl+A`/`E` 到行首/行尾（单行即首尾）；`Backspace`/`Delete` 删前后字素，`Ctrl+W` 删前词；`Ctrl+U`/`K` 删至行首/行尾；`Ctrl+J` 在 `multiline` 模式插入 `\n`，`Shift+Enter` / `Alt+Enter`（终端上报修饰键时）同样换行，普通 Enter 提交。
- 所有 `ctrl` / `meta` 组合键显式处理或显式忽略（返回 `null`），**绝不落入普通文本拼接分支**；`Ctrl+C` 与 `Esc`/`Tab`/`↑`/`↓` 交给 `app.tsx` 的全局 `useInput` 处理（中断、命令浮层、补全与原有的 `/cmd`+Enter 行为完全不变）。忽略 Kitty `eventType === "release"` 事件，防止支持 Kitty 键盘协议的终端一次按键插入两次。

### 根级 `usePaste` 与目标路由

- `usePaste` 挂在 `App` 根上且始终 `isActive`（不在 busy、审批、模型确认或 `/config` 切换时卸载），因此整个 TUI 会话期间 Ink 的 bracketed paste 引用计数始终 ≥ 1：终端持续处于 `?2004h` 开启态，不会出现 `?2004h` / `?2004l` 来回切换，也不会因 `paste` 监听器归零而回退到 `useInput` 逐键接收粘贴。
- App 持有 `pasteTargetRef`；只有当前挂载的可输入组件（主输入框或 `/config` 字段输入框）注册自己的粘贴回调，卸载时注销。`usePaste` 收到文本后只调用 `pasteTargetRef.current?.(text)`：
  - 主输入框：在光标处插入清洗后的文本，**不触发 `onSubmit`**，复用 `onChange` 同步更新命令候选状态；
  - `/config` 字段输入框：同样插入光标处，多行换行折叠为空格；
  - 审批面板、模型确认面板、busy 加载态：没有注册目标，粘贴被直接忽略，所以粘贴单个 `"1"` 不会再触发 `useNumericMenu` 的批准快捷键。
- 粘贴清洗（`sanitizePastedText`）：先剥离 ANSI CSI/OSC 等转义序列，`\r\n`/`\r` 统一为 `\n`，剔除其余 C0/C1 控制字节（包括粘贴文本里的 `\x03` 不会被当成 Ctrl+C 中断），Tab 展开为两个空格；单行模式下把换行折叠为空格。非 bracketed 环境仍走 `useInput` 普通文本分支并做同一套清洗兜底。

## Alternatives considered

**继续用 `ink-text-input`，仅在外层包一层状态修正。** 问题出在组件内部对闭包 props 的 `useInput` 状态计算、内部 `cursorOffset` 私有状态与渲染循环不同步，外层包装修不到它的内部 `cursorOffset`；改用本地受控组件才能把光标与文本更新放进同一个同步 ref/函数转换模型里，并由测试直接钉住行为。

**保留 `ink-text-input`，用 `patch-package` 给上游打补丁。** 需要引入补丁工具链维护 fork 差异，同时仍要额外处理多行光标渲染、根级粘贴路由与审批面板隔离；本地小状态机（纯函数 + 薄组件）代码量更小、可单测面更大，仓库也无需新增依赖或补丁文件。`ink-text-input` 依赖仍保留给未改动的 `onboarding.tsx`。

**只在主 `PromptInput` 组件内部调用 `usePaste`（随输入框显隐挂载/卸载）。** 输入框在 busy、审批、模型确认和配置编辑时会卸载，导致 `?2004h` 随界面切换反复开关；尤其审批打开时 bracketed paste 被关掉，`paste` 监听数归零，终端按普通按键发送粘贴的 `"1"`，`useNumericMenu` 照样批准——重新打开 PR #26 的缺口。根级常驻监听加目标路由消除了这个切换窗口。

**不开 bracketed paste，只在 `useInput` 里按字符串长度判断粘贴块。** Ink 的 `input-parser` 明确不拆分 `\r`，但终端与 OS 管道对 chunk 怎么切没有契约；一旦 `\r` 单独成事件就变成 Enter 提交。只有 `usePaste` 开启的 bracketed paste 才能从协议层可靠区分“粘贴”与“回车键”。

## Consequences

- 修复了右移越界光标消失与退格空转、批量退格/连按方向键只生效一次、Emoji/代理对拆坏、`Ctrl+U/W/A/E` 插杂字母与 Ctrl+J/多行换行缺失、多行粘贴回车覆盖或提前提交，以及审批面板被 bracketed 粘贴的单字符触发批准这七类问题。`/config` 字段编辑也一并受益。
- 用户按下 `Ctrl+U`/`Ctrl+W` 等快捷键现在执行真实行/词删除；习惯这些字母通过奇怪组合进入文本的行为并不存在正常用户路径。
- **IME 与非 bracketed 粘贴边界**：IME 单字符上屏（如全角 `１`）仍按数字键处理（这是数字菜单支持全角数字的有意设计）；不支持 bracketed paste 的老终端粘贴仍走普通 `useInput` 通道，无法完全等同于协议级粘贴。首次引导页 `onboarding.tsx` 继续用原 `TextInput`，其文本框不享有本组件的编辑与粘贴行为。
- 输入区在多行内容下仍按 `<Text wrap="wrap">` 自然折行，没有加最大高度裁剪（避免光标被 `overflow: hidden` 裁掉）。

## Testing

- `apps/cli/test/prompt-editor.test.ts`：纯状态机覆盖边界夹取（右移到末尾后再按右键仍为 `length`）、连续退格、Emoji/家庭 ZWJ 字素移动与退格、Ctrl/Alt 键不插字母、多行换行与单行提交、行首边界、Kitty release 忽略与粘贴清洗。
- `apps/cli/test/prompt-input.test.tsx`：用真实 `<App>` + 模拟 stdin/stdout 覆盖右边界光标、单 chunk 批量退格/方向键、Emoji 往返编辑、readline 快捷键、启用 `?2004h`、多行 bracketed paste 不提前提交与清洗、Ctrl+J 换行，以及审批面板打开期间 bracketed paste 保持开启、粘贴 `"1"` 不批准而手按 `"1"` 正常批准并写入文件。
