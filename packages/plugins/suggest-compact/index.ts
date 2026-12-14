import { Plugin } from "@opencode/plugin/effect"
import type { SessionCompaction, SessionContext } from "@opencode/plugin/effect/session"
import { Cause, Clock, Effect, Option, Schema, Stream } from "effect"

export const PLUGIN_ID = "opencode.suggest-compact"
export const TOOL_NAME = "suggest_compaction"

export interface ThresholdProfile {
  readonly minTokens: number
  readonly minRatio: number
  readonly cooldownSteps: number
}

export interface Options {
  readonly subagent?: Partial<ThresholdProfile>
  readonly primary?: Partial<ThresholdProfile>
  readonly topicSwitch?: Partial<ThresholdProfile>
  readonly rejectBackoffSteps?: number
  readonly minRemainingSteps?: number
}

export interface ResolvedOptions {
  readonly subagent: ThresholdProfile
  readonly primary: ThresholdProfile
  readonly topicSwitch: ThresholdProfile
  readonly rejectBackoffSteps: number
  readonly minRemainingSteps: number
}

export const DEFAULTS: ResolvedOptions = {
  subagent: { minTokens: 140_000, minRatio: 0.25, cooldownSteps: 8 },
  primary: { minTokens: 200_000, minRatio: 0.3, cooldownSteps: 6 },
  topicSwitch: { minTokens: 60_000, minRatio: 0.1, cooldownSteps: 3 },
  rejectBackoffSteps: 3,
  minRemainingSteps: 2,
}

const CompactionKind = Schema.Literals(["phase_complete", "topic_switch"])
export type CompactionKind = typeof CompactionKind.Type

const SuggestCompactionInput = Schema.Struct({
  kind: CompactionKind.annotate({
    description:
      "Reason for suggesting compaction: 'phase_complete' after finishing and verifying a logical work phase, or 'topic_switch' when pivoting to an unrelated new topic.",
  }),
  completed: Schema.String.annotate({
    description: "Brief summary of the completed work phase or the concluding previous topic.",
  }),
  next_work: Schema.String.annotate({
    description:
      "Concrete next work to perform after compaction. Never call this tool if the task is finished and you are ready to deliver a final response.",
  }),
  preserve: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Critical file paths, decisions, symbols, or constraints that must survive compaction (at most 10).",
  }),
})

const SuggestCompactionOutput = Schema.Struct({
  recorded: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
})

const StoredProposal = Schema.Struct({
  assistantMessageID: Schema.String,
  toolCallID: Schema.String,
  kind: CompactionKind,
  completed: Schema.String,
  next_work: Schema.String,
  preserve: Schema.optionalKey(Schema.Array(Schema.String)),
  recordedAt: Schema.Finite,
})
export type Proposal = typeof StoredProposal.Type

const PartialProfileSchema = Schema.Struct({
  minTokens: Schema.optionalKey(Schema.Finite),
  minRatio: Schema.optionalKey(Schema.Finite),
  cooldownSteps: Schema.optionalKey(Schema.Finite),
})

const OptionsSchema = Schema.Struct({
  subagent: Schema.optionalKey(PartialProfileSchema),
  primary: Schema.optionalKey(PartialProfileSchema),
  topicSwitch: Schema.optionalKey(PartialProfileSchema),
  rejectBackoffSteps: Schema.optionalKey(Schema.Finite),
  minRemainingSteps: Schema.optionalKey(Schema.Finite),
})

const decodeOptions = Schema.decodeUnknownOption(OptionsSchema)
const decodeProposal = Schema.decodeUnknownOption(StoredProposal)

const MAX_PRESERVE_ITEMS = 10

export const GUIDANCE = `## Context Compaction Suggestions

You have access to the \`${TOOL_NAME}\` tool to suggest compacting conversation context at clean semantic boundaries.

When to call \`${TOOL_NAME}\`:
- \`phase_complete\`: In a long multi-stage task (especially as a subagent), right after finishing and verifying a self-contained logical phase and immediately before starting the next phase.
- \`topic_switch\`: When the user switches to an unrelated new topic, before diving into the new topic.

When NOT to call \`${TOOL_NAME}\`:
- Never call it when the task is complete and you are ready to give your final response or report back to the user or parent session.
- Never call it mid-phase (for example after edits that have not been verified yet, or while investigating a failing test or error).

Suggestions are evaluated automatically at the next safe step boundary; treat the tool confirmation neutrally and proceed with your planned next work.`

interface RejectionRecord {
  readonly step: number
  readonly epochStartID: string | undefined
}

interface SessionState {
  stepsSinceCompaction?: number
  lastRejected?: RejectionRecord
}

interface InFlightCompaction {
  readonly proposal: Proposal
  readonly profile: GateProfileName
  readonly isSubagent: boolean
  readonly tokensBefore: number
  readonly threshold: number
  readonly window: number | undefined
}

interface PendingPostCompaction {
  readonly assistantMessageID: string
  readonly toolCallID: string
  readonly kind: CompactionKind
  readonly profile: GateProfileName
  readonly isSubagent: boolean
  readonly tokensBefore: number
}

export interface GateModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

export interface GateTokens {
  readonly input: number
  readonly output: number
  readonly reasoning: number
  readonly cache: {
    readonly read: number
    readonly write: number
  }
}

export interface GateToolPart {
  readonly type: "tool"
  readonly id: string
  readonly name: string
  readonly state: {
    readonly status: string
    readonly metadata?: Readonly<Record<string, unknown>>
  }
}

export type GateMessage =
  | {
      readonly id: string
      readonly type: "assistant"
      readonly content: ReadonlyArray<{ readonly type: string } | GateToolPart>
      readonly agent?: string
      readonly model?: GateModelRef
      readonly tokens?: GateTokens
      readonly error?: unknown
    }
  | {
      readonly id: string
      readonly type: "compaction"
    }
  | {
      readonly id: string
      readonly type: string
    }

export interface GateInput {
  readonly proposal: Proposal
  readonly messages: ReadonlyArray<GateMessage>
  readonly isSubagent: boolean
  readonly agent?: string
  readonly model?: GateModelRef
  readonly modelLimit?: { readonly context: number; readonly input?: number }
  readonly step: number
  readonly maxSteps?: number
  readonly lastRejected?: RejectionRecord
  readonly options: ResolvedOptions
}

export type GateProfileName = "subagent" | "primary" | "topic_switch"

export type FocusMode = "full" | "preserve_only" | "topic_only" | "none"

export type StaleProposalDetail = "not_in_epoch" | "assistant_error" | "superseded"

export type GateRejectReason =
  | "stale_proposal"
  | "tool_failed"
  | "already_compacted"
  | "remaining_steps"
  | "cooldown"
  | "backoff"
  | "no_matching_measurement"
  | "below_token_threshold"

export interface GateRejectDetails {
  readonly detail?: StaleProposalDetail
  readonly failedTools?: ReadonlyArray<string>
  readonly step?: number
  readonly maxSteps?: number
  readonly minRemainingSteps?: number
  readonly lastRejectedStep?: number
  readonly rejectBackoffSteps?: number
  readonly currentTokens?: number
  readonly threshold?: number
  readonly window?: number
}

export type GateDecision =
  | {
      readonly allow: true
      readonly profile: GateProfileName
      readonly completedSteps: number
      readonly cooldownSteps: number
      readonly currentTokens: number
      readonly threshold: number
      readonly window: number | undefined
      readonly epochStartID: string | undefined
      readonly concurrentTools: ReadonlyArray<string>
      readonly focusMode: FocusMode
    }
  | ({
      readonly allow: false
      readonly reason: GateRejectReason
      readonly profile: GateProfileName
      readonly completedSteps: number
      readonly cooldownSteps: number
      readonly epochStartID: string | undefined
      readonly recordBackoff: boolean
    } & GateRejectDetails)

const PROPOSAL_PREFIX = "proposal:"
const proposalKey = (sessionID: string) => `${PROPOSAL_PREFIX}${sessionID}`

export function parseOptions(raw: unknown): ResolvedOptions {
  const parsed = decodeOptions(raw)
  if (Option.isNone(parsed)) return DEFAULTS
  const value = parsed.value
  return {
    subagent: mergeProfile(DEFAULTS.subagent, value.subagent),
    primary: mergeProfile(DEFAULTS.primary, value.primary),
    topicSwitch: mergeProfile(DEFAULTS.topicSwitch, value.topicSwitch),
    rejectBackoffSteps: nonNegativeInt(value.rejectBackoffSteps, DEFAULTS.rejectBackoffSteps),
    minRemainingSteps: nonNegativeInt(value.minRemainingSteps, DEFAULTS.minRemainingSteps),
  }
}

function mergeProfile(base: ThresholdProfile, override: Partial<ThresholdProfile> | undefined): ThresholdProfile {
  if (!override) return base
  return {
    minTokens: nonNegativeInt(override.minTokens, base.minTokens),
    minRatio:
      override.minRatio !== undefined && override.minRatio > 0 && override.minRatio <= 1
        ? override.minRatio
        : base.minRatio,
    cooldownSteps: nonNegativeInt(override.cooldownSteps, base.cooldownSteps),
  }
}

function nonNegativeInt(value: number | undefined, fallback: number) {
  if (value === undefined || value < 0) return fallback
  return Math.floor(value)
}

export function promptTokens(tokens: GateTokens) {
  return tokens.input + tokens.cache.read + tokens.cache.write
}

export function totalTokens(tokens: GateTokens) {
  return promptTokens(tokens) + tokens.output + tokens.reasoning
}

export function inputWindow(limit: { readonly context: number; readonly input?: number }) {
  return limit.input && limit.context ? Math.min(limit.input, limit.context) : limit.input || limit.context
}

function isToolPart(part: { readonly type: string }): part is GateToolPart {
  return part.type === "tool" && "state" in part && "id" in part && "name" in part
}

function isToolFailed(tool: GateToolPart) {
  if (tool.state.status !== "completed") return true
  const metadata = tool.state.metadata
  if (!metadata) return false
  if (typeof metadata.exit === "number" && metadata.exit !== 0) return true
  if (typeof metadata.signal === "string" && metadata.signal.length > 0) return true
  if (metadata.timeout === true || metadata.killed === true) return true
  return false
}

function isAssistantMessage(message: GateMessage): message is Extract<GateMessage, { readonly type: "assistant" }> {
  return message.type === "assistant" && "content" in message
}

function matchesMeasurement(
  message: Extract<GateMessage, { readonly type: "assistant" }>,
  model: GateModelRef | undefined,
  agent: string | undefined,
) {
  if (model !== undefined) {
    if (
      message.model === undefined ||
      message.model.providerID !== model.providerID ||
      message.model.id !== model.id ||
      message.model.variant !== model.variant
    ) {
      return false
    }
  }
  if (agent !== undefined && message.agent !== agent) return false
  return true
}

function selectProfile(input: Pick<GateInput, "proposal" | "isSubagent" | "options">) {
  if (input.proposal.kind === "topic_switch") {
    return { name: "topic_switch" as const, profile: input.options.topicSwitch }
  }
  if (input.isSubagent) {
    return { name: "subagent" as const, profile: input.options.subagent }
  }
  return { name: "primary" as const, profile: input.options.primary }
}

export function evaluateGate(input: GateInput): GateDecision {
  const epochStartID = input.messages[0]?.id
  const completedSteps = input.messages.filter(
    (message) => isAssistantMessage(message) && message.error === undefined,
  ).length
  const selected = selectProfile(input)
  const profile = selected.profile

  const reject = (reason: GateRejectReason, recordBackoff = true, details: GateRejectDetails = {}): GateDecision => ({
    allow: false,
    reason,
    profile: selected.name,
    completedSteps,
    cooldownSteps: profile.cooldownSteps,
    epochStartID,
    recordBackoff,
    ...details,
  })

  const assistantIndex = input.messages.findIndex(
    (message) => isAssistantMessage(message) && message.id === input.proposal.assistantMessageID,
  )
  if (assistantIndex === -1) return reject("stale_proposal", false, { detail: "not_in_epoch" })
  const assistant = input.messages[assistantIndex]
  if (!isAssistantMessage(assistant) || assistant.error !== undefined) {
    return reject("stale_proposal", false, { detail: "assistant_error" })
  }

  const superseded = input.messages
    .slice(assistantIndex + 1)
    .some((message) => message.type === "user" || message.type === "synthetic" || message.type === "assistant")
  if (superseded) return reject("stale_proposal", false, { detail: "superseded" })

  const tools = assistant.content.filter(isToolPart)
  const failedTools = tools.filter(isToolFailed).map((tool) => tool.name)
  if (failedTools.length > 0) return reject("tool_failed", true, { failedTools })

  const concurrentTools = tools
    .filter((tool) => tool.name !== TOOL_NAME || tool.id !== input.proposal.toolCallID)
    .map((tool) => tool.name)

  if (input.messages.at(-1)?.type === "compaction") return reject("already_compacted", false)

  if (input.maxSteps !== undefined && input.maxSteps - input.step < input.options.minRemainingSteps) {
    return reject("remaining_steps", true, {
      step: input.step,
      maxSteps: input.maxSteps,
      minRemainingSteps: input.options.minRemainingSteps,
    })
  }

  if (completedSteps < profile.cooldownSteps) return reject("cooldown")

  if (
    input.lastRejected !== undefined &&
    input.lastRejected.epochStartID === epochStartID &&
    completedSteps - input.lastRejected.step < input.options.rejectBackoffSteps
  ) {
    return reject("backoff", false, {
      lastRejectedStep: input.lastRejected.step,
      rejectBackoffSteps: input.options.rejectBackoffSteps,
    })
  }

  const latest = input.messages.findLast(
    (message) =>
      isAssistantMessage(message) &&
      message.error === undefined &&
      message.tokens !== undefined &&
      promptTokens(message.tokens) > 0,
  )
  const window = input.modelLimit ? inputWindow(input.modelLimit) : undefined
  const threshold =
    window !== undefined && window > 0
      ? Math.min(profile.minTokens, Math.floor(window * profile.minRatio))
      : profile.minTokens

  if (
    !latest ||
    !isAssistantMessage(latest) ||
    !latest.tokens ||
    !matchesMeasurement(latest, input.model, input.agent)
  ) {
    return reject("no_matching_measurement", true, {
      threshold,
      ...(window !== undefined ? { window } : {}),
    })
  }

  const currentTokens = promptTokens(latest.tokens)
  if (currentTokens < threshold) {
    return reject("below_token_threshold", true, {
      currentTokens,
      threshold,
      ...(window !== undefined ? { window } : {}),
    })
  }

  const hasPreserve = (input.proposal.preserve?.length ?? 0) > 0
  const focusMode: FocusMode =
    concurrentTools.length === 0
      ? "full"
      : hasPreserve
        ? "preserve_only"
        : input.proposal.kind === "topic_switch"
          ? "topic_only"
          : "none"

  return {
    allow: true,
    profile: selected.name,
    completedSteps,
    cooldownSteps: profile.cooldownSteps,
    currentTokens,
    threshold,
    window,
    epochStartID,
    concurrentTools,
    focusMode,
  }
}

export function buildFocusPrompt(proposal: Proposal, options?: { readonly narrative?: boolean }) {
  const preserveItems = proposal.preserve?.slice(0, MAX_PRESERVE_ITEMS) ?? []
  const preserveBlock =
    preserveItems.length > 0
      ? `Must preserve verbatim (files, decisions, symbols, constraints):\n${preserveItems.map((item) => `- ${item}`).join("\n")}`
      : undefined

  if (options?.narrative === false) {
    if (proposal.kind === "topic_switch") {
      return [
        "Compaction focus (topic switch):",
        "Condense the earlier topic aggressively to only essential background and keep context needed for the new topic.",
        ...(preserveBlock ? [preserveBlock] : []),
      ].join("\n")
    }
    if (!preserveBlock) return undefined
    return ["Compaction focus (phase complete):", preserveBlock].join("\n")
  }

  if (proposal.kind === "topic_switch") {
    return [
      "Compaction focus (topic switch):",
      `Condense the concluding topic aggressively to only essential background: ${proposal.completed}`,
      `Prioritize preparing the next agent for the new topic under \`## Next Move\`: ${proposal.next_work}`,
      ...(preserveBlock ? [preserveBlock] : []),
    ].join("\n")
  }

  return [
    "Compaction focus (phase complete):",
    `Consolidate outcomes and verified artifacts from the completed phase: ${proposal.completed}`,
    `Record the upcoming work clearly under \`## Next Move\`: ${proposal.next_work}`,
    ...(preserveBlock ? [preserveBlock] : []),
  ].join("\n")
}

function appendGuidance(event: Pick<SessionContext, "system" | "tools">) {
  if (!event.tools[TOOL_NAME]) return
  const first = event.system[0]
  if (!first || first.text.includes(GUIDANCE)) return
  event.system[0] = { ...first, text: `${first.text}\n\n${GUIDANCE}` }
}

function appendFocusMessage(event: SessionCompaction, text: string) {
  event.messages.push({
    role: "user",
    content: [{ type: "text", text }],
  })
}

function formatModelRef(model: GateModelRef) {
  const base = `${model.providerID}/${model.id}`
  return model.variant ? `${base}:${model.variant}` : base
}

function rejectLogFields(decision: Extract<GateDecision, { readonly allow: false }>) {
  return {
    reason: decision.reason,
    ...(decision.detail !== undefined ? { detail: decision.detail } : {}),
    profile: decision.profile,
    recordBackoff: decision.recordBackoff,
    completedSteps: decision.completedSteps,
    cooldownSteps: decision.cooldownSteps,
    ...(decision.currentTokens !== undefined ? { currentTokens: decision.currentTokens } : {}),
    ...(decision.threshold !== undefined ? { threshold: decision.threshold } : {}),
    ...(decision.window !== undefined ? { window: decision.window } : {}),
    ...(decision.step !== undefined ? { step: decision.step } : {}),
    ...(decision.maxSteps !== undefined ? { maxSteps: decision.maxSteps } : {}),
    ...(decision.minRemainingSteps !== undefined ? { minRemainingSteps: decision.minRemainingSteps } : {}),
    ...(decision.lastRejectedStep !== undefined ? { lastRejectedStep: decision.lastRejectedStep } : {}),
    ...(decision.rejectBackoffSteps !== undefined ? { rejectBackoffSteps: decision.rejectBackoffSteps } : {}),
    ...(decision.failedTools !== undefined ? { failedTools: decision.failedTools.join(",") } : {}),
  }
}

function catchLogged<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  phase: string,
  extra: Record<string, unknown>,
  fallback: A,
): Effect.Effect<A, never, R> {
  return effect.pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("suggest_compact.error", { plugin: PLUGIN_ID, phase, ...extra, cause }).pipe(
            Effect.as(fallback),
          ),
    ),
  )
}

export default Plugin.define({
  id: PLUGIN_ID,
  effect: Effect.fn("SuggestCompact.setup")(function* (ctx) {
    const config = parseOptions(ctx.options)
    const sessions = new Map<string, SessionState>()
    const pendingProposals = new Map<string, Proposal>()
    const activeCompactionFocus = new Map<string, string>()
    const inFlightCompaction = new Map<string, InFlightCompaction>()
    const pendingPostCompaction = new Map<string, PendingPostCompaction>()
    const untriggeredLogged = new WeakSet<Proposal>()

    const getState = (sessionID: string) => {
      const existing = sessions.get(sessionID)
      if (existing) return existing
      const created: SessionState = {}
      sessions.set(sessionID, created)
      return created
    }

    const hydrateProposals = Effect.fn("SuggestCompact.hydrateProposals")(function* () {
      let after: string | undefined
      while (true) {
        const page = yield* catchLogged(
          ctx.storage.scan({ prefix: PROPOSAL_PREFIX, ...(after ? { after } : {}) }),
          "hydrate",
          {},
          undefined,
        )
        if (!page) return false
        page.entries.forEach((entry) => {
          if (!entry.key.startsWith(PROPOSAL_PREFIX)) return
          const sessionID = entry.key.slice(PROPOSAL_PREFIX.length)
          if (pendingProposals.has(sessionID)) return
          const parsed = decodeProposal(entry.value)
          if (Option.isSome(parsed)) pendingProposals.set(sessionID, parsed.value)
        })
        if (!page.next) return true
        after = page.next
      }
    })

    const clearProposal = (sessionID: string, proposal: Proposal) => {
      if (pendingProposals.get(sessionID) === proposal) {
        pendingProposals.delete(sessionID)
      }
      return catchLogged(ctx.storage.remove(proposalKey(sessionID)), "storage_remove", { sessionID }, undefined)
    }

    let hydrated = yield* hydrateProposals()

    const minPossibleCooldown = (kind: CompactionKind) =>
      kind === "topic_switch"
        ? config.topicSwitch.cooldownSteps
        : Math.min(config.primary.cooldownSteps, config.subagent.cooldownSteps)

    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_NAME,
        options: { codemode: false },
        description:
          "Suggest compacting conversation context at a clean semantic boundary (after finishing and verifying a logical phase, or on a topic switch). Never call when finishing the task.",
        input: SuggestCompactionInput,
        output: SuggestCompactionOutput,
        execute: (input, context) =>
          Effect.gen(function* () {
            const state = sessions.get(context.sessionID)
            if (state?.stepsSinceCompaction !== undefined) {
              const projectedSteps = state.stepsSinceCompaction + 1
              const requiredCooldown = minPossibleCooldown(input.kind)
              if (projectedSteps < requiredCooldown) {
                yield* Effect.logInfo("suggest_compact.precheck_skipped", {
                  plugin: PLUGIN_ID,
                  sessionID: context.sessionID,
                  assistantMessageID: context.messageID,
                  toolCallID: context.id,
                  kind: input.kind,
                  reason: "cooldown",
                  projectedSteps,
                  requiredSteps: requiredCooldown,
                })
                return {
                  output: { recorded: false, reason: "cooldown" },
                  content:
                    "Compaction suggestion skipped (too few steps since the last compaction). Continue directly with next_work.",
                }
              }
              if (
                state.lastRejected !== undefined &&
                projectedSteps - state.lastRejected.step < config.rejectBackoffSteps
              ) {
                yield* Effect.logInfo("suggest_compact.precheck_skipped", {
                  plugin: PLUGIN_ID,
                  sessionID: context.sessionID,
                  assistantMessageID: context.messageID,
                  toolCallID: context.id,
                  kind: input.kind,
                  reason: "backoff",
                  projectedSteps,
                  lastRejectedStep: state.lastRejected.step,
                  rejectBackoffSteps: config.rejectBackoffSteps,
                })
                return {
                  output: { recorded: false, reason: "backoff" },
                  content:
                    "Compaction suggestion skipped (a recent suggestion was declined). Continue directly with next_work.",
                }
              }
            }

            const preserve = input.preserve?.slice(0, MAX_PRESERVE_ITEMS)
            const recordedAt = yield* Clock.currentTimeMillis
            const proposal: Proposal = {
              assistantMessageID: context.messageID,
              toolCallID: context.id,
              kind: input.kind,
              completed: input.completed,
              next_work: input.next_work,
              ...(preserve && preserve.length > 0 ? { preserve } : {}),
              recordedAt,
            }
            pendingProposals.set(context.sessionID, proposal)
            yield* catchLogged(
              ctx.storage.set(proposalKey(context.sessionID), proposal),
              "storage_set",
              { sessionID: context.sessionID, toolCallID: context.id },
              undefined,
            )
            yield* Effect.logInfo("suggest_compact.proposed", {
              plugin: PLUGIN_ID,
              sessionID: context.sessionID,
              assistantMessageID: context.messageID,
              toolCallID: context.id,
              kind: input.kind,
              preserveCount: preserve?.length ?? 0,
            })

            return {
              output: { recorded: true },
              content:
                "Compaction suggestion recorded. It will be evaluated at the next safe step boundary once all current tools succeed.",
            }
          }),
      })
    })

    // Keep system[0] identical between regular steps and compaction requests so prompt caches hit.
    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        appendGuidance(event)
      }),
    )

    yield* ctx.session.hook("compaction", (event) =>
      Effect.sync(() => {
        appendGuidance(event)
        const focus = activeCompactionFocus.get(event.sessionID)
        if (!focus) return
        activeCompactionFocus.delete(event.sessionID)
        appendFocusMessage(event, focus)
      }),
    )

    yield* ctx.session.hook("experimental.step.before", (event) =>
      Effect.gen(function* () {
        if (!hydrated) hydrated = yield* hydrateProposals()
        const stored = pendingProposals.get(event.sessionID)
        if (!stored) return

        const fetched = yield* catchLogged(
          Effect.all([
            ctx.session.context({ sessionID: event.sessionID }),
            ctx.session.get({ sessionID: event.sessionID }),
            ctx.model.list(),
          ]),
          "gate_fetch",
          { sessionID: event.sessionID, toolCallID: stored.toolCallID },
          undefined,
        )
        if (!fetched) return

        const [messages, session, models] = fetched
        const model = models.data.find(
          (item) => item.providerID === event.model.providerID && item.id === event.model.id,
        )
        const isSubagent = session.parentID !== undefined
        const existingState = sessions.get(event.sessionID)
        const decision = evaluateGate({
          proposal: stored,
          messages,
          isSubagent,
          agent: event.agent,
          model: event.model,
          modelLimit: model?.limit,
          step: event.step,
          maxSteps: event.maxSteps,
          lastRejected: existingState?.lastRejected,
          options: config,
        })

        const baseLog = {
          plugin: PLUGIN_ID,
          sessionID: event.sessionID,
          assistantMessageID: stored.assistantMessageID,
          toolCallID: stored.toolCallID,
          kind: stored.kind,
          isSubagent,
          agent: event.agent,
          model: formatModelRef(event.model),
        }

        if (!decision.allow) {
          if (decision.reason !== "stale_proposal" || existingState !== undefined) {
            const state = existingState ?? getState(event.sessionID)
            state.stepsSinceCompaction = decision.completedSteps
            if (decision.recordBackoff) {
              state.lastRejected = { step: decision.completedSteps, epochStartID: decision.epochStartID }
            }
          }
          yield* Effect.logInfo("suggest_compact.gate_rejected", {
            ...baseLog,
            ...rejectLogFields(decision),
          })
          yield* clearProposal(event.sessionID, stored)
          return
        }

        const state = existingState ?? getState(event.sessionID)
        state.stepsSinceCompaction = decision.completedSteps
        const focusText = buildFocusPrompt(stored, { narrative: decision.focusMode === "full" })
        if (focusText !== undefined) {
          activeCompactionFocus.set(event.sessionID, focusText)
        }
        inFlightCompaction.set(event.sessionID, {
          proposal: stored,
          profile: decision.profile,
          isSubagent,
          tokensBefore: decision.currentTokens,
          threshold: decision.threshold,
          window: decision.window,
        })
        const admitted = yield* catchLogged(
          ctx.session.compact({ sessionID: event.sessionID, delivery: "steer" }).pipe(Effect.as(true)),
          "compact_admit",
          { sessionID: event.sessionID, toolCallID: stored.toolCallID },
          false,
        )
        if (!admitted) {
          activeCompactionFocus.delete(event.sessionID)
          inFlightCompaction.delete(event.sessionID)
          return
        }
        yield* Effect.logInfo("suggest_compact.gate_allowed", {
          ...baseLog,
          profile: decision.profile,
          focusMode: decision.focusMode,
          ...(decision.concurrentTools.length > 0 ? { concurrentTools: decision.concurrentTools.join(",") } : {}),
          completedSteps: decision.completedSteps,
          cooldownSteps: decision.cooldownSteps,
          currentTokens: decision.currentTokens,
          threshold: decision.threshold,
          ...(decision.window !== undefined ? { window: decision.window } : {}),
          step: event.step,
          ...(event.maxSteps !== undefined ? { maxSteps: event.maxSteps } : {}),
        })
        yield* clearProposal(event.sessionID, stored)
      }),
    )

    yield* ctx.event
      .subscribe({
        types: [
          "session.step.ended",
          "session.compaction.ended",
          "session.compaction.failed",
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted",
          "session.deleted",
        ],
      })
      .pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const sessionID = event.data.sessionID
            if (event.type === "session.step.ended") {
              const state = sessions.get(sessionID)
              if (state?.stepsSinceCompaction !== undefined) {
                state.stepsSinceCompaction++
              }
              const post = pendingPostCompaction.get(sessionID)
              if (!post) return
              pendingPostCompaction.delete(sessionID)
              const tokensAfter = promptTokens(event.data.tokens)
              const hasMeasurement = tokensAfter > 0 && post.tokensBefore > 0
              yield* Effect.logInfo("suggest_compact.compaction_post_step", {
                plugin: PLUGIN_ID,
                sessionID,
                assistantMessageID: event.data.assistantMessageID,
                sourceAssistantMessageID: post.assistantMessageID,
                toolCallID: post.toolCallID,
                kind: post.kind,
                profile: post.profile,
                isSubagent: post.isSubagent,
                tokensBefore: post.tokensBefore,
                tokensAfter,
                ...(hasMeasurement
                  ? {
                      tokensSaved: post.tokensBefore - tokensAfter,
                      compressionRatio: Number((tokensAfter / post.tokensBefore).toFixed(4)),
                    }
                  : {}),
              })
              return
            }

            if (event.type === "session.compaction.ended") {
              const hadFocus = activeCompactionFocus.delete(sessionID)
              const inFlight = event.data.reason === "manual" ? inFlightCompaction.get(sessionID) : undefined
              if (inFlight) {
                inFlightCompaction.delete(sessionID)
                const compactionTokens = event.data.tokens ? totalTokens(event.data.tokens) : undefined
                yield* Effect.logInfo("suggest_compact.compaction_ended", {
                  plugin: PLUGIN_ID,
                  sessionID,
                  assistantMessageID: inFlight.proposal.assistantMessageID,
                  toolCallID: inFlight.proposal.toolCallID,
                  kind: inFlight.proposal.kind,
                  profile: inFlight.profile,
                  isSubagent: inFlight.isSubagent,
                  tokensBefore: inFlight.tokensBefore,
                  summaryChars: event.data.text.length,
                  ...(compactionTokens !== undefined ? { compactionTokens } : {}),
                  ...(event.data.cost !== undefined ? { compactionCost: event.data.cost } : {}),
                })
                pendingPostCompaction.set(sessionID, {
                  assistantMessageID: inFlight.proposal.assistantMessageID,
                  toolCallID: inFlight.proposal.toolCallID,
                  kind: inFlight.proposal.kind,
                  profile: inFlight.profile,
                  isSubagent: inFlight.isSubagent,
                  tokensBefore: inFlight.tokensBefore,
                })
              }
              if (!inFlight) {
                pendingPostCompaction.delete(sessionID)
              }
              if (inFlight || hadFocus || sessions.has(sessionID)) {
                sessions.set(sessionID, { stepsSinceCompaction: 0 })
              }
              return
            }

            if (event.type === "session.compaction.failed") {
              if (event.data.reason !== "manual") return
              const inFlight = inFlightCompaction.get(sessionID)
              if (!inFlight) return
              inFlightCompaction.delete(sessionID)
              activeCompactionFocus.delete(sessionID)
              yield* Effect.logWarning("suggest_compact.compaction_failed", {
                plugin: PLUGIN_ID,
                sessionID,
                assistantMessageID: inFlight.proposal.assistantMessageID,
                toolCallID: inFlight.proposal.toolCallID,
                kind: inFlight.proposal.kind,
                profile: inFlight.profile,
                isSubagent: inFlight.isSubagent,
                tokensBefore: inFlight.tokensBefore,
                errorType: event.data.error.type,
                errorMessage: event.data.error.message,
              })
              return
            }

            if (
              event.type === "session.execution.succeeded" ||
              event.type === "session.execution.failed" ||
              event.type === "session.execution.interrupted"
            ) {
              const pending = pendingProposals.get(sessionID)
              if (!pending || untriggeredLogged.has(pending)) return
              untriggeredLogged.add(pending)
              const outcome =
                event.type === "session.execution.succeeded"
                  ? "succeeded"
                  : event.type === "session.execution.failed"
                    ? "failed"
                    : "interrupted"
              yield* Effect.logInfo("suggest_compact.proposal_untriggered", {
                plugin: PLUGIN_ID,
                sessionID,
                assistantMessageID: pending.assistantMessageID,
                toolCallID: pending.toolCallID,
                kind: pending.kind,
                outcome,
              })
              return
            }

            if (event.type === "session.deleted") {
              sessions.delete(sessionID)
              pendingProposals.delete(sessionID)
              activeCompactionFocus.delete(sessionID)
              inFlightCompaction.delete(sessionID)
              pendingPostCompaction.delete(sessionID)
              yield* catchLogged(ctx.storage.remove(proposalKey(sessionID)), "storage_remove", { sessionID }, undefined)
            }
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("suggest_compact.error", { plugin: PLUGIN_ID, phase: "event_stream", cause }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
})
