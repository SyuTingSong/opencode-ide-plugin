import { Plugin } from "@opencode/plugin"
import type { SessionCompaction, SessionContext } from "@opencode/plugin/promise/session"
import { Option, Schema } from "effect"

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
  readonly requireExclusiveStep?: boolean
}

export interface ResolvedOptions {
  readonly subagent: ThresholdProfile
  readonly primary: ThresholdProfile
  readonly topicSwitch: ThresholdProfile
  readonly rejectBackoffSteps: number
  readonly minRemainingSteps: number
  readonly requireExclusiveStep: boolean
}

export const DEFAULTS: ResolvedOptions = {
  subagent: { minTokens: 140_000, minRatio: 0.25, cooldownSteps: 8 },
  primary: { minTokens: 200_000, minRatio: 0.3, cooldownSteps: 6 },
  topicSwitch: { minTokens: 60_000, minRatio: 0.1, cooldownSteps: 3 },
  rejectBackoffSteps: 3,
  minRemainingSteps: 2,
  requireExclusiveStep: true,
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
  requireExclusiveStep: Schema.optionalKey(Schema.Boolean),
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
- Never call \`${TOOL_NAME}\` in parallel with file-editing, shell, or other tools—call it alone in its own step.

Suggestions are evaluated automatically at the next safe step boundary; treat the tool confirmation neutrally and proceed with your planned next work.`

interface RejectionRecord {
  readonly step: number
  readonly epochStartID: string | undefined
}

interface SessionState {
  stepsSinceCompaction?: number
  lastRejected?: RejectionRecord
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
  readonly state: { readonly status: string }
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

export type GateRejectReason =
  | "stale_proposal"
  | "tool_failed"
  | "concurrent_tool"
  | "already_compacted"
  | "remaining_steps"
  | "cooldown"
  | "backoff"
  | "below_token_threshold"

export type GateDecision =
  | {
      readonly allow: true
      readonly completedSteps: number
      readonly currentTokens: number
      readonly threshold: number
      readonly epochStartID: string | undefined
    }
  | {
      readonly allow: false
      readonly reason: GateRejectReason
      readonly completedSteps: number
      readonly epochStartID: string | undefined
      readonly recordBackoff: boolean
    }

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
    requireExclusiveStep: value.requireExclusiveStep ?? DEFAULTS.requireExclusiveStep,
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

export function totalTokens(tokens: GateTokens) {
  return tokens.input + tokens.cache.read + tokens.cache.write + tokens.output + tokens.reasoning
}

export function inputWindow(limit: { readonly context: number; readonly input?: number }) {
  return limit.input && limit.context ? Math.min(limit.input, limit.context) : limit.input || limit.context
}

function isToolPart(part: { readonly type: string }): part is GateToolPart {
  return part.type === "tool" && "state" in part && "id" in part && "name" in part
}

function isAssistantMessage(
  message: GateMessage,
): message is Extract<GateMessage, { readonly type: "assistant" }> {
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

export function evaluateGate(input: GateInput): GateDecision {
  const epochStartID = input.messages[0]?.id
  const completedSteps = input.messages.filter(
    (message) => isAssistantMessage(message) && message.error === undefined,
  ).length

  const reject = (reason: GateRejectReason, recordBackoff = true): GateDecision => ({
    allow: false,
    reason,
    completedSteps,
    epochStartID,
    recordBackoff,
  })

  const assistantIndex = input.messages.findIndex(
    (message) => isAssistantMessage(message) && message.id === input.proposal.assistantMessageID,
  )
  if (assistantIndex === -1) return reject("stale_proposal", false)
  const assistant = input.messages[assistantIndex]
  if (!isAssistantMessage(assistant) || assistant.error !== undefined) return reject("stale_proposal", false)

  const superseded = input.messages
    .slice(assistantIndex + 1)
    .some((message) => message.type === "user" || message.type === "synthetic" || message.type === "assistant")
  if (superseded) return reject("stale_proposal", false)

  const tools = assistant.content.filter(isToolPart)
  if (tools.some((tool) => tool.state.status !== "completed")) return reject("tool_failed")

  if (
    input.options.requireExclusiveStep &&
    tools.some((tool) => tool.name !== TOOL_NAME || tool.id !== input.proposal.toolCallID)
  ) {
    return reject("concurrent_tool")
  }

  if (input.messages.at(-1)?.type === "compaction") return reject("already_compacted", false)

  if (input.maxSteps !== undefined && input.maxSteps - input.step < input.options.minRemainingSteps) {
    return reject("remaining_steps")
  }

  const profile =
    input.proposal.kind === "topic_switch"
      ? input.options.topicSwitch
      : input.isSubagent
        ? input.options.subagent
        : input.options.primary

  if (completedSteps < profile.cooldownSteps) return reject("cooldown")

  if (
    input.lastRejected !== undefined &&
    input.lastRejected.epochStartID === epochStartID &&
    completedSteps - input.lastRejected.step < input.options.rejectBackoffSteps
  ) {
    return reject("backoff", false)
  }

  const latest = input.messages.findLast(
    (message) =>
      isAssistantMessage(message) &&
      message.error === undefined &&
      message.tokens !== undefined &&
      totalTokens(message.tokens) > 0,
  )
  const currentTokens =
    latest && isAssistantMessage(latest) && latest.tokens && matchesMeasurement(latest, input.model, input.agent)
      ? totalTokens(latest.tokens)
      : 0
  const window = input.modelLimit ? inputWindow(input.modelLimit) : undefined
  const threshold =
    window !== undefined && window > 0
      ? Math.min(profile.minTokens, Math.floor(window * profile.minRatio))
      : profile.minTokens

  if (currentTokens < threshold) return reject("below_token_threshold")

  return {
    allow: true,
    completedSteps,
    currentTokens,
    threshold,
    epochStartID,
  }
}

export function buildFocusPrompt(proposal: Proposal) {
  const preserveLines =
    proposal.preserve && proposal.preserve.length > 0
      ? `\nMust preserve verbatim (files, decisions, symbols, constraints):\n${proposal.preserve
          .slice(0, MAX_PRESERVE_ITEMS)
          .map((item) => `- ${item}`)
          .join("\n")}`
      : ""

  if (proposal.kind === "topic_switch") {
    return [
      "Compaction focus (topic switch):",
      `Condense the concluding topic aggressively to only essential background: ${proposal.completed}`,
      `Prioritize preparing the next agent for the new topic under \`## Next Move\`: ${proposal.next_work}${preserveLines}`,
    ].join("\n")
  }

  return [
    "Compaction focus (phase complete):",
    `Consolidate outcomes and verified artifacts from the completed phase: ${proposal.completed}`,
    `Record the upcoming work clearly under \`## Next Move\`: ${proposal.next_work}${preserveLines}`,
  ].join("\n")
}

function appendGuidance(event: Pick<SessionContext, "system" | "tools">) {
  if (!event.tools[TOOL_NAME]) return
  const first = event.system[0]
  if (!first || first.text.includes(GUIDANCE)) return
  event.system[0] = { ...first, text: `${first.text}\n\n${GUIDANCE}` }
}

function appendFocusMessage(event: SessionCompaction, proposal: Proposal) {
  const text = buildFocusPrompt(proposal)
  event.messages.push({
    role: "user",
    content: [{ type: "text", text }],
  })
}

export default Plugin.define({
  id: "opencode.suggest-compact",
  async setup(ctx) {
    const config = parseOptions(ctx.options)
    const sessions = new Map<string, SessionState>()
    const pendingProposals = new Map<string, Proposal>()
    const activeCompactionFocus = new Map<string, Proposal>()

    const getState = (sessionID: string) => {
      const existing = sessions.get(sessionID)
      if (existing) return existing
      const created: SessionState = {}
      sessions.set(sessionID, created)
      return created
    }

    const hydrateProposals = async () => {
      let after: string | undefined
      while (true) {
        const page = await ctx.storage
          .scan({ prefix: PROPOSAL_PREFIX, ...(after ? { after } : {}) })
          .catch(() => undefined)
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
    }

    const clearProposal = async (sessionID: string, proposal: Proposal) => {
      if (pendingProposals.get(sessionID) === proposal) {
        pendingProposals.delete(sessionID)
      }
      await ctx.storage.remove(proposalKey(sessionID)).catch(() => undefined)
    }

    let hydrated = await hydrateProposals()

    const minPossibleCooldown = (kind: CompactionKind) =>
      kind === "topic_switch"
        ? config.topicSwitch.cooldownSteps
        : Math.min(config.primary.cooldownSteps, config.subagent.cooldownSteps)

    await ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_NAME,
        options: { codemode: false },
        description:
          "Suggest compacting conversation context at a clean semantic boundary (after finishing and verifying a logical phase, or on a topic switch). Never call when finishing the task or in parallel with other tools.",
        input: SuggestCompactionInput,
        output: SuggestCompactionOutput,
        execute: async (input, context) => {
          const state = sessions.get(context.sessionID)
          if (state?.stepsSinceCompaction !== undefined) {
            const projectedSteps = state.stepsSinceCompaction + 1
            if (projectedSteps < minPossibleCooldown(input.kind)) {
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
              return {
                output: { recorded: false, reason: "backoff" },
                content:
                  "Compaction suggestion skipped (a recent suggestion was declined). Continue directly with next_work.",
              }
            }
          }

          const preserve = input.preserve?.slice(0, MAX_PRESERVE_ITEMS)
          const proposal: Proposal = {
            assistantMessageID: context.messageID,
            toolCallID: context.id,
            kind: input.kind,
            completed: input.completed,
            next_work: input.next_work,
            ...(preserve && preserve.length > 0 ? { preserve } : {}),
            recordedAt: Date.now(),
          }
          pendingProposals.set(context.sessionID, proposal)
          await ctx.storage.set(proposalKey(context.sessionID), proposal).catch(() => undefined)

          return {
            output: { recorded: true },
            content:
              "Compaction suggestion recorded. It will be evaluated at the next safe step boundary once all current tools succeed.",
          }
        },
      })
    })

    // Keep system[0] identical between regular steps and compaction requests so prompt caches hit.
    await ctx.session.hook("context", (event) => {
      appendGuidance(event)
    })

    await ctx.session.hook("compaction", (event) => {
      appendGuidance(event)
      const focus = activeCompactionFocus.get(event.sessionID)
      if (!focus) return
      activeCompactionFocus.delete(event.sessionID)
      appendFocusMessage(event, focus)
    })

    await ctx.session.hook("experimental.step.before", async (event) => {
      if (!hydrated) hydrated = await hydrateProposals()
      const stored = pendingProposals.get(event.sessionID)
      if (!stored) return

      const fetched = await Promise.all([
        ctx.session.context({ sessionID: event.sessionID }),
        ctx.session.get({ sessionID: event.sessionID }),
        ctx.model.list(),
      ]).catch(() => undefined)
      if (!fetched) return

      const [messages, session, models] = fetched
      const model = models.data.find(
        (item) => item.providerID === event.model.providerID && item.id === event.model.id,
      )
      const existingState = sessions.get(event.sessionID)
      const decision = evaluateGate({
        proposal: stored,
        messages,
        isSubagent: session.parentID !== undefined,
        agent: event.agent,
        model: event.model,
        modelLimit: model?.limit,
        step: event.step,
        maxSteps: event.maxSteps,
        lastRejected: existingState?.lastRejected,
        options: config,
      })

      if (!decision.allow) {
        if (decision.reason !== "stale_proposal" || existingState !== undefined) {
          const state = existingState ?? getState(event.sessionID)
          state.stepsSinceCompaction = decision.completedSteps
          if (decision.recordBackoff) {
            state.lastRejected = { step: decision.completedSteps, epochStartID: decision.epochStartID }
          }
        }
        await clearProposal(event.sessionID, stored)
        return
      }

      const state = existingState ?? getState(event.sessionID)
      state.stepsSinceCompaction = decision.completedSteps
      activeCompactionFocus.set(event.sessionID, stored)
      const admitted = await ctx.session
        .compact({ sessionID: event.sessionID, delivery: "steer" })
        .then(
          () => true,
          () => false,
        )
      if (!admitted) {
        activeCompactionFocus.delete(event.sessionID)
        return
      }
      await clearProposal(event.sessionID, stored)
    })

    const controller = new AbortController()
    const stream = ctx.event.subscribe({
      types: ["session.step.ended", "session.compaction.ended", "session.deleted"],
      signal: controller.signal,
    })

    void (async () => {
      for await (const event of stream) {
        if (event.type === "session.step.ended") {
          const state = sessions.get(event.data.sessionID)
          if (state?.stepsSinceCompaction !== undefined) {
            state.stepsSinceCompaction++
          }
          continue
        }
        if (event.type === "session.compaction.ended") {
          const hadFocus = activeCompactionFocus.delete(event.data.sessionID)
          if (hadFocus || sessions.has(event.data.sessionID)) {
            sessions.set(event.data.sessionID, { stepsSinceCompaction: 0 })
          }
          continue
        }
        if (event.type === "session.deleted") {
          sessions.delete(event.data.sessionID)
          pendingProposals.delete(event.data.sessionID)
          activeCompactionFocus.delete(event.data.sessionID)
          await ctx.storage.remove(proposalKey(event.data.sessionID)).catch(() => undefined)
        }
      }
    })().catch(() => undefined)

    return () => {
      controller.abort()
    }
  },
})
