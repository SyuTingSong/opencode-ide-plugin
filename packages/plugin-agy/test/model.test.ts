import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { make } from "../src/acp.js"
import {
  DEFAULT_MODEL,
  KIND_HEADER,
  Model,
  MODELS,
  PARENT_SESSION_HEADER,
  type PermissionDecision,
  type Permissions,
  PROVIDER,
  SESSION_HEADER,
} from "../src/model.js"
import type { ToolCallContext } from "../src/permission.js"
import type { FakeAgyState } from "./fake-agy.js"

const command = path.join(import.meta.dir, "fake-agy.ts")
const saved = new Map<string, string>()
const storage = {
  get: async (key: string) => saved.get(key),
  set: async (key: string, value: string) => void saved.set(key, value),
  remove: async (key: string) => void saved.delete(key),
}
const agents: ReturnType<typeof make>[] = []
let stateDir = ""
let stateFile = ""

beforeEach(async () => {
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-test-"))
  stateFile = path.join(stateDir, "state.json")
  await writeState({ sessions: {}, events: [] })
  process.env.FAKE_AGY_STATE = stateFile
})

afterEach(async () => {
  agents.splice(0).forEach((agy) => agy.dispose())
  saved.clear()
  delete process.env.FAKE_AGY_STATE
  if (stateDir) await fs.rm(stateDir, { recursive: true, force: true })
})

async function writeState(state: FakeAgyState) {
  await Bun.write(stateFile, JSON.stringify(state, null, 2))
}

async function readState(): Promise<FakeAgyState> {
  return (await Bun.file(stateFile).json()) as FakeAgyState
}

function subagentHeaders(sessionID = "ses_1", parentSessionID = "ses_parent"): Record<string, string> {
  return {
    [SESSION_HEADER]: sessionID,
    [KIND_HEADER]: "primary",
    [PARENT_SESSION_HEADER]: parentSessionID,
  }
}

function makeAgy() {
  const agy = make({ storage, directory: process.cwd(), command })
  agents.push(agy)
  return agy
}

async function runWith(
  agy: ReturnType<typeof make>,
  options: {
    readonly modelId?: string
    readonly effort?: string
    readonly allowed?: boolean
    readonly decision?: PermissionDecision
    readonly ask?: Permissions["ask"]
    readonly headers?: Record<string, string>
    readonly files?: Extract<LanguageModelV3Prompt[number]["content"][number], { type: "file" }>[]
    readonly text?: string
  } = {},
) {
  const decision: PermissionDecision =
    options.decision ?? (options.allowed === false ? { outcome: "declined" } : { outcome: "allow" })
  const model = new Model(options.modelId ?? DEFAULT_MODEL, agy, {
    ask: options.ask ?? (async () => decision),
  })
  const { stream } = await model.doStream({
    headers: options.headers ?? subagentHeaders(),
    providerOptions: options.effort === undefined ? undefined : { [PROVIDER]: { effort: options.effort } },
    prompt: [
      { role: "user", content: [{ type: "text", text: "old" }] },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
      { role: "user", content: [{ type: "text", text: options.text ?? "hello" }, ...(options.files ?? [])] },
    ],
  })
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

async function run(
  allowed: boolean,
  headers: Record<string, string> = subagentHeaders(),
  files: Extract<LanguageModelV3Prompt[number]["content"][number], { type: "file" }>[] = [],
) {
  return runWith(makeAgy(), { allowed, headers, files })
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

  test("merges prior tool_call fields into requestPermission before asking", async () => {
    await writeState({
      sessions: {},
      events: [],
      toolCall: {
        toolCallId: "t_merge",
        kind: "read",
        name: "read_file",
        title: "Read package.json",
        rawInput: { path: "package.json" },
        locations: [{ path: "/repo/package.json" }],
        requestToolCall: { title: "Read package.json" },
      },
    })
    let seen: ToolCallContext | undefined
    await runWith(makeAgy(), {
      ask: async (_sessionID, _request, toolCall) => {
        seen = toolCall
        return { outcome: "allow" }
      },
    })
    expect(seen).toEqual({
      toolCallId: "t_merge",
      kind: "read",
      name: "read_file",
      title: "Read package.json",
      rawInput: { path: "package.json" },
      locations: [{ path: "/repo/package.json" }],
      content: undefined,
    })
  })

  test("only replies with allow_once or reject_once, never allow_always or reject_always", async () => {
    const options = [
      { optionId: "always", name: "Allow always", kind: "allow_always" as const },
      { optionId: "once", name: "Allow once", kind: "allow_once" as const },
      { optionId: "reject_all", name: "Reject always", kind: "reject_always" as const },
      { optionId: "reject_one", name: "Reject once", kind: "reject_once" as const },
    ]
    await writeState({ sessions: {}, events: [], toolCall: { options } })
    await runWith(makeAgy(), { decision: { outcome: "allow" } })
    expect((await readState()).permissionReplies).toEqual([
      { toolCallId: "t1", outcome: { outcome: "selected", optionId: "once" } },
    ])

    await writeState({ sessions: {}, events: [], toolCall: { options } })
    await runWith(makeAgy(), { decision: { outcome: "blocked", reason: "Blocked by policy" } })
    expect((await readState()).permissionReplies).toEqual([
      { toolCallId: "t1", outcome: { outcome: "selected", optionId: "reject_one" } },
    ])
  })

  test("returns cancelled instead of falling back to allow_always or reject_always", async () => {
    const onlyAlways = [
      { optionId: "always", name: "Allow always", kind: "allow_always" as const },
      { optionId: "reject_all", name: "Reject always", kind: "reject_always" as const },
    ]
    await writeState({ sessions: {}, events: [], toolCall: { options: onlyAlways } })
    await runWith(makeAgy(), { decision: { outcome: "allow" } })
    expect((await readState()).permissionReplies).toEqual([{ toolCallId: "t1", outcome: { outcome: "cancelled" } }])

    await writeState({ sessions: {}, events: [], toolCall: { options: onlyAlways } })
    await runWith(makeAgy(), { decision: { outcome: "declined" } })
    expect((await readState()).permissionReplies).toEqual([{ toolCallId: "t1", outcome: { outcome: "cancelled" } }])
  })

  test("surfaces blocked or corrected rejection reasons in tool-result", async () => {
    const parts = await runWith(makeAgy(), {
      decision: { outcome: "blocked", reason: "Blocked by organization policy" },
    })
    expect(parts.find((part) => part.type === "tool-result")).toMatchObject({
      result: "Blocked by organization policy",
      isError: true,
    })

    await writeState({
      sessions: {},
      events: [],
      toolCall: { failedText: "Tool call rejected" },
    })
    const corrected = await runWith(makeAgy(), {
      decision: { outcome: "corrected", reason: "Use bun test instead" },
    })
    expect(corrected.find((part) => part.type === "tool-result")).toMatchObject({
      result: "Tool call rejected\nUse bun test instead",
      isError: true,
    })
  })

  test("configures model before thought_level and both before prompt", async () => {
    const agy = makeAgy()
    await runWith(agy, { modelId: "gemini-4-neon", effort: "xhigh" })
    const neonState = await readState()
    expect(neonState.events).toEqual([
      { sessionId: "fake-0", type: "new" },
      { sessionId: "fake-0", type: "set_config", configId: "thought_level", value: "xhigh" },
      { sessionId: "fake-0", type: "prompt", text: "hello" },
    ])
    expect(neonState.sessions["fake-0"]).toEqual({ model: "gemini-4-neon", effort: "xhigh" })

    await runWith(agy, {
      modelId: "gemini-4-hydrogen",
      effort: "xhigh",
      headers: subagentHeaders("ses_h"),
    })
    const state = await readState()
    expect(state.events.filter((event) => event.sessionId === "fake-1")).toEqual([
      { sessionId: "fake-1", type: "new" },
      { sessionId: "fake-1", type: "set_config", configId: "model", value: "gemini-4-hydrogen" },
      { sessionId: "fake-1", type: "set_config", configId: "thought_level", value: "xhigh" },
      { sessionId: "fake-1", type: "prompt", text: "hello" },
    ])
  })

  test("allows Carbon + high and rejects Carbon + xhigh before prompt", async () => {
    const agy = makeAgy()
    await runWith(agy, { modelId: "gemini-4-carbon", effort: "high" })
    const afterOk = await readState()
    expect(afterOk.sessions["fake-0"]).toEqual({ model: "gemini-4-carbon", effort: "high" })

    await expect(
      runWith(agy, { modelId: "gemini-4-carbon", effort: "xhigh", headers: subagentHeaders("ses_bad") }),
    ).rejects.toThrow('Unsupported effort "xhigh" for gemini-4-carbon')
    const afterFail = await readState()
    expect(afterFail.events).toEqual(afterOk.events)
    expect(saved.has("acp-session:ses_bad")).toBe(false)
  })

  test("defaults effort to high when omitted", async () => {
    await runWith(makeAgy(), { modelId: "gemini-4-carbon" })
    const state = await readState()
    expect(state.sessions["fake-0"]).toEqual({ model: "gemini-4-carbon", effort: "high" })
  })

  test.each(["claude-sonnet-5-5", "orchestrator", "acp", "unknown-model"])(
    "rejects unsupported model %s before prompt",
    async (modelId) => {
      await expect(runWith(makeAgy(), { modelId })).rejects.toThrow(`Unsupported agy model: ${modelId}`)
      const state = await readState()
      expect(state.events).toEqual([])
      expect(saved.size).toBe(0)
    },
  )

  test("refuses primary requests without a parent session header before creating an ACP session", async () => {
    const attachmentDir = path.join(os.tmpdir(), "opencode-agy", "ses_main")
    await fs.rm(attachmentDir, { recursive: true, force: true })
    await expect(
      runWith(makeAgy(), {
        headers: { [SESSION_HEADER]: "ses_main", [KIND_HEADER]: "primary" },
        files: [{ type: "file", mediaType: "text/plain", filename: "secret.txt", data: Buffer.from("no") }],
      }),
    ).rejects.toThrow("agy only runs subagent sessions")
    const state = await readState()
    expect(state.events).toEqual([])
    expect(saved.size).toBe(0)
    await expect(fs.access(attachmentDir)).rejects.toThrow()
  })

  test("allows subagent requests with a parent session header", async () => {
    const parts = await runWith(makeAgy(), {
      modelId: "gemini-4-hydrogen",
      effort: "medium",
      headers: subagentHeaders("ses_child", "ses_parent"),
    })
    expect(parts.find((part) => part.type === "text-delta")).toMatchObject({ delta: "echo:hello" })
  })

  test.each(["title", "generate", "compaction"])(
    "refuses non-primary %s requests even with parent header",
    async (kind) => {
      await expect(
        runWith(makeAgy(), {
          headers: {
            [SESSION_HEADER]: "ses_1",
            [KIND_HEADER]: kind,
            [PARENT_SESSION_HEADER]: "ses_parent",
          },
        }),
      ).rejects.toThrow("agy only runs primary session requests")
      const state = await readState()
      expect(state.events).toEqual([])
    },
  )

  test("reconfigures a resumed legacy Claude session to requested Gemini 4 config before prompt", async () => {
    saved.set("acp-session:ses_legacy", "fake-legacy")
    await writeState({
      sessions: { "fake-legacy": { model: "claude-sonnet-5-5", effort: "medium" } },
      events: [],
    })
    await runWith(makeAgy(), {
      modelId: "gemini-4-hydrogen",
      effort: "xhigh",
      headers: subagentHeaders("ses_legacy"),
    })
    const state = await readState()
    expect(state.events).toEqual([
      { sessionId: "fake-legacy", type: "resume" },
      { sessionId: "fake-legacy", type: "set_config", configId: "model", value: "gemini-4-hydrogen" },
      { sessionId: "fake-legacy", type: "set_config", configId: "thought_level", value: "xhigh" },
      { sessionId: "fake-legacy", type: "prompt", text: "hello" },
    ])
    expect(state.sessions["fake-legacy"]).toEqual({ model: "gemini-4-hydrogen", effort: "xhigh" })
  })

  test("updates the same ACP session on follow-up changes and skips unchanged config", async () => {
    const agy = makeAgy()
    await runWith(agy, { modelId: "gemini-4-neon", effort: "high", text: "one" })
    await runWith(agy, { modelId: "gemini-4-neon", effort: "high", text: "two" })
    await runWith(agy, { modelId: "gemini-4-carbon", effort: "medium", text: "three" })
    const state = await readState()
    expect(state.events).toEqual([
      { sessionId: "fake-0", type: "new" },
      { sessionId: "fake-0", type: "prompt", text: "one" },
      { sessionId: "fake-0", type: "prompt", text: "two" },
      { sessionId: "fake-0", type: "set_config", configId: "model", value: "gemini-4-carbon" },
      { sessionId: "fake-0", type: "set_config", configId: "thought_level", value: "medium" },
      { sessionId: "fake-0", type: "prompt", text: "three" },
    ])
    expect(saved.get("acp-session:ses_1")).toBe("fake-0")
  })

  test("fails before prompt when ACP omits configOptions", async () => {
    await writeState({ sessions: {}, events: [], omitConfigOptions: true })
    await expect(runWith(makeAgy(), { modelId: "gemini-4-neon", effort: "high" })).rejects.toThrow(
      'missing select config option "model"',
    )
    const state = await readState()
    expect(state.events.some((event) => event.type === "prompt")).toBe(false)
  })

  test("fails before prompt when ACP does not offer the requested model", async () => {
    await writeState({ sessions: {}, events: [], availableModels: ["gemini-4-neon"] })
    await expect(runWith(makeAgy(), { modelId: "gemini-4-carbon", effort: "high" })).rejects.toThrow(
      'does not support model "gemini-4-carbon"',
    )
    const state = await readState()
    expect(state.events.some((event) => event.type === "prompt")).toBe(false)
  })

  test("fails before prompt when ACP stops offering the requested effort after setting model", async () => {
    await writeState({
      sessions: {},
      events: [],
      effortsByModel: { "gemini-4-hydrogen": ["low", "medium", "high"] },
    })
    await expect(runWith(makeAgy(), { modelId: "gemini-4-hydrogen", effort: "xhigh" })).rejects.toThrow(
      'does not support thought_level "xhigh"',
    )
    const state = await readState()
    expect(state.events.some((event) => event.type === "prompt")).toBe(false)
  })

  test("fails before prompt when ACP ignores config option change", async () => {
    await writeState({ sessions: {}, events: [], ignoreValueChange: true })
    await expect(runWith(makeAgy(), { modelId: "gemini-4-carbon", effort: "high" })).rejects.toThrow(
      'failed to set model to "gemini-4-carbon"',
    )
    const state = await readState()
    expect(state.events.some((event) => event.type === "prompt")).toBe(false)
  })

  test("supports grouped ACP configOptions", async () => {
    await writeState({ sessions: {}, events: [], grouped: true })
    await runWith(makeAgy(), { modelId: "gemini-4-hydrogen", effort: "xhigh" })
    const state = await readState()
    expect(state.sessions["fake-0"]).toEqual({ model: "gemini-4-hydrogen", effort: "xhigh" })
  })

  test("isolates configuration across concurrent subagent sessions", async () => {
    const agy = makeAgy()
    const [a, b] = await Promise.all([
      runWith(agy, {
        modelId: "gemini-4-neon",
        effort: "xhigh",
        headers: subagentHeaders("ses_a"),
        text: "alpha",
      }),
      runWith(agy, {
        modelId: "gemini-4-carbon",
        effort: "low",
        headers: subagentHeaders("ses_b"),
        text: "beta",
      }),
    ])
    expect(a.find((part) => part.type === "text-delta")).toMatchObject({ delta: "echo:alpha" })
    expect(b.find((part) => part.type === "text-delta")).toMatchObject({ delta: "echo:beta" })
    const state = await readState()
    const acpA = saved.get("acp-session:ses_a")!
    const acpB = saved.get("acp-session:ses_b")!
    expect(acpA).not.toBe(acpB)
    expect(state.sessions[acpA]).toEqual({ model: "gemini-4-neon", effort: "xhigh" })
    expect(state.sessions[acpB]).toEqual({ model: "gemini-4-carbon", effort: "low" })
  })

  test("a released session resumes in a new agy process", async () => {
    const agy = makeAgy()
    const listener = { update: () => {}, permission: async () => ({ outcome: { outcome: "cancelled" as const } }) }
    await agy.prompt(
      "ses_2",
      [{ type: "text", text: "one" }],
      { model: "gemini-4-carbon", effort: "low" },
      listener,
      new AbortController().signal,
    )
    await agy.release("ses_2")
    const second = await agy.prompt(
      "ses_2",
      [{ type: "text", text: "two" }],
      { model: "gemini-4-carbon", effort: "low" },
      listener,
      new AbortController().signal,
    )
    expect(second.stopReason).toBe("end_turn")
    expect(saved.get("acp-session:ses_2")).toBe("fake-0")
    const state = await readState()
    expect(state.events).toEqual([
      { sessionId: "fake-0", type: "new" },
      { sessionId: "fake-0", type: "set_config", configId: "model", value: "gemini-4-carbon" },
      { sessionId: "fake-0", type: "set_config", configId: "thought_level", value: "low" },
      { sessionId: "fake-0", type: "prompt", text: "one" },
      { sessionId: "fake-0", type: "resume" },
      { sessionId: "fake-0", type: "prompt", text: "two" },
    ])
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

  test("exposes the exact Gemini 4 whitelist", () => {
    expect(MODELS.map((item) => [item.id, [...item.efforts]])).toEqual([
      ["gemini-4-neon", ["low", "medium", "high", "xhigh"]],
      ["gemini-4-carbon", ["low", "medium", "high"]],
      ["gemini-4-hydrogen", ["low", "medium", "high", "xhigh"]],
    ])
  })
})
