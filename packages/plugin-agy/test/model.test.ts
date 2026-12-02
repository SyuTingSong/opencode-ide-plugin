import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { afterEach, describe, expect, test } from "bun:test"
import path from "node:path"
import { make } from "../src/acp.js"
import { KIND_HEADER, Model, SESSION_HEADER } from "../src/model.js"

const command = path.join(import.meta.dir, "fake-agy.ts")
const saved = new Map<string, string>()
const storage = {
  get: async (key: string) => saved.get(key),
  set: async (key: string, value: string) => void saved.set(key, value),
  remove: async (key: string) => void saved.delete(key),
}
const agents: ReturnType<typeof make>[] = []

afterEach(() => {
  agents.splice(0).forEach((agy) => agy.dispose())
  saved.clear()
})

async function run(
  allowed: boolean,
  headers: Record<string, string> = { [SESSION_HEADER]: "ses_1", [KIND_HEADER]: "primary" },
  files: Extract<LanguageModelV3Prompt[number]["content"][number], { type: "file" }>[] = [],
) {
  const agy = make({ storage, directory: process.cwd(), command })
  agents.push(agy)
  const model = new Model("acp", agy, { ask: async () => allowed })
  const { stream } = await model.doStream({
    headers,
    prompt: [
      { role: "user", content: [{ type: "text", text: "old" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: "hello" }, ...files] },
    ],
  })
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

describe("agy model", () => {
  test("streams agy's turn and sends only what is new since the last answer", async () => {
    const parts = await run(true)
    expect(parts.map((part) => part.type)).toEqual([
      "stream-start",
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "tool-call",
      "tool-result",
      "text-start",
      "text-delta",
      "text-end",
      "finish",
    ])
    expect(parts.find((part) => part.type === "text-delta")).toMatchObject({ delta: "echo:hello" })
    expect(parts.find((part) => part.type === "tool-call")).toMatchObject({
      toolName: "execute",
      providerExecuted: true,
    })
    expect(parts.find((part) => part.type === "tool-result")).toMatchObject({ result: "hi", isError: false })
    expect(parts.find((part) => part.type === "finish")).toMatchObject({
      finishReason: { unified: "stop" },
      usage: { inputTokens: { total: 10, cacheRead: 2 }, outputTokens: { total: 4, reasoning: 1 } },
    })
    expect(saved.get("acp-session:ses_1")).toBe("fake-0")
  })

  test("a refused permission reaches agy as a rejection", async () => {
    const parts = await run(false)
    expect(parts.find((part) => part.type === "tool-result")).toMatchObject({ result: "denied", isError: true })
  })

  test("refuses requests that are not the session's own turn", async () => {
    await expect(run(true, { [SESSION_HEADER]: "ses_1", [KIND_HEADER]: "title" })).rejects.toThrow("primary")
  })

  test("a released session resumes in a new agy process", async () => {
    const agy = make({ storage, directory: process.cwd(), command })
    agents.push(agy)
    const listener = { update: () => {}, permission: async () => ({ outcome: { outcome: "cancelled" as const } }) }
    await agy.prompt("ses_2", [{ type: "text", text: "one" }], listener, new AbortController().signal)
    await agy.release("ses_2")
    const second = await agy.prompt("ses_2", [{ type: "text", text: "two" }], listener, new AbortController().signal)
    expect(second.stopReason).toBe("end_turn")
    expect(saved.get("acp-session:ses_2")).toBe("fake-0")
  })

  test("passes images inline and other files by path", async () => {
    const png = Buffer.from("not really a png")
    const parts = await run(true, undefined, [
      { type: "file", mediaType: "image/png", filename: "a.png", data: png.toString("base64") },
      { type: "file", mediaType: "text/plain", filename: "note.txt", data: new TextEncoder().encode("kumquat") },
    ])
    expect(parts.find((part) => part.type === "text-delta")).toMatchObject({
      delta: `echo:hello[image image/png ${png.length}b][file note.txt kumquat]`,
    })
  })
})
