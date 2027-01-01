# USAGE

面向使用者的完整参考：命令行参数、交互命令、配置文件、权限模式与扩展接入。实现方式与设计约束见 [源码与设计](docs/README.md)，产品介绍见 [README](README.md)。

## 运行

### Windows x64 Setup

从 [GitHub Releases](https://github.com/CooperIntelligence/cooper/releases) 下载对应版本的 `CooperSetup-<版本>-windows-x64.exe`（例如 [`0.2.0-rc.1`](https://github.com/CooperIntelligence/cooper/releases/download/v0.2.0-rc.1/CooperSetup-0.2.0-rc.1-windows-x64.exe)）并运行。安装使用当前 Windows 账户。完成后打开新的终端，用 `cooper --version` 检查版本，再运行 `cooper`。原生安装版 CLI 可用 `cooper rollback` 回退到本地上一已安装版本；`cooper update` 在线更新尚未接入，升级可重跑目标版本安装包。

重跑 CLI 安装包可以修复安装文件和用户 `PATH`。如果 Cooper CLI 正在运行，先退出相应实例。CLI 卸载入口在 Windows「已安装的应用」里的 **Cooper CLI**，重装后仍可使用 `~/.cooper` 下的配置和会话。

#### Cooper Desktop 预览安装包（Windows x64）

支持它的新预览 Release 会同时提供 `CooperDesktopSetup-<版本>-windows-x64.exe`（公开桌面预览版，非内部构建；请在该 Release 页面确认资产存在——`v0.2.0-rc.1` 等更早的已发布 Release 不含此文件，也可 `npm run dev:desktop` 从源码运行）。安装、升级与边界如下：

- **未签名与校验**：安装包未做 Authenticode 代码签名，Windows SmartScreen 可能显示蓝色提示。先下载同 Release 的 `SHA256SUMS`，在 PowerShell 运行 `Get-FileHash .\CooperDesktopSetup-<版本>-windows-x64.exe -Algorithm SHA256` 核对哈希一致后，再点「更多信息 → 仍要运行」。
- **安装位置与身份**：AppId `Cooper.Desktop`，默认装到 `%LOCALAPPDATA%\Programs\Cooper Desktop`（当前用户安装，无需管理员），主程序为 `Cooper Desktop.exe`；卸载入口在 Windows「已安装的应用」里的 **Cooper Desktop**，与 **Cooper CLI** 各自独立。
- **与内部测试版隔离与迁移**：公开 Desktop 的数据目录是 `%USERPROFILE%\.cooper`（`~/.cooper`），与内部测试版 **Cooper Desktop Internal**（AppId `Cooper.Desktop.Internal`、数据目录 `~/.cooper-internal`）互不影响、可并存。从内部版迁移时先退出两端，再自行把 `.cooper-internal\config.json`（含 `apiKey`）复制到 `.cooper\config.json` 后启动。
- **升级与回退**：Desktop 暂无内置自动更新，在线 `cooper update` 也尚未接入；升级请下载并运行新版安装包覆盖安装，配置和会话仍在 `~/.cooper` 不受影响；回退可重新运行旧版本安装包覆盖安装。
- **平台边界**：只提供 Windows x64 原生安装包；macOS 和 Linux 暂不提供 Desktop 原生安装包，也不发布 arm64。

### Linux x64 原生安装

alpha.4 起，Linux x64 提供原生启动器（launcher）：安装根是 `~/.local/share/cooper`（`--install-root` 可覆盖），`~/.local/bin/cooper` 指向 `<安装根>/bin/cooper`，已安装版本与回滚记录由 `current.json` 管理。预览期请显式指定版本，GitHub 的 `releases/latest` 不解析 pre-release：

```bash
curl -fsSL https://github.com/CooperIntelligence/cooper/releases/download/v0.2.0-rc.1/install.sh | sh -s -- --version 0.2.0-rc.1
```

脚本需要 `curl`（或 `wget`）、`tar`、`sha256sum` 与 `flock`（util-linux）；下载该版本的运行时 tarball 和 launcher，对照同版本 Release 的 `SHA256SUMS` 校验，资产缺失或校验不匹配会拒绝安装，不留半装状态。重跑安装脚本会修复安装文件，`--version <版本>` 可安装并激活指定版本；安装与运行中的 CLI 通过 `run.lock` 互斥，有会话运行时安装会立即报占用。如果 `HOME` 未设置且未显式传 `--install-root`，或 `~/.local/bin/cooper` 已存在但不是软链接（或 `~/.local/bin` 不是目录）且未传 `--skip-path`，脚本会在下载和改动安装目录之前直接报错退出，不会留下已切换的版本。`cooper rollback` 回滚到上一个已安装版本（只切换二进制：`0.2.0-alpha.4` 起新会话使用 v3 格式，回滚到 alpha.4 可正常读取，回滚到 alpha.3 或更早版本会拒绝打开这些会话并报 `Unsupported session version`，此时请在旧版中另开新会话）；`cooper update` 当前不可用。卸载删除安装根与 `~/.local/bin/cooper` 软链即可，配置和会话仍在 `~/.cooper`。目前只发布并测试 x64，不发布 arm64；后续预览版请替换命令中的版本号。

### macOS Native Setup (not prepared)

Loading... or you can send us a MacBook :)

### npm

需要 Node.js >= 22.13.0。预览期 `latest` 是默认通道，指向已验收提升的 `rc` 候选版（不是正式稳定版承诺）；修复优先进入 `alpha` 实验线（只推进 `alpha` 指针，`latest` 不动），`alpha` 验证稳定后发布 `rc` 先进入 `next` 暂存指针，验收后才由维护者显式提升为 `latest`。获取 `alpha` 实验线用 `@alpha`：

```bash
npm install -g @cooper-intelligence/cooper-code
cooper --version
```

切换实验线、查看暂存 rc 或指定精确版本：`npm install -g @cooper-intelligence/cooper-code@alpha`、`@next` 或 `@<版本>`（包名后拼接对应后缀；`@<版本>` 不受指针切换时机影响）。用 `npm view @cooper-intelligence/cooper-code dist-tags` 查看当前指针。在线更新尚未接入，升级或降级到另一版本通过重新执行对应版本的 `npm install -g` 完成；使用 npm 包时配置、会话和 `view_image` 附件仍在 `~/.cooper` 下。

### 从源码运行

Node.js >= 22.13.0

```bash
npm install
npm run dev                # 从源码启动 TUI
npm run dev -- <参数>       # 带参数运行
npm run build              # 打包到 apps/cli/dist/cooper.mjs（bin 名 cooper）
```

考试机考生镜像使用预构建的 Linux 运行时 tarball，不在镜像内构建 Cooper；产物布局和镜像安装见 [考生镜像](docs/exam-image.md)。

### Shell 执行

Linux 上经批准的 shell 命令以当前宿主用户直接执行，和 Windows、macOS 一致；各模式的差别只在授权。`HOME`、XDG 目录、包管理器缓存和网络都是真机的，安装的软件会留在真机上，命令的实际影响范围就是用户权限范围。审批面板展示完整命令，确认后才会运行。

PowerShell 命令中出现 `$HOME`（包括 `$home`、`${HOME}`、`$global:HOME`，以及 `Set-Variable -Name HOME` 等重绑定）会被直接拒绝，命令不会启动。PowerShell 变量名大小写不敏感，`$home = ".tmp/"` 会覆盖自动变量 `$HOME`，随后的 `Remove-Item -Path $home -Recurse -Force` 可能删除真实家目录；请改用 `$workDir` 这类不同的变量名。POSIX shell 不受此限制。

源码构建不再需要 Rust 或 `bubblewrap`，也不再生成或加载 Linux 助手。旧配置里的 `shellSandbox` 和 `linuxNetworkWorkspaces` 会被忽略并给出弃用警告；`/status` 不再探测 `bwrap`。

需要限制影响范围时，使用 Plan 模式或缩小工作区；Cooper 不再提供文件系统或出站隔离。网页工具仍按 `net` 规则审批；shell 子进程使用宿主网络和系统 `HTTP(S)_PROXY`。

## 命令行参数

| 参数 | 行为 |
| --- | --- |
| `-p` / `--print [文本]` | 显式启动无头单次请求，省略文本或写 `-` 时从 stdin 读取 |
| `--output-format <格式>` | 无头 stdout：`text`（默认，只有回答）、`json`（一条最终结果）、`stream-json`（逐行运行账本） |
| `--json` | `--output-format json` 的简写 |
| `--metrics-out <文件>` | 把运行账本写成 JSONL（可与任意 stdout 格式同时使用） |
| `update [--check]` | 更新命令，当前构建会提示在线更新尚未接入 |
| `rollback` | 通过原生 launcher 激活上一个本地安装版本（v3 会话在 alpha.3 及更早版本无法打开） |
| `-m` / `--mode <模式>` | 启动模式：`plan`、`ask`、`acceptEdits`、`auto` |
| `-C` / `--cwd <目录>` | 工作区目录，默认启动目录 |
| `-r` / `--resume <id>` | 继续已保存的会话；接受完整 id 或唯一前缀 |
| `--sessions` | 列出当前工作区的会话后退出 |
| `--no-session` | 本次不写会话文件 |
| `--tier <档位>` | 选择 `fast` 或 `pro`（覆盖会话保存的档位；旧 `sera`/`cher`/`thr` 已废弃并会报错） |
| `--mcp-project` | 允许加载 `<工作区>/.cooper/mcp.json` |
| `--mcp-config <文件>` | 追加一份 MCP 配置，可重复传入 |
| `--show-reasoning` | 显示端点支持的推理文本或摘要 |
| `--version` | 显示实际启动的 CLI 版本并退出 |
| `-h` / `--help` | 查看帮助 |

规则与优先级：

- 长参数支持 `--flag=value`；未知参数直接报错。
- 只能有一个提示；`--resume` 不能与 `--no-session` 同用；`--sessions` 不能与提示或 `--resume` 同用；`--output-format`、`--json` 和 `--metrics-out` 只用于 `-p`。
- 工作区由 `--cwd` 决定，文件工具、命令启动目录、项目指令、项目级 MCP 配置和会话都归属它。
- 启动模式取值顺序：`--mode` > `config.json` 的 `mode` > `ask`。配置里的 `mode` 只接受 `plan`、`ask` 和 `acceptEdits`，环境变量不参与选择；会话不会恢复模式。要启用 Auto 的 reviewer，必须显式传 `--mode auto` 或在界面里选择 `auto`。

## 无头模式（`-p`）

旧脚本中的 `cooper "解释这个项目"` 改用 `cooper -p "解释这个项目"`。裸文本按命令解析，未知命令直接报错。

```bash
npm run --silent dev -- -p "解释这个项目的入口" > answer.md   # --silent 避免 npm 输出命令标题
npm run dev -- -p - < prompt.txt                             # 从 stdin 读提示
echo "列出行数最多的文件" | npm run dev -- -p
```

- stdout 只写模型的回答，可直接重定向；工具进度、会话状态、模式提示、MCP 状态、诊断和推理输出走 stderr。
- 需要给考试机或评测脚本读取时，用 `--output-format json` 输出一条最终 `run.finished`，或用 `--output-format stream-json` 逐行输出账本；`--metrics-out <文件>` 同时落 JSONL。字段定义见 [运行指标](docs/run-metrics.md)。
- 退出码：成功 `0`；错误或达到轮次上限 `1`；运行正常结束且期间有工具被拒绝时 `2`；被中断 `130`。
- 无头模式没有审批者：读取默认允许；`plan` 在规则之前就拒绝写、命令、网络与 MCP（`--allow` 也不能放宽它）；`ask` 对需要审批的动作一律拒绝，除非规则或 `--allow` / `--allow-exec` 放行；`acceptEdits` 自动接受工作区文件写入，命令、网络与 MCP 仍需规则；`--mode auto` 让 reviewer 审核 `ask`，拿不准同样拒绝。所有平台行为一致。
- 配置缺少必填字段时无头启动直接报错，不进入首次引导。
- 提示里写 `/skill <name> [请求]` 可以在本次请求中启用一个 Skill。

## 交互界面

- 终端中输入 `/` 浏览命令，方向键选择，Tab 补全，Enter 执行，Esc 关闭候选。
- 主输入框按字素（grapheme cluster）移动和删除光标，Emoji 不会被退格拆坏：`←` / `→`（或 `Ctrl+B` / `Ctrl+F`）移动一字素，`Ctrl` / `Alt + ←/→` 按词移动，`Home` / `End` 到行首 / 行尾（`Ctrl+A` / `Ctrl+E` 同理），`Backspace` / `Delete` 删除前后字素，`Ctrl+W` 删前一词，`Ctrl+U` / `Ctrl+K` 删至行首 / 行尾。普通 Enter 提交；多行换行用 `Ctrl+J`（支持修饰键上报的终端也可用 `Shift+Enter` 或 `Alt+Enter`）。`/config` 字段编辑框为单行，换行粘贴会折叠成空格。
- 粘贴走终端 bracketed paste：粘贴多行只写入光标处、不触发提交，换行归一化为 `\n`，Tab 展开为两个空格，ANSI 转义序列与控制字节被剔除。审批、模型确认面板及运行中加载态不接收文本输入，粘贴内容会被忽略，不会触发数字快捷键。`Ctrl+U` / `Ctrl+W` 等编辑快捷键在输入界面直接可用（首次引导页沿用独立的精简输入组件）。
- Desktop 的候选菜单中，方向键选择，Enter 或 Tab 确认补全。随后用已配置的发送键执行命令。
- 审批面板：`←` / `→` 翻页查看差异或命令；支持数字快捷键和方向键选择。快捷键只在归一化后为单个数字时触发（含全角数字），多字符输入不触发；bracketed 粘贴不会进入快捷键通道（粘贴的单个 `1` 不会批准），IME 组合上屏本身不做额外过滤。面板刚打开时没有选中项，单独按 Enter 不会触发批准。

  | 场景 | 按键 | 结果 |
  | --- | --- | --- |
  | 主菜单（有会话授权） | `1` | 批准本次 |
  | 主菜单（有会话授权） | `2` | 进入会话授权确认 |
  | 主菜单（有会话授权） | `3`、Esc | 拒绝 |
  | 主菜单（无会话授权） | `1` | 批准本次 |
  | 主菜单（无会话授权） | `2`、Esc | 拒绝 |
  | 会话授权确认页 | `1` | 批准本次，并允许同一个**资源键**直到会话结束 |
  | 会话授权确认页 | `3` | 拒绝 |
  | 会话授权确认页 | Esc | 返回主菜单 |
  | 所有面板 | `↑` / `↓`（`Tab` 循环）、Enter | 移动高亮并确认 |
- 模型档位切换确认面板采用同一套菜单：`1` 压缩并切换、`2` 保留当前会话，或 `↑` / `↓` 选择后 Enter 确认；Esc 保留当前会话。
- 推理默认只显示进度；用 `--show-reasoning` 或配置 `showReasoning` 打开后，推理按完整行追加显示。

## 斜杠命令

| 命令 | 用途 |
| --- | --- |
| `/help`、`/exit` | 显示帮助或退出 |
| `/plan`、`/ask`、`/accept-edits`、`/auto` | 空闲时切换权限模式 |
| `/clear`（`/new`、`/reset`） | 开启新对话，保留原会话文件与当前模式 |
| `/sessions`、`/resume <id>` | 列出会话，或切换到已有会话（id 可用唯一前缀） |
| `/compact` | 在达到摘要阈值时手动压缩上下文 |
| `/fast`、`/pro` | 切换模型档位：日常便宜档 `fast` 或攻坚档 `pro`（CLI 与 Desktop 均支持；Desktop 也可在输入框旁下拉选择）。旧 `/sera`、`/cher`、`/thr` 已废弃，输入时会提示改用 `/fast` 或 `/pro` |
| `/status` | 查看生效配置、来源与上下文占用 |
| `/metrics` | 查看本进程最近一次 run 的 token、缓存、延迟、工具与审批汇总 |
| `/config [设置项]` | 打开配置编辑器：Enter 编辑（数字/布尔暂存校验，未设置字段显示真实默认值），Ctrl+S 原子保存并同时应用模型、provider 与 `permissions` 权限规则（写盘成功后清洗 `mode: "auto"`、保留会话内已授权 grants，失败保持旧模型与旧规则），Esc 先退出编辑态、再按一次关闭编辑器 |
| `/reload` | 重新读取外部修改过的 `config.json` 与权限规则文件：成功激活时模型/工具与权限规则一起生效，失败或取消压缩时全部沿用旧值（含旧权限规则） |
| `/language [语言]`（`/lang`） | 切换界面语言：`auto`、`zh`（中文）或 `en`（English），写入 `config.json` 并即时生效（CLI 与 Desktop 均支持）；不带参数时显示当前语言与用法 |
| `/rename <标题>` | 修改当前会话标题并固定（`source: "user"`），此后不再自动生成标题、迟到的模型结果也不会覆盖它（CLI 与 Desktop 均支持） |
| `/tools`、`/mcp`、`/skills` | 查看工具与能力、MCP 状态、已发现的 Skill |
| `/skill <name> [请求]` | 为本轮选择一个 Skill |

Desktop 目前支持模式命令、`/help`、`/clear`（及别名 `/new` `/reset`）、`/sessions`、`/resume`、`/status`、`/config`、`/language`（及别名 `/lang`）、`/rename <标题>` 和 `/fast`、`/pro`，其余命令仍只在 CLI 提供；Desktop 切换会话与新对话保持窗口当前权限模式。

命令只在空闲时执行：任务进行中输入命令会提示等待（`/skill` 例外，忙碌时被静默忽略，不发送也不提示）；以 `/` 开头但不匹配的输入会报 `Unknown command`，不会发给模型。模式切换只在空闲时生效，且不会改写已发送的系统提示。

## 权限模式

用户只选一个模式；模式同时决定默认怎么处理，以及 `ask` 由谁回答。

| 模式 | 读取 | 工作区写文件 | 命令 / 网络 / MCP |
| --- | --- | --- | --- |
| `plan` | 允许 | 拒绝 | 拒绝 |
| `ask` | 允许 | 每次询问 | 每次询问 |
| `acceptEdits` | 允许 | 直接允许（受保护路径除外） | 每次询问 |
| `auto` | 允许 | 直接允许（受保护路径除外） | 由独立 reviewer 审核；拿不准即拒绝 |

- 受保护路径由内置 floor 决定：`.git/**` 与 `.cooper/**` 的写入直接拒绝，`AGENTS.md` 的写入与 `.env*` 的读取需要确认。floor 只能加严，任何 allow 规则都不能把它放松。
- **授权只限本次或本会话**：审批面板的 `1` 只允许这一次；`2` 进入确认页后按 `1`，允许同一个**资源键**直到会话结束。键是 `exec:命令`、`fs.write:路径`、`net:主机`、`mcp:server__tool`、`mcp.read:server`、`skill.read:ref`，不包含 cwd、MCP 参数或 URL 路径，所以同一键的后续调用会复用这次授权。授权只存在内存，`/clear` 与 `/resume` 会清空，进程退出后 `--resume` 不会恢复。没有“总是允许并写规则”的选项。
- `auto` 的 reviewer 是一次独立模型调用：它只看这次动作、资源、预览、摘要，加上最近几条用户消息、最近工具调用的名称与参数（有长度上限），以及工作区和宿主边界；它不能推翻 `deny`、floor 或上限，拿不准就是拒绝，不会把问题退回给你。审查模型由 `auxiliary.tasks.review.model` 指定（默认 `"primary"`，即当前对话生效模型；旧 `reviewModel` 仍兼容读取但会提示迁移）；审查请求默认使用低推理强度（`low`）与 `4096` 输出上限，不继承主模型档位的高推理参数或默认 64K 输出预算。
- 规则分三层：用户 `~/.cooper/config.json` 的 `permissions`（allow/ask/deny）、工作区 `.cooper/permissions.local.json`（只能 ask/deny，allow 会被丢弃并警告）、工作区 `.cooper/permissions.json`（只能 ask/deny，allow 会被丢弃并警告）。合并顺序是用户 → 本地 → 项目，最后匹配赢；放行只能来自用户层，命令行 `--allow`/`--allow-exec` 规则追加在最后且不被热重载丢弃。TUI 在启动时以及 `/reload`、`/config` 保存激活时读取规则（与模型配置同点原子生效，会话内 grants 保留），headless 在启动时读取规则，desktop 在每轮开始前读取；规则文件写错会让启动（或 desktop 的该轮运行）失败，也会让 TUI 的 `/reload`、`/config` 保存放弃本次变更。本地层放在工作区里，只适合本机手写调整，不要随仓库提交。
- 模式不作为可恢复状态保存，也不会随 `--resume` 恢复；会话里只有给模型看的 `<cooper-runtime>` 通知文本，启动时不会据此选择模式。启动顺序是 `--mode` > `config.json` 的 `mode` > `ask`；`auto` 只能通过 `--mode auto` 或界面显式选择。配置默认只接受 `plan`、`ask`、`acceptEdits`。
- shell 不改变规则与审批的判断，只决定“批准之后命令在哪里跑”。Linux、Windows 和 macOS 都以当前宿主用户执行；批准后的命令拥有该用户的文件系统与网络权限。Auto 在所有平台都可用，reviewer 收到的边界是宿主权限（无隔离、网络可用）。
- `plan` 会直接拒绝仍需审批的读取，例如读取尚未获得会话授权的 `.env`。

## 配置文件

配置位于 `~/.cooper/config.json`。四个连接字段必填：

```json
{
  "protocol": "openai-responses",
  "model": "<服务支持的模型 ID>",
  "baseURL": "https://api.openai.com/v1",
  "apiKey": "<API 密钥>"
}
```

协议可选 `openai-chat`、`openai-responses`、`anthropic-messages`。`baseURL` 必须是绝对的 http(s) 地址。

| 字段 | 默认 |
| --- | --- |
| `maxOutputTokens` | 64,000 |
| `showReasoning` | `false`；`--show-reasoning` 优先 |
| `autoTitle` | 类型 `boolean`，默认 `true`：交互式 TUI 与 Desktop 默认每个新会话自动生成一次标题；未配 `auxiliary.tasks.title`（及 `auxiliary.model`）时标题任务回落主连接主模型，新会话首轮会额外发一次主模型请求。设为 `false` 可关闭自动标题，写进 `config.json` 后重载生效（TUI `/reload`；Desktop 保存/重载模型配置后新会话生效）；headless（`-p`）从不自动标题 |
| `language` | `auto`（可选 `auto`、`zh`、`en`）；只控制交互式 TUI 与 Desktop 界面文案 |
| `mode` | `plan`、`ask` 或 `acceptEdits`，默认 `ask` |
| `context.window` | 按模型窗口表推断，未知模型按 200,000 tokens |
| `context.reserveOutputTokens` | 16,384 |
| `context.compact` | `true` |
| `context.summaryModel` | **已废弃（兼容迁移）**：映射为 `auxiliary.tasks.summary.model` 并写迁移 warning；不在 `/config` 表单中显示，请直接配置 `auxiliary.tasks.summary` |
| `reviewModel` | **已废弃（兼容迁移）**：映射为 `auxiliary.tasks.review.model`（主连接上的该模型）并写迁移 warning |
| `auxiliary` | 跨厂商辅助连接与任务绑定（见下节「辅助任务模型路由」） |
| `shell` | Windows 默认使用系统 Windows PowerShell（5.1），Linux 默认 Bash，macOS 默认 zsh |
| `webSearch` | 默认使用 Tavily 免费免 Key 搜索，设为 `false` 可关闭 |

- 首次在交互界面启动且缺少必填字段时进入引导：选择协议、模型 ID（必填）、可选的上下文窗口、服务地址与密钥，再用该配置请求一次模型列表（10 秒超时）验证连接；验证失败可重试、修改或跳过，放弃则退出并提示手工写入。无头或重定向启动不会进入引导，直接报错。
- 引导防误清与导航：已有 `baseURL`/`apiKey` 但缺 `protocol`（或缺 `baseURL`）时，直接回车补全缺失字段不会清空预填密钥；只有显式把协议改成不同协议、或把服务地址改成不同的有效 http(s) 地址时才清空并要求重输密钥。非首步按 `Esc` 返回上一步且保留已填答案；首步欢迎页按一次 `Esc` 只显示提示，3 秒内两次独立的 `Esc` 才取消引导（非文本步 `q`、`Ctrl+C` 仍可直接退出）。进入引导前，若配置已有警告（如废弃键、未知键），会在 Ink 向导启动前逐行打印到 stderr 留在终端回滚区；无头/非 TTY 路径行为不变。
- 编辑器可改 12 个字段：四个连接字段、`maxOutputTokens`、`showReasoning`、`language`、`mode`、`shell` 和 `context.window`、`context.reserveOutputTokens`、`context.compact`。未设置字段显示真实默认值（`context.window` 按当前草稿 `model` 推导，如 `deepseek-chat` 显示 `128000`），数字字段暂存要求正整数、布尔字段要求 `true|false`（非法输入只留在编辑行提示，不污染草稿）。`autoTitle`、`context.summaryModel`（已废弃）、`reviewModel`、`webSearch`、`imageInput`、`permissions`、`defaultTier`、`modelTiers`、`auxiliary` 不在表单内、只能手改文件后重开表单保存或用 `/reload` 应用；表单草稿仍保留文件中这些未编辑字段的值（`imageInput` 经 `/reload` 切换也会重建 provider）。
- **界面语言边界**：`language: "auto"` 按系统 locale 解析（中文语言 tag 归为 `zh`，其余包括 `C`/`POSIX` 归为 `en`）；`language` 随用户级 `config.json` 保存，不随会话保存或恢复，也不改变权限模式。界面切换只改界面文案：发往模型的系统提示、工具 `description`、`<cooper-runtime>`、拒绝工具结果和审核/摘要提示始终为英文，主模型回复语言由模型跟随用户消息；headless（`-p`）输出契约保持英文。已提交的 TUI `<Static>` 历史行和会话 JSONL 里已存的工具 `ui.summary` 不因切语言而重写。已本地化的界面文案包括：TUI 审批面板框架标签与按钮、斜杠帮助与补全描述、输入框 placeholder 与忙碌行、未知/忙碌命令提示、`/fast`/`/pro` 超预算确认面板与切档提示、废弃档位命令提示、`/rename` 与会话标题提示、`/status`、`/metrics`、`/sessions`、`/mcp`、`/tools`、`/skills`、`/config` 编辑器标签与按键提示、`/config`/`/reload` 结果提示以及压缩/恢复/审批结果等 TUI 通知；Desktop 侧栏、空态与起步提示按钮、输入框、模式/语言/档位下拉、审批面板标签与常用预览标题、`/status` 与 `/language` 等命令对话框、模型设置弹窗、原生压缩确认框、运行状态详情横幅（`#run-detail`）以及新渲染的 trace 分组标题、工具状态徽章、推理标签和上下文压缩提示。仍保持英文的界面相关文本：工具行 `summarize()` 摘要正文与工具结果正文、首次启动引导向导（TUI `onboarding.tsx`）、配置迁移警告与权限规则警告正文（`settingsWarnings` 等）、core `formatSessionRecoveryNotice` 恢复横幅、reviewer 英文 `reason`（模型可见原文），以及非交互 CLI（`-p`、`--sessions`）输出契约。Desktop 消息流已有 DOM 在切语言时不整体重建（与 TUI `<Static>` 同理），运行状态横幅、下拉与静态绑定立即刷新，新产生的消息流项按当前语言渲染。
- 未知字段、疑似密钥的其他字段、旧的 `env` 对象、`mode: "auto"` 都只是警告并忽略；JSON 语法错误或类型不匹配是硬错误，不会静默改变行为。
- `/config` 保存与 `/reload` 共用「先纯加载候选权限规则、在激活点一次性提交」管线：先完成预算检查/确认压缩与候选规则加载，再原子写盘（写同目录临时文件（POSIX 上权限 `0600`）后替换，并检查保存期间是否被外部修改）与模型选择持久化，最后同时提交模型、provider、工具和权限规则（`mode` 权限模式不随配置改变）。`mode: "auto"` 在 `/config` 写盘前从草稿中清除、成功写盘后才给出清理提示（取消压缩或写盘/校验失败时磁盘文件不变也不出现该提示；其它非法 `mode` 值被 schema 拒绝并提示保存失败，不写盘）。校验失败、provider 构建失败、规则解析失败、压缩取消/失败或模型选择保存失败时，继续使用已生效的旧模型、旧历史与旧权限规则；`/config` 写盘后若模型选择保存失败会提示 `Configuration saved. The running session kept its previous model and permission rules.` 并沿用旧模型，同样不切换权限规则。
- **Desktop 配置文件入口与警告**：模型设置弹窗（侧栏「模型设置」或 `/config`）顶部在所有状态下都显示 `config.json` 路径和三个按钮：「用系统默认编辑器打开 config.json」「打开配置目录」「重新读取」。「重新读取」只重新读盘校验并刷新表单与警告，不写盘也不隐式应用到会话；若表单有未保存修改会先显示内联确认条，确认放弃后才重读。文件尚不存在时点「用系统默认编辑器打开」会先打开所在目录，不会自动创建或覆盖文件。需要改 `modelTiers`、`auxiliary` 等表单暂未覆盖的字段时，用系统编辑器改完点「重新读取」即可。配置警告（`settingsWarnings`）、MCP 警告（含连接失败服务器名，不含子进程 stderr 尾部）与 Skills 扫描警告会显示在弹窗内和主窗口底部的「配置与扩展警告（N）」折叠列表中；权限规则警告仍在原位置单独显示。MCP/Skills 警告反映当前工作区打开时的加载结果，改动 MCP 配置或技能文件后需重开工作区/重启刷新（不自动信任项目 MCP）。
- **Desktop 配置损坏恢复**：JSON 语法错误或顶层不是对象时显示文件路径和脱敏后的通用错误说明（绝不回显解析器原生报错或文件原文片段，避免泄露密钥），提供上述三个按钮，修好外部文件后点「重新读取」即可回到正常状态。JSON 合法但字段不符合约束（含 `baseURL` 非 http(s) 等跨字段校验失败）时仍显示表单：非秘密字段自动预填，密码框始终为空，只用占位提示表示已有密钥（明文密钥不下发到渲染层）；下方列出具体字段路径与期望约束，可直接在表单改好保存（密钥留空且端点未变时沿用原密钥，保存仍走完整离线校验与原子写），也可外部修改后重读。表单保存因模型/窗口变小触发超预算压缩确认时，取消压缩会留在弹窗内显示中性提示「已取消保存」，不写盘、不改变当前对话模型。
- 旧配置可以把 `env` 中的 `COOPER_BASE_URL`、`COOPER_API_KEY` 移到顶层 `baseURL`、`apiKey`，然后删除 `env`。

命令解释器可以通过 `shell` 设置覆盖：

```json
{ "shell": { "kind": "pwsh" } }
```

可选解释器为 `pwsh`、`sh`、`bash` 或 `zsh`，Windows 上还包括 `powershell` 和 `cmd`。`shell.executable` 接受绝对路径。Windows 上配置 `pwsh` 时依次从 PATH、Program Files 和 Store 应用别名解析 PowerShell 7。

## 辅助任务模型路由

Cooper 有三类非主对话的辅助模型调用，可通过用户级 `config.json` 的 `auxiliary` 块按任务独立选择模型来源（也可跨厂商）：

| 任务 | 默认目标 | 未配置 `auxiliary.model` 时 | 默认推理强度 / 输出预算 | 运行时失败、超时或不可用结果（均不换模型重试） |
| --- | --- | --- | --- | --- |
| `title`（会话标题） | 共享辅助模型 `auxiliary` | 回退会话模型 `primary` | 目标支持的最低思考档（自适应 Anthropic 为 `low`，规则允许的 OpenAI 端点为 `none` 等；目标不支持任何显式档时**省略 effort 参数**）/ `1024` tokens | 保留首条消息截断的 `preview` 标题，不在后续消息自动重试 |
| `summary`（上下文压缩摘要） | 会话模型 `primary`（保留前缀缓存经济性） | 即会话模型 `primary` | `low`（不支持则依次尝试 `minimal`/`medium`/最低支持档，全不支持则省略 effort 参数）/ `4096` tokens | 跳过本次模型摘要，先用无模型剪枝并照常发送主请求；连续失败触发本次运行的摘要熔断，超硬限才做有界组丢弃 |
| `review`（Auto 权限审批） | 会话模型 `primary`（安全默认：换便宜辅助模型不会顺带换掉审批者） | 即会话模型 `primary` | `low`（同 `summary` 回退顺序，全不支持则省略 effort 参数）/ `4096` tokens | fail-closed 拒绝（`deny`），不会退回人工审批面板 |

```json
{
  "auxiliary": {
    "connections": {
      "mimo": {
        "protocol": "openai-chat",
        "baseURL": "https://api.example.com/v1",
        "apiKey": "<该连接自己的密钥>"
      }
    },
    "model": { "connection": "mimo", "model": "mimo-flash-id" },
    "tasks": {
      "title": { "model": "auxiliary" },
      "summary": { "model": "primary" },
      "review": { "model": { "model": "review-model-on-primary" } }
    }
  }
}
```

- **连接元组与引用**：`connections.<name>` 必须完整给出 `protocol`（`openai-chat`/`anthropic-messages`/`openai-responses`）、`baseURL`、`apiKey`（`strictObject` 拒绝多余字段；暂不支持 `apiKeyEnv`）。`connection` 省略表示主连接（`baseURL`/`apiKey`/`protocol` 取顶层连接，仅换 `model` ID）；指定 `connection` 必须能在 `auxiliary.connections` 中找到，否则配置加载直接报错并指出字段路径（绝不静默回退主模型）。`"primary"` 与 `"auxiliary"` 是保留名，不能用作连接名。
- **`model` 取值**：`"primary"`（当前会话模型与主连接，切 `/fast`/`/pro` 档后随之变化）、`"auxiliary"`（引用共享的 `auxiliary.model`）或 `{ "model": "...", "connection"?: "..." }` 指定具体模型与连接。显式写 `"auxiliary"` 但未配置 `auxiliary.model` 会报错；只有 `title` 任务未显式指定 model 且未配 `auxiliary.model` 时才按默认值回退 `primary`。`auxiliary.model` 可以是 `"primary"` 或 `{ "model", "connection"? }`（不能是 `"auxiliary"` 自身）。
- **推理强度覆盖与预检**：`tasks.<task>.reasoningEffort` 可显式覆盖默认档（可选 `none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`）。显式值在配置加载时做规则预检、运行派发前再按当前目标模型复核；不支持时在派发前终止，分别走各任务的本地兜底（如显式给 `title` 配了目标不支持的 `reasoningEffort`，标题回退 `preview`，不会擅自改发别的 effort 重试）。
- **默认 effort 省略规则**：当目标模型在已知规则下不支持任何显式 `reasoningEffort`（典型为官方 `https://api.anthropic.com` 上的非 `effort` 模型，如 `claude-sonnet-4-5`、`claude-haiku-4-5`——规则只允许这类模型用 provider 默认，因此显式 `reasoningEffort` 也会在加载期被拒）时，默认解析返回 `null` 并在请求中**完全省略 `reasoning_effort` / `output_config`**，与主对话对这些模型省略 `output_config` 的行为一致，不会硬发一个已被规则判定不支持的 `"low"`。`/status` 中对应 effort 显示为 `provider-default`。
- **摘要目标窗口覆盖（`tasks.<task>.contextWindow`）**：每个任务可选填正整数 `contextWindow` 覆盖目标模型窗口（例如手写给自定义小窗口摘要模型设 `32768`）；未填时按内置模型窗口表推断（未知模型按 200,000）。`summary` 的分块上限在目标窗口小于主窗口时按目标输入预算（`targetBudget × 0.8`）收窄。其他配置里写未知键同样告警。
- **参数隔离与密钥边界**：所有辅助请求固定 `tools: []`、纯文本输入、无 `continuation`，不进主会话历史；不会带 `showReasoning` 的 `summary: "auto"`，Anthropic 也不会带 `display: "summarized"`。命名辅助连接的 `apiKey` 只保存在内存私有结构中，不出现在 `/status` 或错误/warning 文本中；密钥只从用户级 `~/.cooper/config.json` 读取，不从环境变量或工作区配置读取。
- **查看生效目标**：运行 `/status` 会显示 `auxiliary.title`、`auxiliary.summary`、`auxiliary.review` 三行的实际连接名、目标主机名、模型 ID、effort 和最大输出 token，并注明 review 目标负责审批 auto 模式下的命令/网页/MCP 操作。改完 `config.json` 后运行 `/reload` 或重启生效（`/config` 表单与 Desktop 模型设置弹窗暂不编辑 `auxiliary` 嵌套块）。
- **旧键迁移**：`reviewModel` 与 `context.summaryModel` 仍可读，会自动映射为 `auxiliary.tasks.review.model` 与 `auxiliary.tasks.summary.model`（主连接上的模型）并给出迁移 warning；若同时设置了新的 `auxiliary.tasks.*.model`，以新键为准并提示旧键已忽略。建议手动迁移到 `auxiliary` 块后删掉旧字段。
- **自定义端点兼容性提示**：自定义 OpenAI 兼容网关对 `reasoning_effort`（如 `"none"`）或 `max_completion_tokens` 的支持以端点自身为准；若端点拒绝默认 effort，任务会走上面的本地兜底（不会自动换参数重试），可用 `reasoningEffort` 显式指定该端点接受的值。另外，小窗口辅助模型承担 `summary` 时，摘要分块上限会按该目标模型窗口自动收窄。
- **数据流向提醒**：把某个任务指向非主连接，意味着该任务输入片段（标题的首条用户消息前 4,000 字符、摘要的会话片段、review 的操作证据摘要）会发往该第三方主机并产生相应计费，这是你在 `config.json` 里的显式选择，可随时通过 `/status` 核对。

## 会话标题（实验性）

- 交互式 TUI 与 Desktop **默认开启**首条消息标题自动生成（headless `-p` 不生成，避免批跑额外付费）。首条非系统通知、非空的用户消息持久化后，后台异步发起一次 `auxiliary.tasks.title` 模型调用；主对话流式输出**不需要等待**标题完成。
- 标题只取原始日志中首条非 runtime 用户消息（不取压缩 checkpoint 后的摘要占位）的前 4,000 个字符作为输入；标题语言**跟随用户消息内容的语言**（中文对话出中文标题、英文对话出英文标题），**不跟随界面 `language` 设置**。
- 标题存放在会话文件旁的独立 sidecar 文件 `<id>.title.json`（不写进 `.jsonl`，因此不增加消息历史、不影响会话恢复或旧版本兼容，也不争抢写锁）。TUI `/sessions`、CLI `--sessions` 和 Desktop 侧栏与标题栏优先显示 sidecar 标题，没有有效 sidecar 时显示首条消息截断的 `preview`。标题模型调用的 token 用量与费用记录在 sidecar 的 `usage`/`cost` 字段中，不混入主对话 run 的 token 统计。
- 失败、超时（60 秒）、返回空文本或结果不可用时不重试、不换模型，保留 `preview` 兜底；每条会话在进程内最多自动尝试一次，已有模型标题或用户已改名的会话再次打开也不会重复自动生成。
- 用 `/rename <标题>` 可随时手动改名（TUI 和 Desktop 均支持）：自动做单行与长度规范化（最长 120 UTF-8 字节），写入 `source: "user"` 固定标题——以后不再自动生成，正在途中的慢模型响应也不能覆盖你的改名。空标题报用法错误；`--no-session` 或尚未落盘会话文件（如 Desktop 还没发首条消息的新对话）时报不可用，不会创建孤儿标题文件。
- 已知边界：若手动删除了 `.jsonl` 而留下 `<id>.title.json`，孤儿 sidecar 不会被列出（当前尚无删除会话命令，未来清理时会一并处理）。

## 模型档位

主对话有两个可选档位：`fast`（日常便宜模型）与 `pro`（重大规划/高难问题模型）。它们共用顶层 `protocol`、`baseURL`、`apiKey`：

```json
{
  "model": "fallback-model-id",
  "context": { "window": 128000 },
  "defaultTier": "fast",
  "modelTiers": {
    "fast": { "model": "cheap-flash-model-id", "maxOutputTokens": 16384 },
    "pro": { "model": "strong-pro-model-id", "contextWindow": 200000, "maxOutputTokens": 16384 }
  }
}
```

- 每档字段：`model`（必填）、`displayName`、`reasoningEffort`、`contextWindow`、`maxOutputTokens`、`imageInput`；不接受档位内 `apiKey` 等额外字段。未写 `reasoningEffort` 时暂定默认 `"high"`（后续策略可能调整，可显式覆盖）；若显式值不被该协议/模型接受会在启动时报错，默认 `"high"` 若不被接受则回退 provider 默认并给出 warning。
- 窗口：不再有 256,000 tokens 硬下限；`contextWindow` 为正整数且 `maxOutputTokens` 必须小于窗口即可。未写 `contextWindow` 时按「档位 `contextWindow` → 顶层 `context.window` → 模型窗口表」解析。
- `imageInput: true` 声明该模型接受图片输入（可写在顶层或 `modelTiers.<tier>`）；省略按仅文本处理。模型可通过 `view_image` 读取工作区内的 PNG/JPEG/WebP/GIF，仅文本路由只会收到“图片未发送”的文字说明。Anthropic 与 Responses 路由在工具结果块里原生携带图片；`openai-chat` 路由在 `imageInput: true` 时由适配器在整组工具结果后追加一条只存在于线上请求的合成 user 消息发送图片（不写回历史或会话），且要求对应网关支持 user 消息 `image_url`。
- 启动/新对话选择顺序：`--tier fast|pro` > 会话保存的选择 > `defaultTier` > `fast`（仅在配置了档位项时默认 `fast`；完全未配置档位时使用顶层 `model`）。所选档位没有对应配置项时回退顶层 `model` 并标明 `fallback`。
- Desktop 档位下拉只列出已配置的 `fast`/`pro` 项（不再多一个 `base` 选项；未配置任何档位时不显示档位下拉，只显示当前模型）。
- 旧配置迁移：`modelTiers.sera` / `cher` / `thr` 与 `defaultTier: "sera" | "cher" | "thr"` 已废弃——启动/重载时会给出明确 warning 并忽略，不做猜测映射，请手动改名为 `fast`/`pro`。
- 旧会话兼容：恢复旧版写有 `sera`/`cher`/`thr` 的会话时，沿用该会话保存的模型与窗口/输出快照（不猜映射到 `fast`/`pro`），并照常执行预算检查。会话文件里选择记录以 `tier: null` + `tierId` 写入，旧版本二进制打开新版会话也不会丢 checkpoint。
- TUI 与 Desktop 切换时先按目标模型估算输入，预算不足会显示估算与上限，确认并压缩成功后才提交；无头恢复遇到预算不足会报告原因并退出（退出码 1，不改会话文件）。

## 会话

- 会话保存在 `~/.cooper/projects/<工作区标识>/sessions/<id>.jsonl`，默认对 TUI 和无头运行都生效。
- `--sessions` 或 `/sessions` 列出当前工作区的会话；`--resume <id>` / `/resume <id>` 继续；`--no-session` 关闭本次持久化。
- `/clear` 开启新对话，原会话文件保留。
- 完整 assistant 回合的展示推理以 `displayReasoning` 字段随 assistant 消息写入会话文件，仅用于恢复时的界面转录展示（不发给模型、不进默认 stdout/stderr/metrics）；重试失败 attempt 的半截思考不落盘。进程内会话授权不写入会话文件。

### Desktop 草稿与回合恢复

- Desktop 按工作区和会话保存草稿，用户消息写入会话后才清空输入框。重开时如有发送状态待确认的草稿，先检查会话记录，再选择继续编辑。
- Desktop 新建的 v2/v3 会话会记录回合终态。重开时，Cooper 会核对未确认的提交，并在找到原记录后打开对应会话。被停止或中断的回合可直接发新消息或点 **Continue** 继续。若上次中断时有工具结果没来得及记录，Cooper 会在模型历史里为该调用补一条明确标注「结果未知、重试前先核实外部状态」的错误结果，并在输入框上方显示非阻塞恢复横幅；写操作仍按当前权限模式审批。
- 新建会话写 v3，与 v2 共用持久运行日志。TUI 和 headless 都可在持有会话写锁时恢复并继续中断的 v2/v3 会话：缺少的终态和工具结果在写入前统一补齐（头部完整但末尾撕裂的行会自动备份原文件到 `<文件>.bak` 并截去坏尾，中途完整 JSON 记录校验不过的行跳过但不截断后续内容），不再要求先跑只读核对回合，也不会因为一次历史坏行永久拒绝该会话。已有 v1 会话继续使用原格式，同样采用保留调用、补齐合成结果的加载修复。

## 工具

| 工具 | 能力 |
| --- | --- |
| `list_dir`、`read`、`grep` | `read` |
| `load_skill`、`mcp_list_resources`、`mcp_list_resource_templates`、`mcp_read_resource` | `read` |
| `write`、`edit` | `write` |
| `shell` | `execute`（前台 `exec`，`run_in_background` 为 `exec.background`） |
| `job_list`、`job_output` | `read`（`job.read`） |
| `job_kill` | `execute`（`job.kill`） |
| MCP 服务器暴露的工具（`mcp__<server>__<tool>`） | `execute` |
| `web_fetch`、`web_search` | `network` |

`/tools` 可以随时查看当前生效的工具与能力。文件工具校验工作区边界。命令从工作区内启动，以宿主用户身份执行。受信任的 MCP 服务器使用其自身的进程或远端环境执行。

`shell` 的每次调用都需要 `description`。模型用一句话说明命令的目的和主要影响，复合命令应概括重要步骤。审批面板同时显示这句说明和实际命令。

### 后台任务

`shell` 带 `run_in_background: true` 会立即返回任务 id，命令在后台继续运行；前台命令到达 `timeout_ms` 等待上限时同样不再被杀掉，而是转为后台任务并返回 id（审批预览会写明这一点）。之后用 `job_list` 查看状态、`job_output` 读取未读输出（`wait: true` 可等待结束或超时）、`job_kill` 停止任务。

任务属于当前对话：`/clear`、`/resume`、Desktop 新建或切换对话会停止旧对话的任务，退出进程会清理全部任务，`--resume` 不会恢复运行中的任务。`job_kill` 只能停本对话自己的任务，在 Plan 模式下也允许（属于收尾动作）。并发任务数有上限，单个任务的输出窗口有界，超出的旧输出会被截断并标记。

## Skills

- 目录：`<工作区>/.cooper/skills/`、`<工作区>/.agents/skills/`、`~/.cooper/skills/`、`~/.agents/skills/`，同名时前者优先。
- 每个 Skill 是一个目录，内含 `SKILL.md`：YAML frontmatter 必须有 `name`（与目录同名）和 `description`。
- 正文和引用文件各限 64 KiB，引用路径只能在该 Skill 目录内；`allowed-tools` 之类字段不改变权限，脚本仍通过 `shell` 按常规权限执行。
- 新增或修改 Skill 后重启进程刷新目录。TUI 用 `/skills` 查看、`/skill <name> [请求]` 启用，无头模式把 `/skill <name> [请求]` 作为提示传入。

## MCP

```json
{
  "mcpServers": {
    "local": { "command": "node", "args": ["/path/to/trusted-mcp-server.mjs"] },
    "remote": { "type": "http", "url": "https://example.com/mcp" }
  }
}
```

- 加载顺序：`~/.cooper/mcp.json` → 显式 `--mcp-project` 后的 `<工作区>/.cooper/mcp.json` → 可重复的 `--mcp-config <文件>`，同名服务器后者覆盖前者。
- 工作区配置默认不加载，存在时给出警告，需 `--mcp-project` 显式启用。
- 支持 `stdio`（默认）、`http`、`sse`；配置值按字面量解析，不做环境变量展开。
- 服务器工具统一视为 `execute`，输出最多 30,000 字符。连接失败会报告并继续，退出时关闭客户端与子进程。
- `/mcp` 查看连接状态与工具数量。

## 网页工具

- `web_fetch` 抓取公网 HTTP(S) 页面并提取正文，也支持所有 `text/*` 文本类型（Markdown、CSV、YAML 等）以及 JSON、XML（`application/json`、`application/xml` 与 `*+json`、`*+xml`，返回原文文本、不重序列化）。`web_search` 默认直连 Tavily 的免费免 Key 接口，返回标题、URL 和摘要。免费接口受 Tavily 的请求额度限制。
- 使用自己的 Tavily 额度时，按以下方式配置并在环境中提供密钥。

```json
{ "webSearch": { "provider": "tavily" } }
```

```bash
export TAVILY_API_KEY=...        # 可用 webSearch.apiKeyEnv 改用其他变量名
```

- 显式配置密钥模式后，密钥缺失或格式不合法会禁用搜索并给出警告。设置 `"webSearch": false` 可关闭搜索。编辑配置后在 TUI 用 `/reload` 应用。
- 两个工具都声明 `network`。默认 `ask` 每次确认出站参数，`auto` 交给 reviewer 审核，`plan` 与无头 `ask` 拒绝；命中 `net` 规则时按规则执行（allow 不再问，deny 直接拒）。 [权限模式](#权限模式)

## 相关文档

- [架构总览](docs/architecture.md) · [CLI 与配置](docs/cli.md) · [工具与权限](docs/tools-and-permissions.md)
- [模型协议与档位](docs/providers.md) · [上下文与会话](docs/context-and-sessions.md) · [扩展与联网](docs/integrations.md)
