import { Agent, Model, Plugin, Provider } from "@opencode/plugin/effect"
import type { Session } from "@opencode/schema/session"
import { Effect, Option } from "effect"
import { make as makeAgy } from "./acp.js"
import { KIND_HEADER, Model as AgyModel, PROVIDER } from "./model.js"

const PACKAGE = "@opencode/plugin-agy"
const MODEL = "acp"
const AGENT = "agy"

export default Plugin.define({
  id: "opencode.agy",
  effect: (ctx) =>
    Effect.gen(function* () {
      const context = yield* Effect.context<never>()
      const run = Effect.runPromiseWith(context)
      const agy = makeAgy({
        directory: ctx.location.directory,
        storage: {
          get: (key) => run(ctx.storage.get(key)).then((value) => (typeof value === "string" ? value : undefined)),
          set: (key, value) => run(ctx.storage.set(key, value)),
          remove: (key) => run(ctx.storage.remove(key)),
        },
      })
      yield* Effect.addFinalizer(() => Effect.sync(agy.dispose))

      yield* ctx.provider.transform((editor) => {
        editor.add({
          info: {
            id: Provider.ID.make(PROVIDER),
            name: "Antigravity",
            activation: "enabled",
            package: `aisdk:${PACKAGE}`,
          },
          models: [
            {
              ...Model.Info.default(Provider.ID.make(PROVIDER), Model.ID.make(MODEL)),
              name: "Antigravity CLI",
              // agy runs its own tools; OpenCode offers it none.
              capabilities: { tools: false, input: ["text"], output: ["text"] },
            },
          ],
        })
      })

      yield* ctx.agent.transform((editor) => {
        editor.update(AGENT, (item) => {
          item.name = Agent.Name.make("Antigravity")
          item.description =
            "Antigravity CLI (agy) with its own agent loop, tools and Google login. Give it a self-contained task; it works in the project directory and replies with its result."
          item.mode = "subagent"
          item.model = { providerID: Provider.ID.make(PROVIDER), id: Model.ID.make(MODEL) }
          item.permissions.push({ action: "agy", resource: "*", effect: "ask" })
        })
      })

      yield* ctx.aisdk.hook(
        "sdk",
        (evt) =>
          Effect.sync(() => {
            if (evt.package !== PACKAGE) return
            const permissions = {
              ask: (sessionID: string, request: Parameters<typeof AgyModel.prototype.permissions.ask>[1]) =>
                run(
                  ctx.permission
                    .assert({
                      sessionID: sessionID as Session.ID,
                      agent: Agent.ID.make(AGENT),
                      action: "agy",
                      resources: [request.toolCall.title ?? request.toolCall.kind ?? "tool"],
                      metadata: { kind: request.toolCall.kind, input: request.toolCall.rawInput },
                    })
                    .pipe(
                      Effect.as(true),
                      Effect.orElseSucceed(() => false),
                    ),
                ),
            }
            evt.sdk = { languageModel: (modelID: string) => new AgyModel(modelID, agy, permissions) }
          }),
        { providerID: Provider.ID.make(PROVIDER) },
      )

      yield* ctx.session.hook(
        "model.request",
        (event) =>
          Effect.sync(() => {
            event.headers[KIND_HEADER] = event.kind
          }),
        { providerID: PROVIDER },
      )
      // agy retries and compacts on its own; replaying a turn would repeat its file changes.
      yield* ctx.session.hook(
        "retry",
        (event) =>
          Effect.sync(() => {
            event.decision = { retry: false }
          }),
        { providerID: PROVIDER },
      )
      yield* ctx.session.hook(
        "title",
        (event) =>
          Effect.sync(() => {
            event.result = "Antigravity"
          }),
        { providerID: PROVIDER },
      )
      yield* ctx.session.hook(
        "compaction",
        (event) =>
          Effect.sync(() => {
            event.result = { summary: "agy keeps its own context." }
          }),
        { providerID: PROVIDER },
      )

      // A finished subagent is rarely messaged again, so release its agy session; the saved ID resumes it later.
      yield* ctx.session.hook("experimental.idle", (event) =>
        Effect.gen(function* () {
          if (event.background.length > 0) return
          const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
          if (Option.isSome(session) && session.value.parentID)
            yield* Effect.promise(() => agy.release(event.sessionID))
        }),
      )
    }),
})
