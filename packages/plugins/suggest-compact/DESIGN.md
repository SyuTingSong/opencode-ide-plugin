# Suggest Compact：需求与设计

语义驱动的上下文压缩：模型在逻辑边界提出压缩建议，由确定性的门控决定引擎是否真正压缩。

状态：已随 `dev` 发布（`804125cfe0` 引入 `experimental.step.before` hook 与本插件，`3acd2d2cc3` 加固门控）。本文保留代码本身不解释的需求、触发点取舍与已知代价。

## 1. 背景与痛点

当前自动压缩（`packages/core/src/session/runner/llm.ts`、`packages/core/src/session/compaction.ts`）完全由 token 阈值驱动（`measured + estimated >= ceiling`，保留 15% 窗口且至少 16k）。这带来两个失败场景：

1. **缺乏任务语义**。阈值调低会在复杂推理或代码修改做到一半时生硬打断；默认阈值在 1M 窗口下要到约 850k 才触发，话题切换或阶段完成后仍长期携带大量无用历史。
2. **长链路 subagent 成本膨胀与注意力退化**。subagent 跑 100+ steps、上下文线性膨胀到 900k+ 却从未压缩。单次 prompt cache read 便宜，但累积读取量可达约 40M–50M tokens；同时很多模型在超大上下文中注意力涣散，指令遵循与修改准确率明显下降。

## 2. 目标

1. **语义主动触发**：模型在 `phase_complete`（一个逻辑阶段完成并已验证）或 `topic_switch`（切换到无关新话题）时提出压缩建议，并附带聚焦线索：完成了什么、下一步做什么、必须保留什么。
2. **两段式解耦、无工具竞态**：工具调用只做语义声明与建议登记；门控裁决与压缩执行统一收敛到下一个安全 step 边界，即本步所有工具 settle 之后。
3. **严格门控防误触**：触发位置、token 双门槛、step 冷却、并发工具完整性、剩余步数保护、主/子会话差异化配置，共同避免过早、过频或收尾时压缩。
4. **Prompt cache 友好**：工具定义与系统引导词保持静态，压缩聚焦指令只追加在消息尾部。
5. **通用引擎扩展**：引擎只新增一个生命周期 hook（`experimental.step.before`），不感知任何压缩策略。

## 3. 非目标

- 不做单次 `keep` 覆写，仍沿用 `compaction.keep.tokens`（默认 15k）。
- 不扩展 `SessionEvent.Compaction.reason`，插件触发的压缩仍记为 `"manual"`。
- 不给 `SessionStep` 加 `endsTurn` 标记；首期依靠工具 schema 与静态引导压制收尾误调。

## 4. 总体架构

对模型而言两段等价："在工具内立刻压缩"与"在下一步开头边界压缩"产生的下一次请求相同——都是清爽的 checkpoint 加上新的工作。

1. Step N：模型调用 `suggest_compaction(kind, completed, next_work, preserve)`。工具登记 pending proposal（会话、assistant 消息、tool call、入参）并返回中性确认，绝不在 step 中途改动历史。
2. Step N 屏障：`advanceToStep()` 等待本步所有并发工具 settle 并落库。
3. Step N+1 边界：先 `prepareContext()`，再触发 `experimental.step.before`（每个逻辑 step 最多一次），插件执行门控。
4. 放行：插件调用 `ctx.session.compact({ sessionID, delivery: "steer" })`。紧随其后的 `inbox.promote()` 检测到 steered compaction 并返回 `undefined`，外层循环先消费压缩，再重新 promote 待发送消息、重载上下文，然后才发出 LLM 请求。
5. 驳回：按需清除或保留建议（退避），step 正常继续。

没有后续工作、也没有待处理输入时进入 `BetweenTurns`/idle，在 hook 之前就返回，因此已结束的回合永远不会触发压缩。

## 5. 引擎 hook：`experimental.step.before`

命名与已有的 `experimental.idle` 对称；类型定义见 `packages/plugin/src/effect/session.ts` 与 `packages/plugin/src/promise/session.ts`。

触发位置：`packages/core/src/session/runner/llm.ts` 的 `advanceToStep()` 内，`prepareContext(sessionID)` 之后、`inbox.promote(...)` 之前，用 per-step 的 `stepBeforeRan` 去重，并用 `hooks.has("session", "experimental.step.before")` 短路（未注册时零额外 model resolve 开销）。

为什么选这个点：

1. **复用现有控制流**。hook 内入队的 steered compaction 会被 `if (promoted === undefined) return undefined` 接住，循环先压缩，不会晚一拍或漏跑。
2. **绝不吞用户消息**。hook 在 promote 之前运行，压缩先作用于旧历史，新的用户消息或 mid-turn steer 随后原样 promote 到新 checkpoint 之后，既不丢消息，也不会触发 `Fresh` 空队列的误退出。
3. **零收尾误触发**。`BetweenTurns` 且无待处理输入时，早于此点就已返回。
4. **重试不重复触发**。网络 `Retry`、媒体裁剪、签名修复都在 `runStep()` 内循环，不会重入 `advanceToStep()`。
5. **防死循环**。即使插件无条件调用 `compact()`，`stepBeforeRan` 也保证每个逻辑 step 只执行一次。
6. **零常规开销**。未注册 hook 时 `hooks.has` 直接跳过。

Hook 载荷：

```ts
export interface SessionStepBefore {
  readonly sessionID: Session.ID
  readonly agent: Agent.ID
  readonly model: Model.Ref
  /** 1-based step number within the current turn. */
  readonly step: number
  /** Agent step allowance when configured. */
  readonly maxSteps?: number
  /** True when continuing an active turn after tool calls; false when starting a fresh turn. */
  readonly continuing: boolean
}
```

改动文件：两个插件 API 形态的 hook 类型、`advanceToStep()` 的触发点、插件 README、`packages/core/test/session-runner.test.ts`。不涉及公开 Protocol / HTTP API，无需重新生成 SDK。

## 6. 插件设计

### 6.1 工具

通过 `ctx.tool.transform` 注册 `suggest_compaction`，带 `options: { codemode: false }`，使其在 Code Mode 下仍是一等工具，而不是藏进 MCP 目录。

| 字段        | 含义                                                 |
| :---------- | :--------------------------------------------------- |
| `kind`      | `phase_complete` 或 `topic_switch`                   |
| `completed` | 已完成阶段或旧话题的简短总结                         |
| `next_work` | 具体的后续工作；任务已完成、准备最终答复时禁止填写   |
| `preserve`  | 可选，最多 10 条必须保留的文件路径、决策、符号或约束 |

工具会做一次廉价预检（已明显低于硬门槛，或处于退避期），两种结果都返回中性文本，因此后续驳回不会被模型理解为"已经压缩过"。被接受的建议同时留在内存并镜像到插件 storage，重启不丢。

### 6.2 系统引导

`ctx.session.hook("context", ...)` 只在工具存在时向 `event.system[0]` 追加一段纯静态说明。它不携带 token 数或步数，也不按阈值动态增删工具，因此常规 step 的 prompt cache 命中率保持 100%。

### 6.3 门控

全部满足才放行 `ctx.session.compact({ sessionID, delivery: "steer" })`：

|  #  | 门控项         | 判定                                                                                                                                                        | 默认值                                                                       |
| :-: | :------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------- |
|  1  | 存在待决建议   | 未过期、未消费                                                                                                                                              | 必须                                                                         |
|  2  | 并发工具完整性 | 提出建议的 assistant 消息内没有失败工具（含 `status !== "completed"`，以及 `shell` 在 `metadata` 中报告的非零 `exit`、`signal`、`timeout` 或 `killed`；转后台运行的 `status: "running"` 不算失败）。允许同 step 并发其他工具，但聚焦注入会自动降级 | 全部成功（允许并发）                                                         |
|  3  | Token 双门槛   | `tokens >= min(minTokens, floor(window * minRatio))`，tokens = input + cache read + cache write（与内核 `promptTokens` 口径一致，排除 output 与 reasoning） | subagent `min(140k, 25%)`、主会话 `min(200k, 30%)`、话题切换 `min(60k, 10%)` |
|  4  | Step 冷却期    | 活跃 epoch 内非错误 assistant 消息条数 `>= cooldownSteps`                                                                                                   | subagent `8`、主会话 `6`、话题切换 `3`                                       |
|  5  | 拒绝退避期     | 距上次驳回至少 `rejectBackoffSteps` 步                                                                                                                      | `3`                                                                          |
|  6  | 剩余步数保护   | 设置 `maxSteps` 时 `maxSteps - step >= minRemainingSteps`                                                                                                   | `2`                                                                          |
|  7  | 防重复压缩     | 最后一条消息不是 compaction                                                                                                                                 | 必须                                                                         |

阈值读取的是最近一条与当前 model + agent 匹配的 assistant 计量；在出现这样的计量之前恒为 0（低于所有门槛），因此新会话或切换模型后不会误放行。`window` 在两者都存在时取 `min(limit.input, limit.context)`。双门槛正是为了让一套配置同时适配 1M 窗口（不至于太晚）与 128k 窗口（不至于过高）。冷却期从活跃 epoch 重算，重启后依然准确，也天然包含 `/compact` 与自动压缩。

热状态来自 `ctx.event.subscribe`（`session.step.ended`、`session.compaction.ended`、`session.compaction.failed`、`session.execution.{succeeded,failed,interrupted}`、`session.deleted`）。权威回退（`ctx.session.context`、`ctx.session.get` 读 `parentID`、`ctx.model.list` 读 `model.limit`）只在确实存在待决建议时才拉取，空闲 step 零成本。

### 6.5 可观测性与结构化日志

插件采用 `@opencode/plugin/effect`（零内核侵入），所有日志直接通过 Effect `Logger` 写入 OpenCode 统一日志文件（`opencode*.log`，标准 logfmt 格式，受 `OPENCODE_LOG_LEVEL` 与 `OPENCODE_PRINT_LOGS=1` 控制）。常规无建议 step 零日志输出，默认不记录 `completed`/`next_work`/`preserve` 原文。

所有日志统一带 `plugin=opencode.suggest-compact` 与 `sessionID`：

| 事件 (`message`)                       | 级别   | 含义与关键字段                                                                                                                                                                                                                                                                                                                               |
| :------------------------------------- | :----- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `suggest_compact.proposed`             | `INFO` | 工具通过预检并登记建议（`kind`、`preserveCount`、`toolCallID`）                                                                                                                                                                                                                                                                              |
| `suggest_compact.precheck_skipped`     | `INFO` | 工具执行期预检跳过（`reason=cooldown\|backoff`、`projectedSteps`、阈值步数）                                                                                                                                                                                                                                                                 |
| `suggest_compact.gate_rejected`        | `INFO` | 门控驳回（`reason`、`detail`、`profile`、`isSubagent`、`model`、`agent`、`completedSteps`、`cooldownSteps`，以及对应数值现场如 `currentTokens`/`threshold`/`window`、`step`/`maxSteps`、`failedTools`）。无匹配计量单独记为 `no_matching_measurement`，`stale_proposal` 细分 `not_in_epoch`/`assistant_error`/`superseded` |
| `suggest_compact.gate_allowed`         | `INFO` | 门控放行且 `session.compact` 入队成功（`profile`、`focusMode`、存在并发工具时的 `concurrentTools`、`currentTokens`、`threshold`、`window`、`completedSteps`、`step`） |
| `suggest_compact.compaction_ended`     | `INFO` | 本插件触发的压缩完成（`tokensBefore`、`summaryChars`、`compactionTokens`、`compactionCost`）                                                                                                                                                                                                                                                 |
| `suggest_compact.compaction_post_step` | `INFO` | 压缩后首个 `session.step.ended` 实测上下文（`tokensBefore`、`tokensAfter`；当 `tokensAfter > 0` 时计算 `tokensSaved` 与 `compressionRatio`）                                                                                                                                                                                                 |
| `suggest_compact.compaction_failed`    | `WARN` | 本插件触发的压缩失败（`tokensBefore`、`errorType`、`errorMessage`）                                                                                                                                                                                                                                                                          |
| `suggest_compact.proposal_untriggered` | `INFO` | 回合结束/失败/中断时仍有未消费的待决建议（`outcome`）                                                                                                                                                                                                                                                                                        |
| `suggest_compact.error`                | `WARN` | `hydrate` / `storage_set` / `storage_remove` / `gate_fetch` / `compact_admit` / `event_stream` 异常                                                                                                                                                                                                                                          |

排查单个会话：

```sh
rg 'plugin=opencode\.suggest-compact.*sessionID=<id>' ~/.local/share/opencode/log/opencode*.log
```

### 6.4 聚焦压缩

门控放行时把渲染后的聚焦指令存入 `activeCompactionFocus`（若无内容则跳过注入）。`session.hook("compaction")` 一次性消费它，向 `event.messages` 末尾追加一条简短的 `Message.user(...)`：

- **独占步骤（`focusMode = "full"`）**：
  - `phase_complete`：把已完成阶段的产物与结论收拢进摘要，`next_work` 写入 `## Next Move`，`preserve` 列出的内容必须保留。
  - `topic_switch`：把旧话题压缩到只剩必要背景，突出 `next_work` 与 `preserve`。
- **并发步骤（同 step 存在其他成功工具）**：`completed` / `next_work` 写于并发工具执行之前，注入进 `## Next Move` 会把过时叙事固化进 checkpoint，因此一律丢弃，改由摘要器直接基于落库后的真实历史归纳进度与下一步：
  - 若有 `preserve`（`focusMode = "preserve_only"`）：仅保留 `preserve` 清单（`topic_switch` 同时附带一句不含过期叙事的切换压缩提示）。
  - 若无 `preserve`：`topic_switch` 仅保留切换压缩轻提示（`focusMode = "topic_only"`）；`phase_complete` 直接跳过追加焦点消息（`focusMode = "none"`）。

`event.system` 一律不改，使压缩摘要请求与该 step 的前缀一致，命中缓存。

## 7. 边界场景

1. `[suggest_compaction, shell]` 且 `shell` 报错（包括抛出工具错误或退出码非零 / 信号终止 / 超时 / 被杀）：step 屏障落库错误输出，门控 2 驳回，模型保留完整错误继续修。
2. `[suggest_compaction, shell]` 且 `shell` 正常完成或转后台运行：step 屏障落库结果后照常压缩，同时自动丢弃过期的 `completed`/`next_work` 叙事，仅保留 `preserve`（以及 `topic_switch` 的轻提示）。
3. Step N 期间用户 steer：先压缩，再把 steer 消息 promote 到新 checkpoint 之上。
4. subagent 完成最后阶段直接收尾：进入 `BetweenTurns` → idle，不触发压缩。
5. 插件或服务重启：冷却与 token 从活跃 epoch 重算；storage 里的建议只有在其 assistant 消息仍在该 epoch 内才生效。

## 8. 已知取舍

| 取舍                     | 影响                                                              | 缓解 / 后续演进                                                                                                        |
| :----------------------- | :---------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------- |
| 无单次 `keep` 覆写       | `topic_switch` 时仍会按全局配置在 `<recent-context>` 保留最近消息 | 用聚焦指令引导摘要忽略旧话题；若残留明显，再给 `Session.compact` 加可选 `keep`                                         |
| `reason` 仍为 `"manual"` | 插件压缩与用户 `/compact` 在 TUI 历史里无法区分                   | 插件通过 `opencode*.log` 结构化日志区分并记录完整漏斗与前后 token 收益；若 TUI 需要原生区分，再扩展 compaction payload |
| 模型可能在收尾时误调工具 | 工具调用令 `needsContinuation` 为真，多跑一次收尾 step            | 必填 `next_work` + 系统引导；若仍偶发，给引擎补充非延续工具标记                                                        |

## 9. 验证

引擎（`packages/core/test/session-runner.test.ts`）：hook 字段准确性；hook 内 steered compaction 在该 step 请求发出前完成；fresh 与 steered 两种情况下都不吞 prompt；`BetweenTurns`/idle 与 step 内重试不触发；hook 每步最多执行一次（即使无条件压缩）。

插件（`packages/plugins/suggest-compact/test/suggest-compact.test.ts`）：门控矩阵（token 下限、1M 与 128k 的窗口比例、冷却、退避、剩余步数、主/子会话 profile）、并发工具与失败场景、缓存纪律（不改 `system`，聚焦消息只追加尾部）。

端到端：在 50–100+ steps 的多阶段 subagent 任务上对比开关插件前后的上下文峰值、平均每步 prompt token、累计 `cache.read`，以及压缩是否落在阶段边界而非回合末尾。
