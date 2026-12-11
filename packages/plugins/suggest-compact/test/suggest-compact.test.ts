import { describe, expect, test } from "bun:test"
import { Effect, Layer, Schedule, Schema } from "effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { StreamEvent, type LLMRequest } from "@opencode/ai/effect"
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
import { fromPromise } from "@opencode/plugin/promise/adapter"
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
  TOOL_NAME,
  buildFocusPrompt,
  evaluateGate,
  parseOptions,
  type GateMessage,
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
    tokens?: GateTokens
    error?: unknown
    tools?: ReadonlyArray<{ id: string; name: string; status: string }>
  } = {},
): GateMessage => ({
  id,
  type: "assistant",
  content: (options.tools ?? []).map((tool) => ({
    type: "tool",
    id: tool.id,
    name: tool.name,
    state: { status: tool.status },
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
  lastTools: ReadonlyArray<{ id: string; name: string; status: string }> = [
    { id: "call_suggest", name: TOOL_NAME, status: "completed" },
  ],
): GateMessage[] => {
  const list: GateMessage[] = [{ id: "msg_user_0", type: "user" }]
  for (let i = 1; i < completedCount; i++) {
    list.push(assistantMsg(`msg_a_${i}`, { tokens: tokens(10_000 * i) }))
  }
  list.push(assistantMsg("msg_last", { tokens: lastTokens, tools: lastTools }))
  return list
}

describe("suggest-compact unit gating", () => {
  test("parseOptions falls back to defaults and merges valid partial overrides", () => {
    expect(parseOptions(undefined)).toEqual(DEFAULTS)
    expect(parseOptions("invalid")).toEqual(DEFAULTS)
    expect(
      parseOptions({
        subagent: { minTokens: 100_000, minRatio: 0.2 },
        topicSwitch: { cooldownSteps: 2 },
        rejectBackoffSteps: 4,
        requireExclusiveStep: false,
      }),
    ).toEqual({
      subagent: { minTokens: 100_000, minRatio: 0.2, cooldownSteps: 8 },
      primary: DEFAULTS.primary,
      topicSwitch: { minTokens: 60_000, minRatio: 0.1, cooldownSteps: 2 },
      rejectBackoffSteps: 4,
      minRemainingSteps: 2,
      requireExclusiveStep: false,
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
    ).toMatchObject({ allow: false, reason: "below_token_threshold", recordBackoff: true })

    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(140_000)),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: true, threshold: 140_000 })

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

    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(150_000, { read: 40_000, write: 5_000, output: 3_000, reasoning: 2_000 })),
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
    const withErroredStep = [
      ...makeHistory(7, tokens(250_000)),
      assistantMsg("msg_err", { error: { type: "provider.rate-limit" } }),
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
    ).toMatchObject({ allow: false, reason: "cooldown", completedSteps: 7 })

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
    ).toMatchObject({ allow: false, reason: "backoff", recordBackoff: false })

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
    ).toMatchObject({ allow: false, reason: "remaining_steps" })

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
    ).toMatchObject({ allow: false, reason: "stale_proposal", recordBackoff: false })
  })

  test("rejects concurrent tool failures and enforces requireExclusiveStep", () => {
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
        options: { ...DEFAULTS, requireExclusiveStep: false },
      }),
    ).toMatchObject({ allow: false, reason: "tool_failed" })

    // Parallel tool succeeded but requireExclusiveStep is true.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(250_000), [
          { id: "call_suggest", name: TOOL_NAME, status: "completed" },
          { id: "call_shell", name: "shell", status: "completed" },
        ]),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: DEFAULTS,
      }),
    ).toMatchObject({ allow: false, reason: "concurrent_tool" })

    // Allowed when requireExclusiveStep is false and all tools completed.
    expect(
      evaluateGate({
        proposal,
        messages: makeHistory(8, tokens(250_000), [
          { id: "call_suggest", name: TOOL_NAME, status: "completed" },
          { id: "call_shell", name: "shell", status: "completed" },
        ]),
        isSubagent: true,
        modelLimit: { context: 1_000_000 },
        step: 8,
        options: { ...DEFAULTS, requireExclusiveStep: false },
      }),
    ).toMatchObject({ allow: true })
  })

  test("buildFocusPrompt formats phase_complete and topic_switch prompts and caps preserve items at 10", () => {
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
  })
})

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
    ]),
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
      })
    }).pipe(Effect.provide(Layer.succeedContext(loc)))
  })

const mountPlugin = (location: Location.Ref, options: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const sdk = yield* SdkPlugins.Service
    const adapted = fromPromise(SuggestCompact)
    yield* sdk.register({
      id: adapted.id,
      effect: (ctx) => adapted.effect({ ...ctx, options }),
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
      const { session, location } = yield* createSession()
      yield* mountPlugin(location, {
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
        TestLLM.text("Phase 2 complete", "final-answer"),
      ]
      yield* TestLLM.Test.use((llm) =>
        llm.serve((request) => {
          requests.push(request)
          return responses.shift() ?? TestLLM.text("Unexpected", "unexpected")
        }),
      )

      const sessions = yield* Session.Service
      yield* sessions.prompt({ sessionID: session.id, text: "Execute multi-phase task" })
      yield* sessions.wait(session.id)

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
      expect(userTexts(requests[3])[0]).toContain("<summary>\n## Objective\n- Phase 1 done, now verify phase 2\n</summary>")

      const activeContext = yield* sessions.context(session.id)
      expect(activeContext).toMatchObject([
        { type: "compaction", status: "completed", reason: "manual" },
        { type: "assistant", content: [{ type: "text", text: "Phase 2 complete" }] },
        { type: "idle", outcome: "succeeded" },
      ])
    }),
  )

  it.live("rejects compaction when a concurrent tool fails or runs alongside suggest_compaction", () =>
    Effect.gen(function* () {
      const { session, location } = yield* createSession()
      yield* mountPlugin(location, {
        primary: { minTokens: 50_000, minRatio: 0.3, cooldownSteps: 1 },
        requireExclusiveStep: true,
        rejectBackoffSteps: 0,
      })

      const requests: LLMRequest[] = []
      const responses = [
        // Step 1: parallel call with a failing tool -> must NOT compact.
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
        // Step 2: parallel call with a succeeding tool -> rejected because requireExclusiveStep is true.
        toolCallWithUsage(
          [
            {
              id: "call_suggest_2",
              name: TOOL_NAME,
              input: {
                kind: "phase_complete",
                completed: "Fixed issue",
                next_work: "Continue",
              },
            },
            { id: "call_echo", name: "echo", input: { text: "ok" } },
          ],
          160_000,
        ),
        TestLLM.text("Recovered without premature compaction", "final-text"),
      ]
      yield* TestLLM.Test.use((llm) =>
        llm.serve((request) => {
          requests.push(request)
          return responses.shift() ?? TestLLM.text("Unexpected", "unexpected")
        }),
      )

      const sessions = yield* Session.Service
      yield* sessions.prompt({ sessionID: session.id, text: "Test concurrent races" })
      yield* sessions.wait(session.id)

      expect(requests).toHaveLength(3)
      const activeContext = yield* sessions.context(session.id)
      expect(activeContext.some((message) => message.type === "compaction")).toBe(false)
      expect(JSON.stringify(requests[1].messages)).toContain("shell failed")
    }),
  )

  it.live("applies subagent thresholds for child sessions and primary thresholds for root sessions", () =>
    Effect.gen(function* () {
      const { session: parent, location } = yield* createSession()
      const sessions = yield* Session.Service
      const child = yield* sessions.create({
        parentID: parent.id,
        title: "Subagent session",
        agent: Agent.ID.make("build"),
        model: modelRef,
      })
      yield* mountPlugin(location, {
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
      yield* sessions.prompt({ sessionID: parent.id, text: "Parent work" })
      yield* sessions.wait(parent.id)
      expect((yield* sessions.context(parent.id)).some((message) => message.type === "compaction")).toBe(false)

      // 150k tokens: above subagent (100k) so child DOES compact.
      const childResponses = queueFor(150_000, "child-compacted")
      yield* TestLLM.Test.use((llm) => llm.serve(() => childResponses.shift() ?? TestLLM.text("Done", "done")))
      yield* sessions.prompt({ sessionID: child.id, text: "Child work" })
      yield* sessions.wait(child.id)
      expect((yield* sessions.context(child.id)).some((message) => message.type === "compaction")).toBe(true)
    }),
  )

  it.live("recovers a persisted proposal from plugin storage after plugin reload", () =>
    Effect.gen(function* () {
      const { session, location } = yield* createSession()
      const sessions = yield* Session.Service
      const kv = yield* KV.Service
      const storage = PluginHost.storage(kv, SuggestCompact.id)

      // Run one initial turn with high token count to populate active epoch history.
      const seedResponses = [
        toolCallWithUsage([{ id: "call_seed", name: "echo", input: { text: "seed" } }], 160_000),
        TestLLM.textWithUsage("Seed done", "seed-done", 160_000),
      ]
      yield* TestLLM.Test.use((llm) => llm.serve(() => seedResponses.shift() ?? TestLLM.text("Done", "done")))
      yield* sessions.prompt({ sessionID: session.id, text: "Initial work" })
      yield* sessions.wait(session.id)

      const seededContext = yield* sessions.context(session.id)
      const assistant = seededContext.findLast((message) => message.type === "assistant")
      if (!assistant) throw new Error("Expected assistant message in seeded context")

      // Simulate a restart: proposal exists only in ctx.storage before a fresh plugin instance mounts.
      yield* storage.set(`proposal:${session.id}`, {
        assistantMessageID: assistant.id,
        toolCallID: "call_recovered",
        kind: "topic_switch",
        completed: "Finished initial topic",
        next_work: "Start unrelated new topic",
        recordedAt: Date.now(),
      })

      // Mount a fresh plugin instance with empty in-memory maps.
      yield* mountPlugin(location, {
        topicSwitch: { minTokens: 50_000, minRatio: 0.1, cooldownSteps: 1 },
        requireExclusiveStep: false,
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

      yield* sessions.prompt({ sessionID: session.id, text: "Unrelated new topic" })
      yield* sessions.wait(session.id)

      expect(requests).toHaveLength(2)
      expect(userTexts(requests[0]).some((text) => text.includes("Compaction focus (topic switch):"))).toBe(true)
      expect(userTexts(requests[1])[0]).toContain("Recovered compaction summary")
      expect(userTexts(requests[1])).toContain("Unrelated new topic")
      expect(yield* storage.get(`proposal:${session.id}`)).toBeUndefined()
    }),
  )
})
