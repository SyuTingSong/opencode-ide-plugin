import { describe, expect, test } from "bun:test"
import { Effect, Layer, Logger, Schedule, Schema } from "effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { AIError, StreamEvent, type LLMRequest } from "@opencode/ai/effect"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Tool } from "@opencode/core/tool"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { languageModel } from "../../../ai/test/lib/model"
import { tempGlobalLayer } from "../../../core/test/fixture/global"
import { offlineModels } from "../../../core/test/fixture/models"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { testEffect } from "../../../core/test/lib/effect"
import SuggestCompact, {
  DEFAULTS,
  GUIDANCE,
  PLUGIN_ID,
  TOOL_NAME,
  buildFocusPrompt,
  evaluateGate,
  parseOptions,
  type GateMessage,
  type GateModelRef,
  type GateTokens,
  type Proposal,
} from "../index"

const tokens = (input: number, extra: Partial<Omit<GateTokens, "cache">> & { read?: number; write?: number } = {}) => ({
  input,
  output: extra.output ?? 0,
  reasoning: extra.reasoning ?? 0,
  cache: {
    read: extra.read ?? 0,
    write: extra.write ?? 0,
  },
})

const assistantMsg = (
  id: string,
  options: {
    agent?: string
    model?: GateModelRef
    tokens?: GateTokens
    error?: unknown
    tools?: ReadonlyArray<{ id: string; name: string; status: string; metadata?: Record<string, unknown> }>
  } = {},
): GateMessage => ({
  id,
  type: "assistant",
  agent: options.agent,
  model: options.model,
  content: (options.tools ?? []).map((tool) => ({
    type: "tool",
    id: tool.id,
    name: tool.name,
    state: {
      status: tool.status,
      ...(tool.metadata !== undefined ? { metadata: tool.metadata } : {}),
    },
  })),
  tokens: options.tokens,
  error: options.error,
})

const makeProposal = (overrides: Partial<Proposal> = {}): Proposal => ({
  assistantMessageID: "msg_last",
  toolCallID: "call_suggest",
  kind: "phase_complete",
  completed: "Implemented parser and verified unit tests",
  next_work: "Integrate parser into CLI pipeline",
  preserve: ["src/parser.ts", "ParseOptions constraint"],
  recordedAt: 1_700_000_000_000,
  ...overrides,
})

const makeHistory = (
  completedCount: number,
  lastTokens: GateTokens,
  lastTools: ReadonlyArray<{ id: string; name: string; status: string; metadata?: Record<string, unknown> }> = [
    { id: "call_suggest", name: TOOL_NAME, status: "completed" },
  ],
  identity: { agent?: string; model?: GateModelRef } = {},
): GateMessage[] => [
  { id: "msg_user_0", type: "user" },
  ...Array.from({ length: Math.max(0, completedCount - 1) }, (_, index) =>
    assistantMsg(`msg_a_${index + 1}`, {
      agent: identity.agent,
      model: identity.model,
      tokens: tokens(10_000 * (index + 1)),
    }),
  ),
  assistantMsg("msg_last", {
    agent: identity.agent,
    model: identity.model,
    tokens: lastTokens,
    tools: lastTools,
  }),
]

describe("suggest-compact unit gating", () => {
  test("parseOptions falls back to defaults and merges valid partial overrides", () => {
    expect(parseOptions(undefined)).toEqual(DEFAULTS)
    expect(parseOptions("invalid")).toEqual(DEFAULTS)
    expect(
      parseOptions({
        subagent: { minTokens: 100_000, minRatio: 0.2 },
        topicSwitch: { cooldownSteps: 2 },
        rejectBackoffSteps: 4,
        requireExclusiveStep: true,
      }),
    ).toEqual({
      subagent: { minTokens: 100_000, minRatio: 0.2, cooldownSteps: 8 },
      primary: DEFAULTS.primary,
      topicSwitch: { minTokens: 60_000, minRatio: 0.1, cooldownSteps: 2 },
      rejectBackoffSteps: 4,
      minRemainingSteps: 2,
    })
  })

  test("enforces dual token threshold across 1M and 128k windows and primary vs subagent vs topic_switch", () => {
    const proposal = makeProposal()
    const messages = makeHistory(8, tokens(139_999))

    // 1M window: subagent caps at minTokens (140k) because 25% of 1M = 250k > 140k.
    expect(
      evaluateGate({
        proposal,
        messages,
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({
      allow: false,
      reason: "below_token_threshold",
      profile: "subagent",
      currentTokens: 139_999,
      threshold: 140_000,
      window: 1_000_000,
      recordBackoff: true,
    })

    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(140_000)),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({
      allow: true,
      profile: "subagent",
      cooldownSteps: 8,
      currentTokens: 140_000,
      threshold: 140_000,
      window: 1_000_000,
    })

    // Primary on 1M window caps at 200k.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(199_999)),
        isSubagent: false,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "below_token_threshold" })

    // Output and reasoning tokens do not count toward prompt context size.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(150_000, { read: 40_000, write: 5_000, output: 3_000, reasoning: 20_000 })),
        isSubagent: false,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "below_token_threshold", currentTokens: 195_000, threshold: 200_000 })

    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(155_000, { read: 40_000, write: 5_000, output: 3_000, reasoning: 2_000 })),
        isSubagent: false,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true, currentTokens: 200_000, threshold: 200_000 })

    // 128k window: subagent uses 25% ratio = 32k (< 140k), primary uses 30% = 38.4k, topic_switch uses 10% = 12.8k.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(31_999)),
        isSubagent: true,
        modelLimit: { context: 128_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "below_token_threshold" })

    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(32_000)),
        isSubagent: true,
        modelLimit: { context: 128_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true, threshold: 32_000 })

    expect(
      evaluateGate({
        proposal: makeProposal({ kind: "topic_switch" }),
        messages: makeHistory(3, tokens(12_800)),
        isSubagent: false,
        modelLimit: { context: 128_000 },
        step: 3,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true, threshold: 12_800 })

    // Smaller input limit clamps the window.
    expect(
      evaluateGate({
        proposal: makeProposal({ kind: "topic_switch" }),
        messages: makeHistory(3, tokens(10_000)),
        isSubagent: false,
        modelLimit: { context: 200_000, input: 100_000 },
        step: 3,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true, threshold: 10_000 })
  })

  test("enforces step cooldown, reject backoff, remaining step budget, and already-compacted guard", () => {
    const proposal = makeProposal()

    // Cooldown: subagent needs 8 completed non-error assistant steps.
    const sevenCompleted = makeHistory(7, tokens(250_000))
    const withErroredStep = [
      ...sevenCompleted.slice(0, -1),
      assistantMsg("msg_err", { error: { type: "provider.rate-limit" } }),
      sevenCompleted[sevenCompleted.length - 1],
    ]
    expect(
      evaluateGate({
        proposal,
        messages: withErroredStep,
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "cooldown", profile: "subagent", completedSteps: 7, cooldownSteps: 8 })

    // Reject backoff: rejected at step 8 in same epoch -> step 10 rejected without renewing backoff; step 11 allowed.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(10, tokens(250_000)),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 10,
        lastRejected: { step: 8, epochStartID: "msg_user_0" },
        options: DEFAULTS,
      }),
    ).toMatchObject({
      allow: false,
      reason: "backoff",
      recordBackoff: false,
      lastRejectedStep: 8,
      rejectBackoffSteps: 3,
    })

    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(11, tokens(250_000)),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 11,
        lastRejected: { step: 8, epochStartID: "msg_user_0" },
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true })

    // Different epoch resets backoff even with fewer steps since the old rejection index.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(250_000)),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        lastRejected: { step: 8, epochStartID: "msg_prev_epoch" },
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true })

    // Remaining steps protection: maxSteps 10, step 9 -> remaining 1 < 2 -> rejected; step 8 -> remaining 2 -> allowed.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(250_000)),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 9,
        maxSteps: 10,
        options: DEFAULTS,
      }),
    ).toMatchObject({
      allow: false,
      reason: "remaining_steps",
      step: 9,
      maxSteps: 10,
      minRemainingSteps: 2,
    })

    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(250_000)),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        maxSteps: 10,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true })

    // Already compacted tail is rejected without recording backoff.
    expect(
      evaluateGate({
        proposal,
        messages: [...makeHistory(8, tokens(250_000)), { id: "msg_comp", type: "compaction" }],
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "already_compacted", recordBackoff: false })

    // Stale proposal not present in active epoch.
    expect(
      evaluateGate({
        proposal: makeProposal({ assistantMessageID: "msg_old_epoch" }),
        messages: makeHistory(8, tokens(250_000)),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "stale_proposal", detail: "not_in_epoch", recordBackoff: false })

    // Stale proposal when its own assistant errored.
    const erroredProposalHistory = [
      ...makeHistory(8, tokens(250_000)).slice(0, -1),
      assistantMsg("msg_last", {
        tokens: tokens(250_000),
        error: { type: "provider.rate-limit" },
        tools: [{ id: "call_suggest", name: TOOL_NAME, status: "completed" }],
      }),
    ]
    expect(
      evaluateGate({
        proposal,
        messages: erroredProposalHistory,
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "stale_proposal", detail: "assistant_error", recordBackoff: false })

    // Stale proposal when superseded by newer user, synthetic, or assistant messages.
    for (const trailing of [
      { id: "msg_user_later", type: "user" },
      { id: "msg_synth_later", type: "synthetic" },
      assistantMsg("msg_assistant_later", { tokens: tokens(260_000) }),
    ]) {
      expect(
        evaluateGate({
          proposal,
          messages: [...makeHistory(8, tokens(250_000)), trailing],
          isSubagent: true,
          modelLimit: { context: 1_000_000 },
          step: 9,
          options: DEFAULTS,
        }),
      ).toMatchObject({ allow: false, reason: "stale_proposal", detail: "superseded", recordBackoff: false })
    }

    // Trailing idle marker keeps restart-recovery proposals valid.
    expect(
      evaluateGate({
        proposal,
        messages: [...makeHistory(8, tokens(250_000)), { id: "msg_idle", type: "idle" }],
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true })
  })

  test("ignores token measurements from a different model, variant, or agent", () => {
    const proposal = makeProposal()
    const model: GateModelRef = { providerID: "test", id: "compact-model", variant: "high" }
    const messages = makeHistory(8, tokens(250_000), undefined, { agent: "build", model })

    expect(
      evaluateGate({
        proposal,
        messages,
        isSubagent: true,
        agent: "build",
        model,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true, currentTokens: 250_000 })

    expect(
      evaluateGate({
        proposal,
        messages,
        isSubagent: true,
        agent: "build",
        model: { providerID: "test", id: "other-model", variant: "high" },
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({
      allow: false,
      reason: "no_matching_measurement",
      threshold: 140_000,
      window: 1_000_000,
      recordBackoff: true,
    })

    expect(
      evaluateGate({
        proposal,
        messages,
        isSubagent: true,
        agent: "build",
        model: { providerID: "other", id: "compact-model", variant: "high" },
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "no_matching_measurement" })

    expect(
      evaluateGate({
        proposal,
        messages,
        isSubagent: true,
        agent: "build",
        model: { providerID: "test", id: "compact-model", variant: "low" },
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "no_matching_measurement" })

    expect(
      evaluateGate({
        proposal,
        messages,
        isSubagent: true,
        agent: "plan",
        model,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "no_matching_measurement" })

    // No assistant message with tokens > 0 also reports no_matching_measurement.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(0), undefined, { agent: "build", model }).map((message) =>
          message.type === "assistant" ? { ...message, tokens: tokens(0) } : message,
        ),
        isSubagent: true,
        agent: "build",
        model,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "no_matching_measurement" })
  })

  test("rejects failed concurrent tools (including shell failure metadata) and degrades focus on succeeding concurrent tools", () => {
    const proposal = makeProposal()

    // Parallel tool errored.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(250_000), [
          { id: "call_suggest", name: TOOL_NAME, status: "completed" },
          { id: "call_shell", name: "shell", status: "error" },
        ]),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "tool_failed", failedTools: ["shell"] })

    // Parallel shell completed at the tool layer but reported non-zero exit, signal, timeout, or kill in metadata.
    for (const metadata of [
      { status: "completed", exit: 1 },
      { status: "completed", signal: "SIGKILL" },
      { status: "completed", timeout: true },
      { status: "completed", killed: true },
    ]) {
      expect(
        evaluateGate({
          proposal,
          messages: makeHistory(8, tokens(250_000), [
            { id: "call_suggest", name: TOOL_NAME, status: "completed" },
            { id: "call_shell", name: "shell", status: "completed", metadata },
          ]),
          isSubagent: true,
          modelLimit: { context: 1_000_000 },
          step: 8,
          options: DEFAULTS,
        }),
      ).toMatchObject({ allow: false, reason: "tool_failed", failedTools: ["shell"] })
    }

    // Backgrounded shell (status: "running" without failure flags) is allowed and degrades focus to preserve_only.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(250_000), [
          { id: "call_suggest", name: TOOL_NAME, status: "completed" },
          { id: "call_shell", name: "shell", status: "completed", metadata: { status: "running", truncated: false } },
        ]),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true, focusMode: "preserve_only", concurrentTools: ["shell"] })

    // Succeeding parallel shell (exit 0) with preserve degrades focus to preserve_only.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(250_000), [
          { id: "call_suggest", name: TOOL_NAME, status: "completed" },
          { id: "call_shell", name: "shell", status: "completed", metadata: { status: "completed", exit: 0 } },
        ]),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true, focusMode: "preserve_only", concurrentTools: ["shell"] })

    // Succeeding parallel tool without preserve skips focus prompt for phase_complete and keeps topic hint for topic_switch.
    expect(
      evaluateGate({
        proposal: makeProposal({ preserve: undefined }),
        messages: makeHistory(8, tokens(250_000), [
          { id: "call_suggest", name: TOOL_NAME, status: "completed" },
          { id: "call_shell", name: "shell", status: "completed", metadata: { exit: 0 } },
        ]),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true, focusMode: "none", concurrentTools: ["shell"] })

    expect(
      evaluateGate({
        proposal: makeProposal({ kind: "topic_switch", preserve: undefined }),
        messages: makeHistory(8, tokens(250_000), [
          { id: "call_suggest", name: TOOL_NAME, status: "completed" },
          { id: "call_read", name: "read", status: "completed" },
        ]),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true, focusMode: "topic_only", concurrentTools: ["read"] })

    // Exclusive step uses full focus mode.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(250_000)),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true, focusMode: "full", concurrentTools: [] })
  })

  test("buildFocusPrompt formats full and non-narrative prompts and caps preserve items at 10", () => {
    const many = Array.from({ length: 12 }, (_, i) => `item-${i + 1}`)
    const phase = buildFocusPrompt(makeProposal({ kind: "phase_complete", preserve: many }))
    expect(phase).toContain("Compaction focus (phase complete):")
    expect(phase).toContain("Implemented parser and verified unit tests")
    expect(phase).toContain("Integrate parser into CLI pipeline")
    expect(phase).toContain("- item-10")
    expect(phase).not.toContain("- item-11")

    const topic = buildFocusPrompt(makeProposal({ kind: "topic_switch", preserve: undefined }))
    expect(topic).toContain("Compaction focus (topic switch):")
    expect(topic).not.toContain("Must preserve verbatim")

    // Non-narrative mode drops completed/next_work while retaining preserve (and topic-switch condensation hint).
    const phasePreserveOnly = buildFocusPrompt(makeProposal({ kind: "phase_complete", preserve: many }), {
      narrative: false,
    })
    expect(phasePreserveOnly).toContain("Compaction focus (phase complete):")
    expect(phasePreserveOnly).toContain("Must preserve verbatim")
    expect(phasePreserveOnly).toContain("- item-10")
    expect(phasePreserveOnly).not.toContain("- item-11")
    expect(phasePreserveOnly).not.toContain("Implemented parser and verified unit tests")
    expect(phasePreserveOnly).not.toContain("Integrate parser into CLI pipeline")
    expect(phasePreserveOnly).not.toContain("## Next Move")

    expect(
      buildFocusPrompt(makeProposal({ kind: "phase_complete", preserve: undefined }), { narrative: false }),
    ).toBeUndefined()

    const topicPreserveOnly = buildFocusPrompt(makeProposal({ kind: "topic_switch", preserve: ["keep/path.ts"] }), {
      narrative: false,
    })
    expect(topicPreserveOnly).toContain("Compaction focus (topic switch):")
    expect(topicPreserveOnly).toContain("Condense the earlier topic aggressively")
    expect(topicPreserveOnly).toContain("- keep/path.ts")
    expect(topicPreserveOnly).not.toContain("Implemented parser and verified unit tests")
    expect(topicPreserveOnly).not.toContain("Integrate parser into CLI pipeline")
    expect(topicPreserveOnly).not.toContain("## Next Move")

    const topicOnly = buildFocusPrompt(makeProposal({ kind: "topic_switch", preserve: undefined }), {
      narrative: false,
    })
    expect(topicOnly).toContain("Compaction focus (topic switch):")
    expect(topicOnly).toContain("Condense the earlier topic aggressively")
    expect(topicOnly).not.toContain("Must preserve verbatim")
    expect(topicOnly).not.toContain("Integrate parser into CLI pipeline")
  })
})

interface CapturedLog {
  readonly level: string
  readonly event: string
  readonly fields: Record<string, unknown>
}

const capturedLogs: CapturedLog[] = []

const captureLogger = Logger.make((entry) => {
  const parts = Array.isArray(entry.message) ? entry.message : [entry.message]
  const event = typeof parts[0] === "string" ? parts[0] : undefined
  const fields =
    parts.length > 1 && typeof parts[1] === "object" && parts[1] !== null && !Array.isArray(parts[1])
      ? (parts[1] as Record<string, unknown>)
      : undefined
  if (!event || !fields || fields.plugin !== PLUGIN_ID) return
  capturedLogs.push({ level: entry.logLevel, event, fields })
})

const sessionLogs = (sessionID: string) => capturedLogs.filter((entry) => entry.fields.sessionID === sessionID)

const waitForLog = (sessionID: string, event: string, predicate: (entry: CapturedLog) => boolean = () => true) =>
  Effect.sync(() => sessionLogs(sessionID).find((entry) => entry.event === event && predicate(entry))).pipe(
    Effect.repeat({
      until: (found) => found !== undefined,
      schedule: Schedule.spaced("10 millis"),
    }),
    Effect.timeout("5 seconds"),
    Effect.orDie,
  )

const modelRef = Model.Ref.make({ id: Model.ID.make("compact-model"), providerID: Provider.ID.make("test") })

const llmLayer = TestLLM.layer({ fallback: TestLLM.text("Done", "fallback") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node, Job.node, KV.node, SdkPlugins.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.aiClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                languageModel({
                  id: "compact-model",
                  provider: "test",
                  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 1_000_000, output: 32_000 },
                },
              ),
            ),
        }),
      ),
    ]).pipe(Layer.provideMerge(Logger.layer([captureLogger], { mergeWithExisting: false }))),
  ),
)

const toolCallWithUsage = (
  calls: ReadonlyArray<{ id: string; name: string; input: Record<string, unknown> }>,
  inputTokens: number,
) =>
  TestLLM.complete(
    {
      reason: "tool-calls",
      usage: {
        inputTokens,
        nonCachedInputTokens: inputTokens,
        outputTokens: 50,
      },
    },
    ...calls.map((call) =>
      StreamEvent.toolCall({
        id: call.id,
        name: call.name,
        input: call.input,
      }),
    ),
  )

const registerTestModel = (location: Location.Ref, contextWindow: number) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    const loc = yield* locations.contextEffect(location)
    yield* Effect.gen(function* () {
      const providers = yield* Provider.Service
      yield* providers.transform((editor) => {
        editor.add({
          info: Provider.Info.empty(Provider.ID.make("test")),
          models: [
            {
              ...Model.Info.default(Provider.ID.make("test"), Model.ID.make("compact-model")),
              limit: { context: contextWindow, output: 32_000 },
            },
          ],
        })
      })
    }).pipe(Effect.provide(Layer.succeedContext(loc)))
  })

const registerHelperTools = (location: Location.Ref) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    const loc = yield* locations.contextEffect(location)
    yield* Effect.gen(function* () {
      const tools = yield* Tool.Service
      yield* tools.transform((editor) => {
        editor.add({
          name: "echo",
          options: { codemode: false },
          description: "Echo text",
          input: Schema.Struct({ text: Schema.String }),
          output: Schema.Struct({ text: Schema.String }),
          execute: ({ text }) => Effect.succeed({ output: { text }, content: text }),
        })
        editor.add({
          name: "boom",
          options: { codemode: false },
          description: "Always fails",
          input: Schema.Struct({}),
          output: Schema.Struct({}),
          execute: () => Effect.fail(new Tool.Error({ message: "shell failed" })),
        })
        editor.add({
          name: "shell_exit_fail",
          options: { codemode: false },
          description: "Simulates a completed shell tool with non-zero exit metadata",
          input: Schema.Struct({}),
          output: Schema.Struct({ exitCode: Schema.Number }),
          execute: () =>
            Effect.succeed({
              output: { exitCode: 1 },
              content: "tests failed\nExit code: 1",
              metadata: { status: "completed", exit: 1, truncated: false },
            }),
        })
      })
    }).pipe(Effect.provide(Layer.succeedContext(loc)))
  })

type PluginContext = Parameters<typeof SuggestCompact.effect>[0]

const mountPlugin = (
  location: Location.Ref,
  options: Record<string, unknown> = {},
  wrapContext?: (ctx: PluginContext) => PluginContext,
) =>
  Effect.gen(function* () {
    const sdk = yield* SdkPlugins.Service
    yield* sdk.register({
      id: SuggestCompact.id,
      effect: (ctx) => SuggestCompact.effect(wrapContext ? wrapContext({ ...ctx, options }) : { ...ctx, options }),
    })
    const locations = yield* LocationServiceMap.Service
    const loc = yield* locations.contextEffect(location)
    yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.list().pipe(
        Effect.repeat({
          until: (list) => list.some((item) => item.id === SuggestCompact.id && item.state.status === "active"),
          schedule: Schedule.spaced("10 millis"),
        }),
        Effect.timeout("5 seconds"),
        Effect.orDie,
      )
      yield* plugins.awaitActivation
    }).pipe(Effect.provide(Layer.succeedContext(loc)))
  })

const createSession = (options: { contextWindow?: number } = {}) =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
    yield* registerTestModel(location, options.contextWindow ?? 1_000_000)
    yield* registerHelperTools(location)
    const sessions = yield* Session.Service
    const created = yield* sessions.create({
      location,
      title: "Suggest compact test",
      agent: Agent.ID.make("build"),
      model: modelRef,
    })
    return { session: created, location }
  })

const userTexts = (request: LLMRequest) =>
  request.messages
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])))

describe("suggest-compact runtime integration", () => {
  it.live("compacts at step.before with focus prompt while preserving prompt cache system prefix", () =>
    Effect.gen(function* () {
      const created = yield* createSession()
      yield* mountPlugin(created.location, {
        primary: { minTokens: 100_000, minRatio: 0.3, cooldownSteps: 2 },
      })

      const requests: LLMRequest[] = []
      const responses = [
        toolCallWithUsage([{ id: "call_1", name: "echo", input: { text: "phase 1 work" } }], 60_000),
        toolCallWithUsage(
          [
            {
              id: "call_suggest",
              name: TOOL_NAME,
              input: {
                kind: "phase_complete",
                completed: "Finished phase 1 implementation",
                next_work: "Start phase 2 verification",
                preserve: ["packages/core/src/session/runner/llm.ts"],
              },
            },
          ],
          120_000,
        ),
        TestLLM.text("## Objective\n- Phase 1 done, now verify phase 2", "summary-1"),
        TestLLM.textWithUsage("Phase 2 complete", "final-answer", 20_000),
      ]
      yield* TestLLM.Test.use((llm) =>
        llm.serve((request) => {
          requests.push(request)
          return responses.shift() ?? TestLLM.text("Unexpected", "unexpected")
        }),
      )

      const sessions = yield* Session.Service
      yield* sessions.prompt({ sessionID: created.session.id, text: "Execute multi-phase task" })
      yield* sessions.wait(created.session.id)

      expect(requests).toHaveLength(4)
      // System prompt is identical across Step 1, Step 2, Compaction (Request 2), and Step 3 -> cache prefix intact.
      expect(requests[0].system[0]?.text).toContain(GUIDANCE)
      expect(requests[1].system[0]?.text).toBe(requests[0].system[0]?.text)
      expect(requests[2].system[0]?.text).toBe(requests[0].system[0]?.text)
      expect(requests[3].system[0]?.text).toBe(requests[0].system[0]?.text)

      // Compaction request includes the tail focus prompt and the standard summary prompt.
      const compactionTexts = userTexts(requests[2])
      expect(compactionTexts.some((text) => text.includes("Compaction focus (phase complete):"))).toBe(true)
      expect(compactionTexts.some((text) => text.includes("packages/core/src/session/runner/llm.ts"))).toBe(true)
      expect(compactionTexts.at(-1)).toContain("## Objective")

      // Next step starts from the compacted checkpoint.
      expect(userTexts(requests[3])[0]).toContain(
        "<summary>\n## Objective\n- Phase 1 done, now verify phase 2\n</summary>",
      )

      const activeContext = yield* sessions.context(created.session.id)
      expect(activeContext).toMatchObject([
        { type: "compaction", status: "completed", reason: "manual" },
        { type: "assistant", content: [{ type: "text", text: "Phase 2 complete" }] },
        { type: "idle", outcome: "succeeded" },
      ])

      const postStepLog = yield* waitForLog(created.session.id, "suggest_compact.compaction_post_step")
      const logs = sessionLogs(created.session.id)
      expect(logs.find((item) => item.event === "suggest_compact.proposed")?.fields).toMatchObject({
        toolCallID: "call_suggest",
        kind: "phase_complete",
        preserveCount: 1,
      })
      expect(logs.find((item) => item.event === "suggest_compact.gate_allowed")?.fields).toMatchObject({
        toolCallID: "call_suggest",
        kind: "phase_complete",
        profile: "primary",
        focusMode: "full",
        isSubagent: false,
        currentTokens: 120_000,
        threshold: 100_000,
        window: 1_000_000,
      })
      expect(logs.find((item) => item.event === "suggest_compact.compaction_ended")?.fields).toMatchObject({
        toolCallID: "call_suggest",
        kind: "phase_complete",
        tokensBefore: 120_000,
      })
      expect(postStepLog?.fields).toMatchObject({
        toolCallID: "call_suggest",
        kind: "phase_complete",
        tokensBefore: 120_000,
        tokensAfter: 20_000,
        tokensSaved: 100_000,
        compressionRatio: 0.1667,
      })
    }),
  )

  it.live("rejects failed concurrent tools and degrades focus to preserve-only when concurrent tools succeed", () =>
    Effect.gen(function* () {
      const created = yield* createSession()
      yield* mountPlugin(created.location, {
        primary: { minTokens: 50_000, minRatio: 0.3, cooldownSteps: 1 },
        rejectBackoffSteps: 0,
      })

      const requests: LLMRequest[] = []
      const responses = [
        // Step 1: parallel call with a throwing tool -> must NOT compact.
        toolCallWithUsage(
          [
            {
              id: "call_suggest_1",
              name: TOOL_NAME,
              input: {
                kind: "phase_complete",
                completed: "Attempted edit",
                next_work: "Run tests",
              },
            },
            { id: "call_boom", name: "boom", input: {} },
          ],
          150_000,
        ),
        // Step 2: parallel call with a completed shell-like non-zero exit -> must NOT compact.
        toolCallWithUsage(
          [
            {
              id: "call_suggest_2",
              name: TOOL_NAME,
              input: {
                kind: "phase_complete",
                completed: "Ran failing check",
                next_work: "Proceed",
              },
            },
            { id: "call_shell_fail", name: "shell_exit_fail", input: {} },
          ],
          155_000,
        ),
        // Step 3: parallel call with a succeeding tool -> compacts with preserve-only focus (no stale narrative).
        toolCallWithUsage(
          [
            {
              id: "call_suggest_3",
              name: TOOL_NAME,
              input: {
                kind: "phase_complete",
                completed: "Stale completed summary before sweep",
                next_work: "Run sweep.sh next",
                preserve: ["keep/draft.md", "rule: preserve ID mapping"],
              },
            },
            { id: "call_echo", name: "echo", input: { text: "sweep completed with 3 updated heads" } },
          ],
          160_000,
        ),
        TestLLM.text("## Objective\n- Sweep completed; continue from updated heads", "concurrent-summary"),
        TestLLM.textWithUsage("Continued after concurrent compaction", "final-text", 25_000),
      ]
      yield* TestLLM.Test.use((llm) =>
        llm.serve((request) => {
          requests.push(request)
          return responses.shift() ?? TestLLM.text("Unexpected", "unexpected")
        }),
      )

      const sessions = yield* Session.Service
      yield* sessions.prompt({ sessionID: created.session.id, text: "Test concurrent tools" })
      yield* sessions.wait(created.session.id)

      expect(requests).toHaveLength(5)
      expect(JSON.stringify(requests[1].messages)).toContain("shell failed")
      expect(JSON.stringify(requests[2].messages)).toContain("Exit code: 1")

      // Request 3 is the compaction request after step 3: includes settled sibling output and preserve,
      // but excludes the stale completed/next_work narrative from the focus prompt.
      const compactionTexts = userTexts(requests[3])
      expect(JSON.stringify(requests[3].messages)).toContain("sweep completed with 3 updated heads")
      expect(compactionTexts.some((text) => text.includes("Must preserve verbatim"))).toBe(true)
      expect(compactionTexts.some((text) => text.includes("keep/draft.md"))).toBe(true)
      expect(compactionTexts.some((text) => text.includes("Stale completed summary before sweep"))).toBe(false)
      expect(compactionTexts.some((text) => text.includes("Run sweep.sh next"))).toBe(false)

      const activeContext = yield* sessions.context(created.session.id)
      expect(activeContext.some((message) => message.type === "compaction")).toBe(true)

      const rejected = sessionLogs(created.session.id).filter((item) => item.event === "suggest_compact.gate_rejected")
      expect(rejected.map((item) => item.fields)).toMatchObject([
        { toolCallID: "call_suggest_1", reason: "tool_failed", failedTools: "boom" },
        { toolCallID: "call_suggest_2", reason: "tool_failed", failedTools: "shell_exit_fail" },
      ])
      expect(
        sessionLogs(created.session.id).find((item) => item.event === "suggest_compact.gate_allowed")?.fields,
      ).toMatchObject({
        toolCallID: "call_suggest_3",
        focusMode: "preserve_only",
        concurrentTools: "echo",
      })
    }),
  )

  it.live("skips appending a focus message when a concurrent phase_complete proposal has no preserve items", () =>
    Effect.gen(function* () {
      const created = yield* createSession()
      yield* mountPlugin(created.location, {
        primary: { minTokens: 50_000, minRatio: 0.3, cooldownSteps: 1 },
      })

      const requests: LLMRequest[] = []
      const responses = [
        toolCallWithUsage(
          [
            {
              id: "call_suggest_no_preserve",
              name: TOOL_NAME,
              input: {
                kind: "phase_complete",
                completed: "Stale completed text",
                next_work: "Stale next move",
              },
            },
            { id: "call_echo", name: "echo", input: { text: "sibling output" } },
          ],
          160_000,
        ),
        TestLLM.text("## Objective\n- Summarized directly from history", "summary-no-focus"),
        TestLLM.textWithUsage("Done", "final-no-focus", 20_000),
      ]
      yield* TestLLM.Test.use((llm) =>
        llm.serve((request) => {
          requests.push(request)
          return responses.shift() ?? TestLLM.text("Unexpected", "unexpected")
        }),
      )

      const sessions = yield* Session.Service
      yield* sessions.prompt({ sessionID: created.session.id, text: "Test concurrent without preserve" })
      yield* sessions.wait(created.session.id)

      expect(requests).toHaveLength(3)
      const compactionTexts = userTexts(requests[1])
      expect(compactionTexts.some((text) => text.includes("Compaction focus"))).toBe(false)
      expect(compactionTexts.at(-1)).toContain("## Objective")
      expect(
        sessionLogs(created.session.id).find((item) => item.event === "suggest_compact.gate_allowed")?.fields,
      ).toMatchObject({
        toolCallID: "call_suggest_no_preserve",
        focusMode: "none",
        concurrentTools: "echo",
      })
    }),
  )

  it.live("applies subagent thresholds for child sessions and primary thresholds for root sessions", () =>
    Effect.gen(function* () {
      const created = yield* createSession()
      const sessions = yield* Session.Service
      const child = yield* sessions.create({
        parentID: created.session.id,
        title: "Subagent session",
        agent: Agent.ID.make("build"),
        model: modelRef,
      })
      yield* mountPlugin(created.location, {
        subagent: { minTokens: 100_000, minRatio: 0.25, cooldownSteps: 1 },
        primary: { minTokens: 200_000, minRatio: 0.3, cooldownSteps: 1 },
      })

      const queueFor = (tokensUsed: number, summaryTag: string) => [
        toolCallWithUsage(
          [
            {
              id: `call_${summaryTag}`,
              name: TOOL_NAME,
              input: {
                kind: "phase_complete",
                completed: "Phase complete",
                next_work: "Next phase",
              },
            },
          ],
          tokensUsed,
        ),
        TestLLM.text(`## Objective\n- ${summaryTag}`, `summary-${summaryTag}`),
        TestLLM.text("Continued", `final-${summaryTag}`),
      ]

      // 150k tokens: below primary (200k) so parent does NOT compact.
      const parentResponses = [
        toolCallWithUsage(
          [
            {
              id: "call_parent",
              name: TOOL_NAME,
              input: {
                kind: "phase_complete",
                completed: "Parent phase",
                next_work: "Parent next",
              },
            },
          ],
          150_000,
        ),
        TestLLM.text("Parent finished without compaction", "parent-final"),
      ]
      yield* TestLLM.Test.use((llm) => llm.serve(() => parentResponses.shift() ?? TestLLM.text("Done", "done")))
      yield* sessions.prompt({ sessionID: created.session.id, text: "Parent work" })
      yield* sessions.wait(created.session.id)
      expect((yield* sessions.context(created.session.id)).some((message) => message.type === "compaction")).toBe(false)
      expect(
        sessionLogs(created.session.id).find((item) => item.event === "suggest_compact.gate_rejected")?.fields,
      ).toMatchObject({
        toolCallID: "call_parent",
        profile: "primary",
        isSubagent: false,
        reason: "below_token_threshold",
        currentTokens: 150_000,
        threshold: 200_000,
      })

      // 150k tokens: above subagent (100k) so child DOES compact.
      const childResponses = queueFor(150_000, "child-compacted")
      yield* TestLLM.Test.use((llm) => llm.serve(() => childResponses.shift() ?? TestLLM.text("Done", "done")))
      yield* sessions.prompt({ sessionID: child.id, text: "Child work" })
      yield* sessions.wait(child.id)
      expect((yield* sessions.context(child.id)).some((message) => message.type === "compaction")).toBe(true)
      const childPostStep = yield* waitForLog(child.id, "suggest_compact.compaction_post_step")
      expect(childPostStep?.fields).toMatchObject({
        toolCallID: "call_child-compacted",
        profile: "subagent",
        isSubagent: true,
        tokensBefore: 150_000,
        tokensAfter: 0,
      })
      expect(childPostStep?.fields.tokensSaved).toBeUndefined()
      expect(childPostStep?.fields.compressionRatio).toBeUndefined()
    }),
  )

  it.live("recovers a persisted proposal from plugin storage after plugin reload", () =>
    Effect.gen(function* () {
      const created = yield* createSession()
      const sessions = yield* Session.Service
      const kv = yield* KV.Service
      const storage = PluginHost.storage(kv, SuggestCompact.id)

      // Run one initial turn with high token count to populate active epoch history.
      const seedResponses = [
        toolCallWithUsage([{ id: "call_seed", name: "echo", input: { text: "seed" } }], 160_000),
        TestLLM.textWithUsage("Seed done", "seed-done", 160_000),
      ]
      yield* TestLLM.Test.use((llm) => llm.serve(() => seedResponses.shift() ?? TestLLM.text("Done", "done")))
      yield* sessions.prompt({ sessionID: created.session.id, text: "Initial work" })
      yield* sessions.wait(created.session.id)

      const seededContext = yield* sessions.context(created.session.id)
      const assistant = seededContext.findLast((message) => message.type === "assistant")
      if (!assistant) throw new Error("Expected assistant message in seeded context")

      // Simulate a restart: proposal exists only in ctx.storage before a fresh plugin instance mounts.
      yield* storage.set(`proposal:${created.session.id}`, {
        assistantMessageID: assistant.id,
        toolCallID: "call_recovered",
        kind: "topic_switch",
        completed: "Finished initial topic",
        next_work: "Start unrelated new topic",
        recordedAt: Date.now(),
      })

      // Mount a fresh plugin instance with empty in-memory maps.
      yield* mountPlugin(created.location, {
        topicSwitch: { minTokens: 50_000, minRatio: 0.1, cooldownSteps: 1 },
      })

      const requests: LLMRequest[] = []
      const nextResponses = [
        TestLLM.text("## Objective\n- Recovered compaction summary", "recovered-summary"),
        TestLLM.text("New topic handled", "new-topic-reply"),
      ]
      yield* TestLLM.Test.use((llm) =>
        llm.serve((request) => {
          requests.push(request)
          return nextResponses.shift() ?? TestLLM.text("Done", "done")
        }),
      )

      yield* sessions.prompt({ sessionID: created.session.id, text: "Unrelated new topic" })
      yield* sessions.wait(created.session.id)

      expect(requests).toHaveLength(2)
      expect(userTexts(requests[0]).some((text) => text.includes("Compaction focus (topic switch):"))).toBe(true)
      expect(userTexts(requests[1])[0]).toContain("Recovered compaction summary")
      expect(userTexts(requests[1])).toContain("Unrelated new topic")
      expect(yield* storage.get(`proposal:${created.session.id}`)).toBeUndefined()
    }),
  )

  it.live("rejects an abandoned proposal after a retryable stream failure recovers on a new assistant", () =>
    Effect.gen(function* () {
      const created = yield* createSession()
      const sessions = yield* Session.Service
      const kv = yield* KV.Service
      const storage = PluginHost.storage(kv, SuggestCompact.id)

      yield* mountPlugin(created.location, {
        primary: { minTokens: 50_000, minRatio: 0.1, cooldownSteps: 1 },
      })

      const retryable = new AIError({
        reason: new AIError.RateLimit({ message: "Rate limited", retryAfterMs: 1 }),
      })
      const responses = [
        TestLLM.failAfter(
          retryable,
          StreamEvent.toolCall({
            id: "call_abandoned",
            name: TOOL_NAME,
            input: {
              kind: "phase_complete",
              completed: "Abandoned step",
              next_work: "Should not compact",
            },
          }),
        ),
        toolCallWithUsage([{ id: "call_echo", name: "echo", input: { text: "recovered step" } }], 180_000),
        TestLLM.text("Recovered work finished", "recovered-final"),
      ]
      yield* TestLLM.Test.use((llm) => llm.serve(() => responses.shift() ?? TestLLM.text("Done", "done")))

      yield* sessions.prompt({ sessionID: created.session.id, text: "Run retryable step" })
      yield* sessions.wait(created.session.id)

      const activeContext = yield* sessions.context(created.session.id)
      expect(activeContext.some((message) => message.type === "compaction")).toBe(false)
      expect(yield* storage.get(`proposal:${created.session.id}`)).toBeUndefined()
    }),
  )

  it.live("rejects a stale persisted proposal superseded by newer conversation after plugin reload", () =>
    Effect.gen(function* () {
      const created = yield* createSession()
      const sessions = yield* Session.Service
      const kv = yield* KV.Service
      const storage = PluginHost.storage(kv, SuggestCompact.id)

      const seedResponses = [
        TestLLM.textWithUsage("Earlier answer", "earlier-answer", 160_000),
        TestLLM.textWithUsage("Newer answer", "newer-answer", 180_000),
      ]
      yield* TestLLM.Test.use((llm) => llm.serve(() => seedResponses.shift() ?? TestLLM.text("Done", "done")))
      yield* sessions.prompt({ sessionID: created.session.id, text: "First turn" })
      yield* sessions.wait(created.session.id)

      const firstContext = yield* sessions.context(created.session.id)
      const earlierAssistant = firstContext.findLast((message) => message.type === "assistant")
      if (!earlierAssistant) throw new Error("Expected earlier assistant message")

      // Newer conversation happens before the plugin reloads.
      yield* sessions.prompt({ sessionID: created.session.id, text: "Second turn" })
      yield* sessions.wait(created.session.id)

      yield* storage.set(`proposal:${created.session.id}`, {
        assistantMessageID: earlierAssistant.id,
        toolCallID: "call_stale",
        kind: "topic_switch",
        completed: "Obsolete topic",
        next_work: "Obsolete work",
        recordedAt: Date.now(),
      })

      yield* mountPlugin(created.location, {
        topicSwitch: { minTokens: 50_000, minRatio: 0.1, cooldownSteps: 1 },
      })

      const requests: LLMRequest[] = []
      yield* TestLLM.Test.use((llm) =>
        llm.serve((request) => {
          requests.push(request)
          return TestLLM.text("Third turn reply", "third-reply")
        }),
      )
      yield* sessions.prompt({ sessionID: created.session.id, text: "Third turn" })
      yield* sessions.wait(created.session.id)

      expect(requests).toHaveLength(1)
      expect((yield* sessions.context(created.session.id)).some((message) => message.type === "compaction")).toBe(false)
      expect(yield* storage.get(`proposal:${created.session.id}`)).toBeUndefined()
    }),
  )

  it.live("skips repeat suggestions during active backoff without compacting", () =>
    Effect.gen(function* () {
      const created = yield* createSession()
      const sessions = yield* Session.Service
      yield* mountPlugin(created.location, {
        primary: { minTokens: 200_000, minRatio: 0.3, cooldownSteps: 1 },
        rejectBackoffSteps: 3,
      })

      const requests: LLMRequest[] = []
      const responses = [
        // Step 1: below threshold (100k < 200k) -> recorded, then rejected at step.before (sets backoff).
        toolCallWithUsage(
          [
            {
              id: "call_suggest_1",
              name: TOOL_NAME,
              input: {
                kind: "phase_complete",
                completed: "Early phase",
                next_work: "Continue",
              },
            },
          ],
          100_000,
        ),
        // Step 2: above threshold (250k) but within backoff window -> skipped in-tool.
        toolCallWithUsage(
          [
            {
              id: "call_suggest_2",
              name: TOOL_NAME,
              input: {
                kind: "phase_complete",
                completed: "Immediate retry",
                next_work: "Continue",
              },
            },
          ],
          250_000,
        ),
        TestLLM.text("Finished without compacting", "backoff-final"),
      ]
      yield* TestLLM.Test.use((llm) =>
        llm.serve((request) => {
          requests.push(request)
          return responses.shift() ?? TestLLM.text("Done", "done")
        }),
      )

      yield* sessions.prompt({ sessionID: created.session.id, text: "Test repeat backoff" })
      yield* sessions.wait(created.session.id)

      expect(requests).toHaveLength(3)
      expect(JSON.stringify(requests[2].messages)).toContain(
        "Compaction suggestion skipped (a recent suggestion was declined)",
      )
      expect((yield* sessions.context(created.session.id)).some((message) => message.type === "compaction")).toBe(false)

      const logs = sessionLogs(created.session.id)
      expect(logs.find((item) => item.event === "suggest_compact.gate_rejected")?.fields).toMatchObject({
        toolCallID: "call_suggest_1",
        reason: "below_token_threshold",
        currentTokens: 100_000,
        threshold: 200_000,
      })
      expect(logs.find((item) => item.event === "suggest_compact.precheck_skipped")?.fields).toMatchObject({
        toolCallID: "call_suggest_2",
        reason: "backoff",
        rejectBackoffSteps: 3,
      })
    }),
  )

  it.live(
    "avoids per-step KV reads when no proposal exists and preserves proposals across transient compact failures",
    () =>
      Effect.gen(function* () {
        const created = yield* createSession()
        const sessions = yield* Session.Service
        const kv = yield* KV.Service
        const storage = PluginHost.storage(kv, SuggestCompact.id)

        let storageGets = 0
        let failCompactOnce = true
        let proposalAfterTransientFailure: unknown

        yield* mountPlugin(
          created.location,
          {
            primary: { minTokens: 50_000, minRatio: 0.1, cooldownSteps: 1 },
          },
          (ctx) => ({
            ...ctx,
            storage: {
              ...ctx.storage,
              get: (key) => {
                storageGets++
                return ctx.storage.get(key)
              },
            },
            session: {
              ...ctx.session,
              compact: (input) => {
                if (failCompactOnce) {
                  failCompactOnce = false
                  return Effect.die("transient compact failure")
                }
                return ctx.session.compact(input)
              },
              hook: ((name: string, callback: (event: unknown) => Effect.Effect<void>, options?: unknown) =>
                ctx.session.hook(
                  name as never,
                  ((event: unknown) =>
                    Effect.gen(function* () {
                      if (name === "context" && !failCompactOnce && proposalAfterTransientFailure === undefined) {
                        proposalAfterTransientFailure = yield* storage.get(`proposal:${created.session.id}`)
                      }
                      yield* callback(event)
                    })) as never,
                  options as never,
                )) as PluginContext["session"]["hook"],
            },
          }),
        )

        // Step 1-2 without proposals: verify zero storage.get lookups.
        const normalResponses = [
          toolCallWithUsage([{ id: "call_echo_1", name: "echo", input: { text: "step 1" } }], 80_000),
          TestLLM.textWithUsage("Normal turn done", "normal-done", 90_000),
        ]
        yield* TestLLM.Test.use((llm) => llm.serve(() => normalResponses.shift() ?? TestLLM.text("Done", "done")))
        yield* sessions.prompt({ sessionID: created.session.id, text: "Normal work" })
        yield* sessions.wait(created.session.id)
        expect(storageGets).toBe(0)

        // Next turn suggests compaction; compact fails transiently on step.before -> proposal must stay persisted.
        const proposalResponses = [
          toolCallWithUsage(
            [
              {
                id: "call_suggest_transient",
                name: TOOL_NAME,
                input: {
                  kind: "phase_complete",
                  completed: "Done phase",
                  next_work: "Next phase",
                },
              },
            ],
            150_000,
          ),
          TestLLM.text("Continued after transient compact failure", "transient-final"),
        ]
        yield* TestLLM.Test.use((llm) => llm.serve(() => proposalResponses.shift() ?? TestLLM.text("Done", "done")))
        yield* sessions.prompt({ sessionID: created.session.id, text: "Trigger transient failure" })
        yield* sessions.wait(created.session.id)

        expect(storageGets).toBe(0)
        expect(failCompactOnce).toBe(false)
        expect(proposalAfterTransientFailure).toMatchObject({
          toolCallID: "call_suggest_transient",
          kind: "phase_complete",
        })

        const admitError = yield* waitForLog(
          created.session.id,
          "suggest_compact.error",
          (entry) => entry.fields.phase === "compact_admit",
        )
        expect(admitError?.level).toBe("Warn")
        const untriggered = yield* waitForLog(created.session.id, "suggest_compact.proposal_untriggered")
        expect(untriggered?.fields).toMatchObject({
          toolCallID: "call_suggest_transient",
          outcome: "succeeded",
        })
      }),
  )

  it.live("logs compaction_failed when a plugin-triggered compaction summary fails", () =>
    Effect.gen(function* () {
      const created = yield* createSession()
      const sessions = yield* Session.Service
      yield* mountPlugin(created.location, {
        primary: { minTokens: 100_000, minRatio: 0.3, cooldownSteps: 1 },
      })

      const fatal = new AIError({
        reason: new AIError.Provider({ message: "Compaction provider error", problem: "unknown" }),
      })
      const responses = [
        toolCallWithUsage(
          [
            {
              id: "call_suggest_fail",
              name: TOOL_NAME,
              input: {
                kind: "phase_complete",
                completed: "Done phase",
                next_work: "Next phase",
              },
            },
          ],
          150_000,
        ),
        TestLLM.failAfter(fatal),
        TestLLM.text("Continued after compaction failure", "after-fail"),
      ]
      yield* TestLLM.Test.use((llm) => llm.serve(() => responses.shift() ?? TestLLM.text("Done", "done")))

      yield* sessions.prompt({ sessionID: created.session.id, text: "Run failing compaction" })
      yield* sessions.wait(created.session.id)

      const failedLog = yield* waitForLog(created.session.id, "suggest_compact.compaction_failed")
      expect(failedLog?.level).toBe("Warn")
      expect(failedLog?.fields).toMatchObject({
        toolCallID: "call_suggest_fail",
        kind: "phase_complete",
        profile: "primary",
        tokensBefore: 150_000,
      })
    }),
  )
})
