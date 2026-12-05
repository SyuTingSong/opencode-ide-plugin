import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { PromptResponse, RequestPermissionRequest, SessionUpdate, ToolCallContent } from "@agentclientprotocol/sdk"
import type { Agy, SessionConfig } from "./acp.js"
import { mergeToolCall, type PermissionDecision, type ToolCallContext } from "./permission.js"
import { latestPrompt } from "./prompt.js"

export const PROVIDER = "agy"
export const KIND_HEADER = "x-opencode-agy-kind"
export const SESSION_HEADER = "x-opencode-session-id"
export const PARENT_SESSION_HEADER = "x-opencode-parent-session-id"
export const DEFAULT_MODEL = "gemini-4-neon"
export const DEFAULT_EFFORT = "high"

export const MODELS = [
  { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["low", "medium", "high"] },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh"] },
] as const

export type { PermissionDecision }

export interface Permissions {
  /** Evaluates a merged ACP tool call permission request and returns a structured decision. */
  readonly ask: (
    sessionID: string,
    request: RequestPermissionRequest,
    toolCall: ToolCallContext,
  ) => Promise<PermissionDecision>
}

export class Model implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = PROVIDER
  readonly supportedUrls = {}

  constructor(
    readonly modelId: string,
    readonly agy: Agy,
    readonly permissions: Permissions,
  ) {}

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error("agy only supports streaming")
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const headers = options.headers ?? {}
    const sessionID = headers[SESSION_HEADER]
    if (!sessionID) throw new Error("agy needs an OpenCode session")
    // Titles, compaction and stateless generation would otherwise start an agy turn with a prompt that is not the user's.
    if (headers[KIND_HEADER] !== "primary") throw new Error("agy only runs primary session requests")
    if (!headers[PARENT_SESSION_HEADER]) throw new Error("agy only runs subagent sessions")
    const config = resolveConfig(this.modelId, options.providerOptions?.[PROVIDER]?.effort)
    const prompt = await latestPrompt(options.prompt, sessionID)
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const toolCalls = new Map<string, ToolCallContext>()
    const deniedReasons = new Map<string, string>()
    const convert = translator(deniedReasons)
    let cancelled = false
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        void this.agy
          .prompt(
            sessionID,
            prompt,
            config,
            {
              update: (update) => {
                if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
                  toolCalls.set(update.toolCallId, mergeToolCall(toolCalls.get(update.toolCallId), update))
                }
                if (!cancelled) for (const part of convert.update(update)) controller.enqueue(part)
              },
              permission: async (request) => {
                const merged = mergeToolCall(toolCalls.get(request.toolCall.toolCallId), request.toolCall)
                toolCalls.set(merged.toolCallId, merged)
                const decision = await this.permissions
                  .ask(sessionID, request, merged)
                  .catch((): PermissionDecision => ({ outcome: "declined" }))
                if (decision.outcome !== "allow" && "reason" in decision && decision.reason) {
                  deniedReasons.set(merged.toolCallId, decision.reason)
                }
                // Never reply with allow_always/reject_always so OpenCode stays the single policy authority.
                const wanted = decision.outcome === "allow" ? "allow_once" : "reject_once"
                const option = request.options.find((item) => item.kind === wanted)
                return option
                  ? { outcome: { outcome: "selected", optionId: option.optionId } }
                  : { outcome: { outcome: "cancelled" } }
              },
            },
            signal,
          )
          .then(
            (response) => {
              if (cancelled) return
              for (const part of convert.finish(response)) controller.enqueue(part)
              controller.close()
            },
            (error) => {
              if (!cancelled) controller.error(error)
            },
          )
      },
      cancel: () => {
        cancelled = true
        abort.abort()
      },
    })
    return { stream }
  }
}

function translator(deniedReasons: ReadonlyMap<string, string>) {
  let counter = 0
  let open: { readonly type: "text" | "reasoning"; readonly id: string } | undefined
  const calls = new Map<string, string>()

  const close = (): LanguageModelV3StreamPart[] => {
    const current = open
    open = undefined
    return current ? [{ type: `${current.type}-end`, id: current.id }] : []
  }

  const block = (type: "text" | "reasoning", delta: string): LanguageModelV3StreamPart[] => {
    const parts = open?.type === type ? [] : close()
    if (open?.type !== type) {
      open = { type, id: `agy-${counter++}` }
      parts.push({ type: `${type}-start`, id: open.id })
    }
    parts.push({ type: `${type}-delta`, id: open.id, delta })
    return parts
  }

  return {
    update(update: SessionUpdate): LanguageModelV3StreamPart[] {
      switch (update.sessionUpdate) {
        case "agent_message_chunk":
          return update.content.type === "text" ? block("text", update.content.text) : []
        case "agent_thought_chunk":
          return update.content.type === "text" ? block("reasoning", update.content.text) : []
        case "tool_call":
        case "tool_call_update": {
          const parts = close()
          const name = ("name" in update && typeof update.name === "string" ? update.name : update.kind) ?? "tool"
          if (!calls.has(update.toolCallId)) {
            calls.set(update.toolCallId, name)
            parts.push({
              type: "tool-call",
              toolCallId: update.toolCallId,
              toolName: name,
              input: JSON.stringify(update.rawInput ?? {}),
              providerExecuted: true,
            })
          }
          if (update.status === "completed" || update.status === "failed") {
            const rawResult = output(update.content ?? undefined, update.rawOutput)
            const reason = update.status === "failed" ? deniedReasons.get(update.toolCallId) : undefined
            parts.push({
              type: "tool-result",
              toolCallId: update.toolCallId,
              toolName: calls.get(update.toolCallId) ?? name,
              result: formatToolResult(rawResult, reason),
              isError: update.status === "failed",
            })
          }
          return parts
        }
        default:
          return []
      }
    },
    finish(response: PromptResponse): LanguageModelV3StreamPart[] {
      return [
        ...close(),
        {
          type: "finish",
          finishReason: {
            unified:
              response.stopReason === "end_turn" ? "stop" : response.stopReason === "max_tokens" ? "length" : "other",
            raw: response.stopReason,
          },
          usage: usage(response),
        },
      ]
    },
  }
}

function formatToolResult(raw: string, deniedReason: string | undefined) {
  if (!deniedReason) return raw
  if (!raw || raw.trim().toLowerCase() === "denied") return deniedReason
  if (raw.includes(deniedReason)) return raw
  return `${raw}\n${deniedReason}`
}

function output(content: readonly ToolCallContent[] | undefined, raw: unknown) {
  const text = (content ?? [])
    .flatMap((item) => {
      if (item.type === "content") return item.content.type === "text" ? [item.content.text] : []
      if (item.type === "diff") return [`${item.path}\n${item.newText}`]
      return []
    })
    .join("\n")
  if (text) return text
  return raw === undefined || raw === null ? "" : typeof raw === "string" ? raw : JSON.stringify(raw)
}

function usage(response: PromptResponse): LanguageModelV3Usage {
  const input = response.usage?.inputTokens
  const read = response.usage?.cachedReadTokens ?? undefined
  const output = response.usage?.outputTokens
  const reasoning = response.usage?.thoughtTokens ?? undefined
  return {
    inputTokens: {
      total: input,
      noCache: input === undefined ? undefined : input - (read ?? 0),
      cacheRead: read,
      cacheWrite: response.usage?.cachedWriteTokens ?? undefined,
    },
    outputTokens: {
      total: output,
      reasoning,
      text: output === undefined ? undefined : output - (reasoning ?? 0),
    },
  }
}

function resolveConfig(modelId: string, rawEffort: unknown): SessionConfig {
  const model = MODELS.find((item) => item.id === modelId)
  if (!model) throw new Error(`Unsupported agy model: ${modelId}`)
  if (rawEffort !== undefined && typeof rawEffort !== "string") {
    throw new Error(`Unsupported effort for ${model.id}: ${String(rawEffort)}`)
  }
  const effort = rawEffort ?? DEFAULT_EFFORT
  if (!model.efforts.some((item) => item === effort)) {
    throw new Error(`Unsupported effort "${effort}" for ${model.id}. Allowed: ${model.efforts.join(", ")}`)
  }
  return { model: model.id, effort }
}
