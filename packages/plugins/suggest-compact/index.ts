import { define, type Context } from "@opencode/plugin/effect/plugin"
import type { SessionStep } from "@opencode/plugin/effect/session"
import { Effect, Ref, Schema } from "effect"

/**
 * Suggest Compact: reimplements the former core built-in `suggest_compact` as a
 * standalone plugin. The tool only records a signal; the session step hook
 * evaluates it at the next safe step boundary and the engine reuses its safe
 * compaction path.
 */

export const DEFAULT_MIN_TOKENS = 100_000
export const DEFAULT_COOLDOWN_STEPS = 15
export const DESCRIPTION_VERSION = "turn-start-v1"

const description = [
  "Suggest compacting this session's context when a finished stage will not be needed in detail for what comes next.",
  "Two allowed moments: (a) At the start of a turn, before your first tool call, check whether the user's new request is a different topic, repository, directory, or phase from the previous turn.",
  "If it is, call this first, alone is fine, then continue with the new work in this turn.",
  "(b) Mid-task, when a stage just closed and the next stage is clearly different, call it in the same step as the next stage's first real tool call.",
  "Do not call it as the last action of a turn: after calling it you must keep working, and the engine ignores a solo call made after the first step of a turn.",
  "Do not call it when the new request continues the same topic, in a subagent task, in a polling or watch loop, more than once per turn, mid-debugging, or right after a checkpoint.",
  "The engine may ignore a suggestion below a context threshold or during cooldown; that is not a rejection.",
  "Self-check: with the new request in view, will the finished stage's details be needed for what comes next? If not, compact.",
].join(" ")

// Env knobs keep the MVP thresholds tunable without a rebuild.
const envNumber = (name: string, fallback: number) => {
  const raw = process.env[name]
  const value = raw === undefined ? Number.NaN : Number(raw)
  return Number.isFinite(value) ? value : fallback
}

/**
 * Fallback for cores whose `SessionStep` predates `contextTokens`: the
 * serialized request divided by four. English-shaped and blind to CJK, so the
 * engine's own estimate is preferred whenever the event carries it.
 */
const estimateTokens = (event: SessionStep) => Math.round(JSON.stringify(event.request).length / 4)

type Observed = { estTokens: number; stepsSinceCompaction: number | undefined }

const stepsSince = (event: SessionStep) => {
  const lastCompactionIndex = event.entries.findLastIndex(
    (entry) => entry.type === "compaction" && entry.status === "completed",
  )
  if (lastCompactionIndex === -1) return undefined
  return event.entries.slice(lastCompactionIndex + 1).filter((entry) => entry.type === "assistant").length
}

const thousands = (tokens: number) => `${Math.round(tokens / 1000)}k`

// The reply tells the model where it stands against the gates and asks it to
// keep working: a bare acknowledgement read as a turn-ending ritual.
const acceptance =
  "The engine applies it only at the start of a turn or when paired with a real tool call in the same step; a turn-end call is ignored."
const reply = (state: Observed | undefined, minTokens: number, cooldownSteps: number) => {
  const keepWorking = "Continue working; do not suggest again for this stage."
  if (state === undefined) return `Recorded. ${acceptance} ${keepWorking}`
  const context = `context ≈ ${thousands(state.estTokens)}`
  if (state.stepsSinceCompaction !== undefined && state.stepsSinceCompaction < cooldownSteps)
    return `Recorded, but ignored: the last compaction was ${state.stepsSinceCompaction} steps ago (cooldown ${cooldownSteps}; ${context}). ${keepWorking}`
  if (state.estTokens < minTokens)
    return `Recorded, but ignored (${context}; suggestions below ${thousands(minTokens)} are not acted on). ${keepWorking}`
  return `Recorded (${context}). ${acceptance} ${keepWorking}`
}

export default define({
  id: "suggest-compact",
  effect: Effect.fn("SuggestCompact.Plugin")(function* (ctx: Context) {
    const minTokens = envNumber("OPENCODE_SUGGEST_MIN_TOKENS", DEFAULT_MIN_TOKENS)
    const cooldownSteps = envNumber("OPENCODE_SUGGEST_COOLDOWN_STEPS", DEFAULT_COOLDOWN_STEPS)
    const pending = yield* Ref.make(new Set<string>())
    // Last observed boundary per session, so the tool can tell the model where
    // it stands against the gates.
    const latest = yield* Ref.make(new Map<string, Observed>())

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name: "suggest_compact",
          // Without options, a plugin tool defaults into the Code Mode catalog
          // and is callable only through `execute`; keep this one native.
          options: { codemode: false },
          description,
          input: Schema.Struct({}),
          output: Schema.Struct({ received: Schema.Boolean }),
          execute: (_, context) =>
            Effect.gen(function* () {
              yield* Ref.update(pending, (set) => {
                const next = new Set(set)
                next.add(context.sessionID)
                return next
              })
              yield* Effect.logInfo("suggest_compact requested", { sessionID: context.sessionID })
              // Compaction is decided later by the engine (cooldown and token
              // gates); the model must not read a quiet step as a rejection.
              const state = (yield* Ref.get(latest)).get(context.sessionID)
              return {
                output: { received: true },
                content: reply(state, minTokens, cooldownSteps),
              }
            }),
        }),
      )
      .pipe(Effect.orDie)

    // A stale module loads this line without the current version when a local
    // plugin is symlinked; the log makes an outdated description visible.
    yield* Effect.logInfo("suggest-compact registered", { descriptionVersion: DESCRIPTION_VERSION })

    yield* ctx.session.hook("step", (event) =>
      Effect.gen(function* () {
        // Cooldown counts provider steps recorded after the last completed
        // compaction entry, derived from history on every boundary. Anchoring on
        // an in-memory counter stamped when a suggestion happens to be observed
        // measures distance zero and rejects the first post-compaction
        // suggestion, and loses the window entirely across a server restart.
        const stepsSinceCompaction = stepsSince(event)
        const estTokens = event.contextTokens ?? estimateTokens(event)
        yield* Ref.update(latest, (map) => new Map(map).set(event.sessionID, { estTokens, stepsSinceCompaction }))
        // Leave an already-requested compaction alone and keep any pending signal.
        if (event.result?.compact) return
        // A suggestion recorded after the previous turn ended is stale: only a
        // call made as the first action of a turn (its next boundary is step 2)
        // or one paired with a real tool call in the same step is acted on. The
        // end-of-turn call is discarded instead of compacting before the answer.
        if (event.step === 1) {
          yield* Ref.update(pending, (set) => {
            if (!set.has(event.sessionID)) return set
            const next = new Set(set)
            next.delete(event.sessionID)
            return next
          })
          return
        }
        // A rejected suggestion is consumed; the model may suggest again later.
        const requested = yield* Ref.modify(pending, (set) => {
          const has = set.has(event.sessionID)
          if (!has) return [false, set]
          const next = new Set(set)
          next.delete(event.sessionID)
          return [true, next]
        })
        if (!requested) return

        // The call is the latest assistant message in the projected history;
        // the boundary after a first-step call is step 2.
        const suggestion = event.entries.findLast(
          (entry) =>
            entry.type === "assistant" &&
            entry.content.some((part) => part.type === "tool" && part.name === "suggest_compact"),
        )
        const paired =
          suggestion?.type === "assistant" &&
          suggestion.content.some((part) => part.type === "tool" && part.name !== "suggest_compact")
        const turnStart = event.step === 2
        const allowed = turnStart || paired
        const inCooldown = stepsSinceCompaction !== undefined && stepsSinceCompaction < cooldownSteps
        const accepted = allowed && !inCooldown && estTokens >= minTokens
        yield* Effect.logInfo("suggest_compact evaluated", {
          sessionID: event.sessionID,
          step: event.step,
          agent: event.agent,
          estTokens,
          approved: accepted,
          stepsSinceCompaction,
          turnStart,
          paired,
        })
        if (!accepted) return
        // The engine reuses its safe compaction path; "suggest" keeps parity
        // with the reason it surfaced before the migration.
        event.result = { compact: true, reason: "suggest" }
      }),
    )
  }),
})
