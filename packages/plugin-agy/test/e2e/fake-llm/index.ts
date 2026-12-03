import { Model, Plugin, Provider } from "@opencode/plugin/effect"
import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Effect } from "effect"

// Scripted stand-in for a real LLM: launches the agy subagent once, then reports what comes back.
const text = (message: LanguageModelV3CallOptions["prompt"][number] | undefined) =>
  JSON.stringify(message?.content ?? "")

class Fake implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = "fake"
  readonly supportedUrls = {}
  constructor(readonly modelId: string) {}
  async doGenerate(): Promise<never> {
    throw new Error("stream only")
  }
  async doStream(options: LanguageModelV3CallOptions) {
    const last = options.prompt.at(-1)
    const all = JSON.stringify(options.prompt)
    const first = text(options.prompt.find((message) => message.role === "user"))
    const result = last?.role === "user" && text(last).includes("background-result")
    const initialModel = first.match(/\bmodel:([^\s"\\]+)/)?.[1]
    const followupModel = first.match(/\bfollowup:([^\s"\\]+)/)?.[1] ?? "agy/gemini-4-hydrogen#medium"
    const call = (id: string, input: object): LanguageModelV3StreamPart => ({
      type: "tool-call",
      toolCallId: id,
      toolName: "subagent",
      input: JSON.stringify({ agent: "agy", description: "e2e", ...input }),
    })
    const launch = (parts: LanguageModelV3StreamPart[]) => [
      ...parts,
      { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage },
    ]
    const say = (delta: string): LanguageModelV3StreamPart[] => [
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta },
      { type: "text-end", id: "t" },
      { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage },
    ]
    const sessionID = text(last).match(/sessionID=\\"(ses_\w+)/)?.[1]
    const parts =
      last?.role === "user" && !result
        ? launch(
            first.includes("concurrent")
              ? [
                  call("call_1", { model: "agy/gemini-4-neon#xhigh", prompt: "Reply with exactly: A-one" }),
                  call("call_2", { model: "agy/gemini-4-carbon#high", prompt: "Reply with exactly: B-two" }),
                ]
              : [
                  call("call_1", {
                    ...(initialModel ? { model: initialModel } : {}),
                    prompt: "Reply with exactly: e2e-pong",
                  }),
                ],
          )
        : last?.role === "tool"
          ? say("launched")
          : first.includes("linger") && !all.includes('"toolName":"shell"')
            ? launch([
                {
                  type: "tool-call",
                  toolCallId: "call_s",
                  toolName: "shell",
                  input: JSON.stringify({ command: "sleep 12" }),
                },
              ])
            : first.includes("followup") && sessionID && !all.includes('"sessionID":"ses_')
              ? launch([
                  call("call_f", {
                    sessionID,
                    model: followupModel,
                    prompt: "Which exact string did I ask you to reply with earlier? Answer with that string only.",
                  }),
                ])
              : say(`RESULT ${text(last)}`)
    return { stream: new ReadableStream({ start: (c) => (parts.forEach((p) => c.enqueue(p)), c.close()) }) }
  }
}

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

export default Plugin.define({
  id: "agy.e2e.fake-llm",
  effect: (ctx) =>
    Effect.gen(function* () {
      yield* ctx.provider.transform((editor) => {
        editor.add({
          info: { id: Provider.ID.make("fake"), name: "Fake", activation: "enabled", package: "aisdk:fake-llm" },
          models: [{ ...Model.Info.default(Provider.ID.make("fake"), Model.ID.make("llm")), name: "Fake LLM" }],
        })
      })
      yield* ctx.aisdk.hook(
        "sdk",
        (evt) =>
          Effect.sync(() => {
            if (evt.package === "fake-llm") evt.sdk = { languageModel: (id: string) => new Fake(id) }
          }),
        { providerID: Provider.ID.make("fake") },
      )
    }),
})
