# 使用参考

面向使用者的完整参考：命令行参数、交互命令、配置文件、权限模式与扩展接入。实现方式与设计约束见 [源码与设计](docs/README.md)，产品介绍见 [README](README.md)。

## 运行

### Windows x64 原生试装

运行对应版本的 `CooperSetup-<版本>-windows-x64.exe`。安装使用当前 Windows 账户。完成后打开新的终端，用 `cooper --version` 检查版本，再运行 `cooper`。

重跑安装包可以修复安装文件和用户 `PATH`。如果 Cooper CLI 正在运行，先退出相应实例。卸载入口在 Windows「已安装的应用」里的 **Cooper CLI**，重装后仍可使用 `~/.cooper` 下的配置和会话。

### Linux 原生安装

Linux x64 / arm64 上一行安装（安装脚本、运行时 tarball、launcher 与 `SHA256SUMS` 随每个 GitHub Release 发布）：

```bash
curl -fsSL https://github.com/CooperIntelligence/cooper/releases/latest/download/install.sh | sh
```

安装到 `~/.local/share/cooper`（`--install-root` 可覆盖），并在 `~/.local/bin/cooper` 放软链，打开新终端后 `cooper --version` 即可用。脚本需要 `curl`（或 `wget`）、`tar`、`sha256sum` 与 `flock`（util-linux）；下载后对照同一 Release 的 `SHA256SUMS` 校验，资产缺失或校验不匹配会拒绝安装，不留半装状态。

重跑安装脚本会修复安装文件，`--version <版本>` 可安装并激活指定版本；如果 Cooper CLI 正在运行，安装会因运行锁立即报占用，先退出再重试。`cooper rollback` 回滚到上一个本地版本。卸载删除安装根与 `~/.local/bin/cooper` 软链即可，配置和会话仍在 `~/.cooper`。

### npm 与源码运行

需要 Node.js 22.12.0 或更高版本。

```bash
npm install
npm run dev                # 从源码启动 TUI
npm run dev -- <参数>       # 带参数运行
npm run build              # 打包到 apps/cli/dist/cooper.mjs（bin 名 cooper）
```

考试机考生镜像使用预构建的 Linux 运行时 tarball，不在镜像内构建 Cooper；产物布局、镜像安装和 sandbox 权限见 [考生镜像](docs/exam-image.md)。

### Linux 沙箱

Linux 上经批准的 shell 命令通过 `bubblewrap` 直接执行；各模式的差别在授权，不在沙箱。沙箱默认只读暴露系统工具、当前 shell/运行时目录，以及 `~/.local/bin`、`~/.cargo/bin`、`~/.rustup`、fnm/nvm/Volta/Bun/Deno/pnpm/Go 等已知用户级工具目录；`HOME` 与 `XDG_*` 指向按工作区固定、跨命令持久的沙箱主目录 `~/.cooper/projects/<workspace-key>/sandbox/home`，缓存、下载和配置不会随命令结束丢失，也不会被逼着写进项目；这是唯一进入沙箱的 Cooper 状态子目录，只 bind `sandbox/home` 叶子，配置与会话不可达；`TMPDIR` 仍是每条命令的私有临时目录。HOME 里的包管理器配置会影响后续命令，与工作区可写同类，不产生额外授权。工作区里的 `.git` 可读写，但 `.git/hooks` 与 `.git/config` 以只读方式挂载。源码构建只需要 Rust 和发行版的 `bubblewrap`。运行 `npm run build:linux-sandbox` 后，CLI 和 Desktop 开发入口会使用构建出的助手。`/status` 会探测 `bwrap` 是否可用。
助手必须位于可写的工作区之外。从 Cooper 源码启动时，可选择另一个项目作为工作区，例如 `npm run dev -- --cwd /home/alice/projects/example`；若要以仓库自身作为工作区，请把 `COOPER_LINUX_RUNTIME_DIR` 指向工作区之外的运行时目录。

默认 shell 禁止出站。需要联网的命令在运行时经过宿主机代理，代理看到真实目标后按 `net` 规则和当前模式处理：Ask / Accept edits 弹一张网络卡，可只允许本次或允许此项目；Auto 交给 reviewer；Plan 拒绝；无头默认拒绝。允许过的 host 按工作区真实路径记在用户级 `~/.cooper/network-grants.json`；在 TUI 里用 `/network` 查看，`/network revoke <host>` 撤销。不需要预先编辑配置。

沙箱本身没有直接网络：命令在私有 network namespace 中运行，只通过 bind mount 的 Unix socket 连到宿主机代理；代理复用宿主 `HTTP(S)_PROXY`，代理凭据不进入沙箱。HTTP CONNECT 覆盖 npm、pip、uv、git、cargo 等常见包管理器；不认代理变量的非 HTTP 协议（例如部分数据库驱动）暂不支持，后续再补 SOCKS5。

旧的 `linuxNetworkWorkspaces` 仍会读取，等价于该工作区完全放行，不再需要新配置使用它。助手或 `bwrap` 缺失时，shell 返回启动错误。

需要让 uv、cargo、npm 等工具复用宿主缓存或配置时，只在用户级 `~/.cooper/config.json` 中显式开放目录；工作区配置不能扩大沙箱：

```json
{
  "shellSandbox": {
    "readOnly": ["/home/alice/.cargo"],
    "readWrite": ["/home/alice/.cache/uv", "/home/alice/.local/share/uv"],
    "env": {
      "UV_CACHE_DIR": "/home/alice/.cache/uv",
      "UV_PYTHON_INSTALL_DIR": "/home/alice/.local/share/uv/python"
    }
  }
}
```

路径必须是绝对路径；`readOnly` 目录必须已存在，`readWrite` 目录会在首次执行时创建。`shellSandbox.env` 不能覆盖 `PATH`、`HOME`、`TMPDIR` 或 `XDG_*` 等隔离变量。

需要 GPU 时在同一个对象里设置 `"gpu": true`。助手会把 WSL2 的 `/dev/dxg`（或原生 Linux 的 `/dev/nvidia*`、`/dev/dri/*`）和驱动库传进沙箱。GPU 设备会扩大内核驱动攻击面，只在任务确实需要时开启。

## 命令行参数

| 参数 | 行为 |
| --- | --- |
| `-p` / `--print [文本]` | 显式启动无头单次请求，省略文本或写 `-` 时从 stdin 读取 |
| `--output-format <格式>` | 无头 stdout：`text`（默认，只有回答）、`json`（一条最终结果）、`stream-json`（逐行运行账本） |
| `--json` | `--output-format json` 的简写 |
| `--metrics-out <文件>` | 把运行账本写成 JSONL（可与任意 stdout 格式同时使用） |
| `update [--check]` | 更新命令，当前构建会提示在线更新尚未接入 |
| `rollback` | 通过原生 launcher 激活上一个本地安装版本 |
| `-m` / `--mode <模式>` | 启动模式：`plan`、`ask`、`acceptEdits`、`auto` |
| `-C` / `--cwd <目录>` | 工作区目录，默认启动目录 |
| `-r` / `--resume <id>` | 继续已保存的会话；接受完整 id 或唯一前缀 |
| `--sessions` | 列出当前工作区的会话后退出 |
| `--no-session` | 本次不写会话文件 |
| `--tier <档位>` | 选择 `sera`、`cher`、`thr`（覆盖会话保存的档位） |
| `--mcp-project` | 允许加载 `<工作区>/.cooper/mcp.json` |
| `--mcp-config <文件>` | 追加一份 MCP 配置，可重复传入 |
| `--allow <glob>` | 本次运行允许匹配的工作区文件写入，可重复 |
| `--allow-exec <模式>` | 本次运行允许匹配的命令段，可重复 |
| `--allow-network` | 本次无头运行允许公开网络 |
| `--allow-host <host>` | 本次运行允许一个网络 host，可重复 |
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
- 无头模式没有审批者：读取默认允许；`plan` 在规则之前就拒绝写、命令、网络与 MCP（`--allow` 也不能放宽它）；`ask` 对需要审批的动作一律拒绝，除非规则或 `--allow` / `--allow-exec` / `--allow-host` / `--allow-network` 放行；`acceptEdits` 自动接受工作区文件写入，命令、网络与 MCP 仍需规则；`--mode auto` 让 reviewer 审核 `ask`，拿不准同样拒绝。所有平台行为一致。
- 配置缺少必填字段时无头启动直接报错，不进入首次引导。
- 提示里写 `/skill <name> [请求]` 可以在本次请求中启用一个 Skill。

## 交互界面

- 终端中输入 `/` 浏览命令，方向键选择，Tab 补全，Enter 执行，Esc 关闭候选。
- Desktop 的候选菜单中，方向键选择，Enter 或 Tab 确认补全。随后用已配置的发送键执行命令。
- 审批面板：`←` / `→` 翻页查看差异或命令；支持数字快捷键和方向键选择。快捷键只在归一化后为单个数字时触发（含全角数字），多字符输入不触发；没有对粘贴或 IME 做专门过滤。面板刚打开时没有选中项，单独按 Enter 不会触发批准。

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
| `/sera`、`/cher`、`/thr` | 切换模型档位 |
| `/status` | 查看生效配置、来源与上下文占用 |
| `/metrics` | 查看本进程最近一次 run 的 token、缓存、延迟、工具与审批汇总 |
| `/config [设置项]` | 打开配置编辑器：Enter 编辑，Ctrl+S 保存并应用，Esc 先退出编辑态、再按一次关闭编辑器 |
| `/reload` | 重新读取外部修改过的 `config.json` |
| `/tools`、`/mcp`、`/skills` | 查看工具与能力、MCP 状态、已发现的 Skill |
| `/skill <name> [请求]` | 为本轮选择一个 Skill |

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
- `auto` 的 reviewer 是一次独立模型调用：它只看这次动作、资源、预览、摘要，加上最近几条用户消息、最近工具调用的名称与参数（有长度上限），以及工作区、隔离和网络边界；它不能推翻 `deny`、floor 或上限，拿不准就是拒绝，不会把问题退回给你。审查模型由 `reviewModel` 指定，缺省等于当前对话模型。
- 规则分三层：用户 `~/.cooper/config.json` 的 `permissions`（allow/ask/deny）、工作区 `.cooper/permissions.local.json`（只能 ask/deny，allow 会被丢弃并警告）、工作区 `.cooper/permissions.json`（只能 ask/deny，allow 会被丢弃并警告）。合并顺序是用户 → 本地 → 项目，最后匹配赢；放行只能来自用户层。TUI 与 headless 在启动时读取规则，desktop 在每轮开始前读取；规则文件写错会让启动（或 desktop 的该轮运行）失败。本地层放在工作区里，只适合本机手写调整，不要随仓库提交。
- 模式不作为可恢复状态保存，也不会随 `--resume` 恢复；会话里只有给模型看的 `<cooper-runtime>` 通知文本，启动时不会据此选择模式。启动顺序是 `--mode` > `config.json` 的 `mode` > `ask`；`auto` 只能通过 `--mode auto` 或界面显式选择。配置默认只接受 `plan`、`ask`、`acceptEdits`。
- Linux 的 shell 沙箱不改变规则与审批的判断，只决定“批准之后命令在哪里跑”。例外是宿主要求沙箱而沙箱不可用：命令会在审批前被直接拒绝，不会退回宿主；Linux 上的文件写入还会在批准后校验沙箱项目根，校验失败同样拒绝。Auto 与沙箱无关，所有平台都可用。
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
| `mode` | `plan`、`ask` 或 `acceptEdits`，默认 `ask` |
| `context.window` | 按模型窗口表推断，未知模型按 200,000 tokens |
| `context.reserveOutputTokens` | 16,384 |
| `context.compact` | `true` |
| `context.summaryModel` | 使用主模型 |
| `shell` | Windows 安装包自带 PowerShell 7，源码和 npm 入口默认使用系统 Windows PowerShell。Linux 默认 Bash，macOS 默认 zsh |
| `webSearch` | 默认使用 Tavily 免费免 Key 搜索，设为 `false` 可关闭 |

- 首次在交互界面启动且缺少必填字段时进入引导：选择协议、模型 ID（必填）、可选的上下文窗口、服务地址与密钥，再用该配置请求一次模型列表（10 秒超时）验证连接；验证失败可重试、修改或跳过，放弃则退出并提示手工写入。无头或重定向启动不会进入引导，直接报错。
- 编辑器可改四个连接字段、`maxOutputTokens`、`showReasoning`、`mode` 和四个 `context.*`。在 Linux 和 macOS 上也可编辑 `shell`。`webSearch`、`defaultTier`、`modelTiers` 只能手改文件后用 `/reload` 应用。
- 未知字段、疑似密钥的其他字段、旧的 `env` 对象、`mode: "auto"` 都只是警告并忽略；JSON 语法错误或类型不匹配是硬错误，不会静默改变行为。
- `/config` 保存时先写同目录临时文件（POSIX 上权限 `0600`）再替换，并检查保存期间是否被外部修改；`/reload` 应用外部编辑，校验失败时继续使用已生效的配置。
- 旧配置可以把 `env` 中的 `COOPER_BASE_URL`、`COOPER_API_KEY` 移到顶层 `baseURL`、`apiKey`，然后删除 `env`。

在 Linux 和 macOS 上，命令解释器可以通过 `shell` 设置覆盖。

```json
{ "shell": { "kind": "pwsh" } }
```

可选解释器为 `pwsh`、`sh`、`bash` 或 `zsh`。`shell.executable` 接受绝对路径。Windows 安装包使用随包 PowerShell 7。没有随包 PowerShell 的 Windows 入口也接受 `shell` 设置，包括 `powershell` 和 `cmd`。

## 模型档位（实验性）

三个档位共用顶层 `protocol`、`baseURL`、`apiKey`：

```json
{
  "model": "fallback-model-id",
  "context": { "window": 256000 },
  "defaultTier": "cher",
  "modelTiers": {
    "sera": { "model": "large-model-id", "reasoningEffort": "high" },
    "cher": { "model": "balanced-model-id", "displayName": "Balanced", "maxOutputTokens": 16384 },
    "thr": { "model": "fast-model-id", "contextWindow": 256000 }
  }
}
```

- 每档字段：`model`（必填）、`displayName`、`reasoningEffort`、`contextWindow`、`maxOutputTokens`。
- 配置了档位时，每档与兜底模型的有效窗口至少 256,000 tokens，`maxOutputTokens` 必须小于窗口。传入 `--tier` 即使没有配置任何档位也会启用同一套校验（此时用顶层模型充当该档位），窗口不足会直接启动失败。
- 启动按 `--tier`、会话保存的档位、`defaultTier` 选择；配置了档位而未指定时默认 `cher`。
- TUI 切换时先按目标模型估算输入，预算不足会显示估算与上限，确认并压缩成功后才提交；无头恢复遇到预算不足会报告原因并退出。

## 会话

- 会话保存在 `~/.cooper/projects/<工作区标识>/sessions/<id>.jsonl`，默认对 TUI 和无头运行都生效。
- `--sessions` 或 `/sessions` 列出当前工作区的会话；`--resume <id>` / `/resume <id>` 继续；`--no-session` 关闭本次持久化。
- `/clear` 开启新对话，原会话文件保留。
- 展示用推理和进程内授权不写入会话文件。

## 工具

| 工具 | 能力 |
| --- | --- |
| `list_dir`、`read`、`grep` | `read` |
| `load_skill`、`mcp_list_resources`、`mcp_list_resource_templates`、`mcp_read_resource` | `read` |
| `write`、`edit` | `write` |
| `git` | `execute`（`git.read` / `git.write` / `git.net` / `git.hooks`） |
| `shell` | `execute` |
| MCP 服务器暴露的工具（`mcp__<server>__<tool>`） | `execute` |
| `web_fetch`、`web_search` | `network` |

`/tools` 可以随时查看当前生效的工具与能力。文件工具校验工作区边界。命令从工作区内启动。Linux 通过 `bubblewrap` 限制 shell 的访问范围。受信任的 MCP 服务器使用其自身的进程或远端环境执行。

`git` 工具使用结构化操作，不经过 shell：`status`、`diff`、`log` 是 `git.read`；`add`、`commit`、`init` 是 `git.write`；`hook_install` 是 `git.hooks`。安装 hook 时把仓库里的 `.githooks/pre-commit` 通过 `core.hooksPath` 注册，不写 `.git/hooks`；这个动作必须人工批准。

`shell` 的每次调用都需要 `description`。模型用一句话说明命令的目的和主要影响，复合命令应概括重要步骤。审批面板同时显示这句说明和实际命令。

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

- `web_fetch` 抓取公网 HTTP(S) 页面并提取正文。`web_search` 默认直连 Tavily 的免费免 Key 接口，返回标题、URL 和摘要。免费接口受 Tavily 的请求额度限制。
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
