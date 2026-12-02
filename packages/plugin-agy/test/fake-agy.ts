#!/usr/bin/env bun
// Minimal ACP agent that stands in for `agy acp`: streams a thought, a tool call that needs permission, then a reply.
import { AgentSideConnection, ndJsonStream, type Agent } from "@agentclientprotocol/sdk"
import { readFileSync } from "node:fs"
import { Readable, Writable } from "node:stream"

const sessions = new Set<string>()
const connection: AgentSideConnection = new AgentSideConnection(
  (conn): Agent => {
    return {
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      authenticate: async () => ({}),
      newSession: async () => {
        const sessionId = `fake-${sessions.size}`
        sessions.add(sessionId)
        return { sessionId }
      },
      resumeSession: async () => ({}),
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
        const update = (value: Parameters<typeof conn.sessionUpdate>[0]["update"]) =>
          conn.sessionUpdate({ sessionId: params.sessionId, update: value })
        await update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } })
        await update({
          sessionUpdate: "tool_call",
          toolCallId: "t1",
          title: "echo hi",
          kind: "execute",
          status: "pending",
          rawInput: { cmd: "echo hi" },
        })
        const reply = await conn.requestPermission({
          sessionId: params.sessionId,
          toolCall: { toolCallId: "t1", title: "echo hi", kind: "execute" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        })
        const allowed = reply.outcome.outcome === "selected" && reply.outcome.optionId === "allow"
        await update({
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status: allowed ? "completed" : "failed",
          content: [{ type: "content", content: { type: "text", text: allowed ? "hi" : "denied" } }],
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
