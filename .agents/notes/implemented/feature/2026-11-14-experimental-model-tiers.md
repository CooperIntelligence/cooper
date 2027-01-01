# Agent Note: Experimental Model Tiers

Status: implemented

## Problem

同一供应商可以提供多个模型，也可以为一个模型提供多档推理强度。原先 Cooper 只有一套模型参数。用户在对话中切换预算需要修改配置，旧会话 header 也只能记录创建时使用的模型。

## Decision

同一供应商连接上的模型档位最初设计为 `sera`/`cher`/`thr` 三档；当前实现已按 [Two-Tier Model Selection](../architecture/2026-12-31-two-tier-model-selection.md) 收敛为两档 `fast`（日常便宜档，未指定 `defaultTier` 时的默认档）与 `pro`（攻坚档）。档位共享协议、地址和 API key，各自可配模型 ID、显示名、推理强度、窗口与输出上限。顶层 `model` 始终必填。未配置对应档位定义时回退顶层模型并在界面标明 fallback。本 Note 保留仍然有效的切档预算检查、确认压缩、checkpoint 提交与续传边界决策；档位命名、默认档、窗口下限与命令以 `two-tier-model-selection` Note 为准（部分取代，交叉链接）。

### 选择与配置

显式 `--tier` 优先于保存的档位，其次是 `defaultTier` 和默认档（现为 `fast`，原 `cher` 默认值已退役）。没有配置任何档位时直接使用顶层模型。总窗口扣除有效输出预留，再应用现有安全阈值；输出上限显式大于默认预留时仍要为它保留空间。原先 256,000 tokens 的档位窗口硬下限已随两档重构移除，详见 [Two-Tier Model Selection](../architecture/2026-12-31-two-tier-model-selection.md)。 [档位配置与协议字段](../../../../docs/providers.md#实验性模型档位)

TUI 与 Desktop 空闲时可用 `/fast`、`/pro` 切换（旧 `/sera`、`/cher`、`/thr` 已废弃，手动输入返回迁移提示而不改模型）；Desktop 提供输入框旁的档位下拉（只列已配置的 `fast`/`pro` 项，未配置档位时显示普通模型文本）。重载配置会按当前档位重新解析；若当前处于旧会话恢复出的历史快照档位，重载配置保留该快照直至用户显式切档。Desktop 的模型设置弹窗显示当前生效模型：在命名档位生效时修改 Model ID 会更新 `modelTiers.<tier>.model`（保留其他档位字段和顶层 `model`），在未启用档位时修改顶层 `model`。通过 `/clear` 开启新会话时，按当前配置重新选择默认档位。请求字段由对应适配器生成；主对话请求使用档位配置的 `reasoningEffort` 与 `maxOutputTokens`，而压缩摘要请求与 Auto reviewer 请求自两档批次起统一使用显式辅助请求参数（`purpose: "summary" | "review"`、默认低 effort 与明确的输出 token 上限，不再继承主档位高 effort 或退回 64K/无上限预算），跨厂商辅助模型配置见 [Auxiliary Task Model Routing](../architecture/2026-12-31-auxiliary-task-model-routing.md)。兼容端点的服务能力由端点校验，错误显示档位、模型和请求参数。 [配置重载](2026-11-12-reload-user-config.md) · [单一供应商配置](../architecture/2026-11-11-single-provider-configuration-source.md) · [Provider routes 提案](../../proposed/architecture/2026-11-13-provider-routes-key-the-llm-adapter.md)

### 有效历史与缩窗

切换前按目标适配器实际会重放的输入估算预算。已有历史能装入目标窗口时直接应用。超限时 TUI 和 Desktop 都向用户显示估算与目标上限并询问确认压缩（TUI 用面板确认，Desktop 由主进程弹原生确认框，取消按钮或非确认回调默认视为不压缩）。取消时保留原对话、原模型与草稿，不改写 `config.json`；用户确认后压缩副本并持久化成功才提交新档位/模型。压缩使用历史副本，保留最近的可见消息组及工具调用和结果配对。持久会话在确认、预算校验和追加式 checkpoint 写入成功后才应用新档位。关闭持久化时，在内存中同时应用档位和有效历史。取消、压缩停用或压缩后仍超限时，原档位和有效历史仍可用。恢复与重载涉及档位历史的变更时同样检查目标预算。Headless 在发送请求和追加会话记录前报告超限。

直接切档追加 `model-selection` 记录，压缩切档使用包含有效历史和选择的同一条 checkpoint。Desktop 在切档/改模型（`setModelTier`/`saveConnection`）时若未压缩立即写 `model-selection`、若压缩则写含选择的 `model-switch` checkpoint；此外每次 `send` 和 `continueTurn` 也写入当前 `modelSelection`（若已启用档位或存在模型选择快照）。Desktop 恢复会话超预算同样先弹原生确认框，确认后压缩并写 `model-switch` checkpoint 才打开目标会话，取消则留在原对话。持久化写入格式自 `2026-12-31` 起为 `tier: null` 加可选 `tierId`（内存 `tier` 为任意非空标签时写 `tierId`，含旧档名与未来未知标签；仅基础模型 `tier: null` 省略 `tierId`）以兼容旧二进制读取器并保证多次持久化后标签不丢失，读取时按 `tierId ?? tier` 还原；内存 `saved.modelSelection.tier` 用于恢复档位或快照。选择中的 `tier: null` 表示使用顶层模型（仅旧会话缺少整条选择记录时才按启动默认值解析）。恢复命名档位时以当前配置解析对应 entry；若保存的是旧档名或缺失档位定义且提供了 `saved` 快照，则用保存的模型与预算快照恢复而非回退到无关模型。请求模型或预算发生变化时，宿主显示该变化。会话保存模型选择和预算，API key 留在用户配置中。 [会话记录与恢复](../../../../docs/context-and-sessions.md#持久化与恢复)

### 请求前缀与续传

切档状态由宿主显示。显示名称只用于界面，协议续传身份使用实际请求模型 ID。已有历史适合目标预算时，保留原消息、系统提示和工具定义。适配器只重放与当前协议、端点、请求模型和锚点匹配的 continuation。恢复相同档位可保留复用前缀的条件，命中仍由供应商缓存决定。 [现有续传约定](../architecture/2026-11-12-reasoning-continuation-replay.md)

## Alternatives considered

**自动选择任意已配置档位。** 可减少兜底使用，但增删档位可能意外改变请求模型和代价。固定默认规则让选择可预测。

**仅改变模型的推理强度。** 可复用同一模型，但不覆盖用户需要另一个模型 ID、上下文或生成预算的场景。

**每档独立连接。** 能跨服务切换，也会改变对话数据的接收方。这个实验以同一连接上的模型选择为范围。

**恢复时重新选启动默认档。** 实现较少，但容易将已有对话发送到另一个模型并失去已有前缀的复用机会。

## Consequences

用户可以在同一会话中调整模型与预算。压缩后切回较大窗口继续使用已经压缩的有效历史。恢复时更改档位定义会改变实际请求参数。供应商模型的强度和输出支持仍取决于部署和服务规格。

## Verification

[档位测试](../../../../apps/cli/test/model-tiers.test.tsx)覆盖两档默认与回退、窗口与输出上限校验、三个协议的主对话/辅助参数、新旧 `ModelSelection` 序列化兼容与快照恢复、超预算切档确认与取消、无法缩窗时保留末尾可见组、无头超限保持会话文件，以及中断后恢复最后一份完整档位和有效历史。测试通过模拟端点检查请求字段。[Desktop 运行时测试](../../../../apps/desktop/test/runtime.test.ts) 另覆盖 `modelSelection` 落盘与默认档变更后恢复原档、档位下拉与 `/fast`/`/pro` 切换、档位模型编辑不改顶层 `model`、超预算切档与恢复在取消时不改模型/配置/当前对话，确认后压缩成 `model-switch` checkpoint 并继续对话；[连接测试](../../../../apps/desktop/test/connection.test.ts) 覆盖 tier 级 Model ID 与顶层 Model ID 编辑分流。

## Related

三档命名、`cher` 默认档、256K 窗口下限、`/sera` `/cher` `/thr` 命令、`base` 下拉项与旧 `tier` 枚举直写已由 [Two-Tier Model Selection](../architecture/2026-12-31-two-tier-model-selection.md)（implemented）部分取代并交叉链接。跨厂商辅助任务模型路由已由 [Cross-provider auxiliary task model routing](../architecture/2026-12-31-auxiliary-task-model-routing.md)（implemented）落地，主对话请求与辅助请求参数隔离、摘要槽位解析与摘要模型分账 `model` 字段以该 Note 为准。

设置界面从「只能切档与改当前档位 `model`」扩展为可定义/编辑档位结构的提案见 [配置体验与统一设置目录](../../proposed/feature/2026-12-31-config-experience-and-settings-catalog.md)（`proposed`），落地前本 Note 与上述 two-tier Note 的 UI 现状仍以代码为准。
