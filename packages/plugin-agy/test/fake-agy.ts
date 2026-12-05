#!/usr/bin/env bun
// Minimal ACP agent that stands in for `agy acp`: tracks configOptions, simulates model-dependent thought levels,
// and streams a thought, a tool call that needs permission, then a reply.
import {
  AgentSideConnection,
  ndJsonStream,
  type Agent,
  type PermissionOption,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type ToolCallContent,
  type ToolCallLocation,
  type ToolCallUpdate,
  type ToolKind,
} from "@agentclientprotocol/sdk"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { Readable, Writable } from "node:stream"

export interface FakeToolCall {
  toolCallId?: string
  kind?: ToolKind
  name?: string
  title?: string
  rawInput?: unknown
  locations?: ToolCallLocation[]
  content?: ToolCallContent[]
  requestToolCall?: Partial<ToolCallUpdate>
  options?: PermissionOption[]
  failedText?: string
}

export interface FakeAgyState {
  nextId?: number
  sessions: Record<string, { model: string; effort: string }>
  availableModels?: string[]
  effortsByModel?: Record<string, string[]>
  grouped?: boolean
  omitConfigOptions?: boolean
  ignoreValueChange?: boolean
  toolCall?: FakeToolCall
  permissionReplies?: Array<{ toolCallId: string; outcome: RequestPermissionResponse["outcome"] }>
  events: Array<
    | { sessionId: string; type: "new" | "resume" | "prompt"; text?: string }
    | { sessionId: string; type: "set_config"; configId: string; value: string }
  >
}

const DEFAULT_MODELS = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "claude-sonnet-5-5"]
const DEFAULT_EFFORTS: Record<string, string[]> = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-carbon": ["low", "medium", "high"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "claude-sonnet-5-5": ["low", "medium", "high"],
}

const stateFile = process.env.FAKE_AGY_STATE
let memory: FakeAgyState = { sessions: {}, events: [] }

function readState(): FakeAgyState {
  if (!stateFile || !existsSync(stateFile)) return memory
  return JSON.parse(readFileSync(stateFile, "utf8")) as FakeAgyState
}

function updateState<T>(fn: (state: FakeAgyState) => T): T {
  const state = readState()
  const result = fn(state)
  if (stateFile) writeFileSync(stateFile, JSON.stringify(state, null, 2))
  else memory = state
  return result
}

function effortsFor(state: FakeAgyState, model: string) {
  return state.effortsByModel?.[model] ?? DEFAULT_EFFORTS[model] ?? ["low", "medium", "high"]
}

function configOptions(state: FakeAgyState, current: { model: string; effort: string }): SessionConfigOption[] {
  const models = (state.availableModels ?? DEFAULT_MODELS).map((id) => ({ value: id, name: id }))
  const efforts = effortsFor(state, current.model).map((id) => ({ value: id, name: id }))
  return [
    {
      id: "model",
      name: "Model",
      type: "select",
      category: "model",
      currentValue: current.model,
      options: state.grouped ? [{ group: "models", name: "Models", options: models }] : models,
    },
    {
      id: "thought_level",
      name: "Thought level",
      type: "select",
      category: "thought_level",
      currentValue: current.effort,
      options: state.grouped ? [{ group: "efforts", name: "Efforts", options: efforts }] : efforts,
    },
  ]
}

const connection: AgentSideConnection = new AgentSideConnection(
  (conn): Agent => {
    return {
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      authenticate: async () => ({}),
      newSession: async () =>
        updateState((state) => {
          const index = state.nextId ?? Object.keys(state.sessions).length
          state.nextId = index + 1
          const sessionId = `fake-${index}`
          const current = { model: "gemini-4-neon", effort: "high" }
          state.sessions[sessionId] = current
          state.events.push({ sessionId, type: "new" })
          return state.omitConfigOptions ? { sessionId } : { sessionId, configOptions: configOptions(state, current) }
        }),
      resumeSession: async (params) =>
        updateState((state) => {
          const current = state.sessions[params.sessionId] ?? { model: "gemini-4-neon", effort: "high" }
          state.sessions[params.sessionId] = current
          state.events.push({ sessionId: params.sessionId, type: "resume" })
          return state.omitConfigOptions ? {} : { configOptions: configOptions(state, current) }
        }),
      setSessionConfigOption: async (params) =>
        updateState((state) => {
          const current = state.sessions[params.sessionId]
          if (!current) throw new Error(`Unknown session: ${params.sessionId}`)
          const value = String(params.value)
          state.events.push({ sessionId: params.sessionId, type: "set_config", configId: params.configId, value })
          if (params.configId === "model") {
            const models = state.availableModels ?? DEFAULT_MODELS
            if (!models.includes(value)) throw new Error(`Unknown model: ${value}`)
            if (!state.ignoreValueChange) {
              current.model = value
              if (!effortsFor(state, value).includes(current.effort)) current.effort = "high"
            }
          } else if (params.configId === "thought_level") {
            const efforts = effortsFor(state, current.model)
            if (!efforts.includes(value)) throw new Error(`Unsupported thought_level: ${value}`)
            if (!state.ignoreValueChange) current.effort = value
          } else {
            throw new Error(`Unknown configId: ${params.configId}`)
          }
          return { configOptions: configOptions(state, current) }
        }),
      closeSession: async () => ({}),
      cancel: async () => {},
      prompt: async (params) => {
        const text = params.prompt
          .map((part) => {
            if (part.type === "text") return part.text
            if (part.type === "image") return `[image ${part.mimeType} ${Buffer.from(part.data, "base64").length}b]`
            if (part.type === "resource_link") return `[file ${part.name} ${readFileSync(new URL(part.uri), "utf8")}]`
            return `[${part.type}]`
          })
          .join("")
        updateState((state) => {
          state.events.push({ sessionId: params.sessionId, type: "prompt", text })
        })
        const update = (value: Parameters<typeof conn.sessionUpdate>[0]["update"]) =>
          conn.sessionUpdate({ sessionId: params.sessionId, update: value })
        const script = readState().toolCall
        const toolCallId = script?.toolCallId ?? "t1"
        const options: PermissionOption[] = script?.options ?? [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ]
        await update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } })
        await update({
          sessionUpdate: "tool_call",
          toolCallId,
          title: script?.title ?? "echo hi",
          kind: script?.kind ?? "execute",
          ...(script?.name !== undefined ? { name: script.name } : {}),
          status: "pending",
          rawInput: script && "rawInput" in script ? script.rawInput : { cmd: "echo hi" },
          ...(script?.locations !== undefined ? { locations: script.locations } : {}),
          ...(script?.content !== undefined ? { content: script.content } : {}),
        })
        const reply = await conn.requestPermission({
          sessionId: params.sessionId,
          toolCall: script?.requestToolCall
            ? { toolCallId, ...script.requestToolCall }
            : { toolCallId, title: script?.title ?? "echo hi", kind: script?.kind ?? "execute" },
          options,
        })
        updateState((state) => {
          state.permissionReplies ??= []
          state.permissionReplies.push({ toolCallId, outcome: reply.outcome })
        })
        const selectedId = reply.outcome.outcome === "selected" ? reply.outcome.optionId : undefined
        const selected = selectedId ? options.find((item) => item.optionId === selectedId) : undefined
        const allowed = selected?.kind === "allow_once" || selected?.kind === "allow_always"
        const deniedText = script?.failedText ?? "denied"
        await update({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: allowed ? "completed" : "failed",
          content: [{ type: "content", content: { type: "text", text: allowed ? "hi" : deniedText } }],
        })
        await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `echo:${text}` } })
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14, thoughtTokens: 1, cachedReadTokens: 2 },
        }
      },
    }
  },
  ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>),
)
void connection
