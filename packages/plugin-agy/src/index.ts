import { Agent, Model, Plugin, Provider } from "@opencode/plugin/effect"
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk"
import type { Session } from "@opencode/schema/session"
import { Effect, Option } from "effect"
import { make as makeAgy } from "./acp.js"
import { readOnly } from "./read-only.js"
import { DEFAULT_EFFORT, DEFAULT_MODEL, KIND_HEADER, Model as AgyModel, MODELS, PROVIDER } from "./model.js"

const PACKAGE = "@opencode/plugin-agy"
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
          models: MODELS.map((item) => ({
            ...Model.Info.default(Provider.ID.make(PROVIDER), Model.ID.make(item.id)),
            name: item.name,
            // agy runs its own tools; OpenCode offers it none.
            capabilities: { tools: false, input: ["text", "image", "pdf"], output: ["text"] },
            variants: item.efforts.map((effort) => ({
              id: Model.VariantID.make(effort),
              settings: { effort },
            })),
            // agy reports usage summed over its internal steps, which OpenCode would read as a huge context and
            // auto-compact with another model. An unknown window disables auto compaction; agy compacts itself.
            limit: { context: 0, output: 0 },
          })),
        })
      })

      yield* ctx.agent.transform((editor) => {
        editor.update(AGENT, (item) => {
          item.name = Agent.Name.make("Antigravity")
          item.description =
            "Antigravity CLI (agy) with its own agent loop, tools and Google login. Give it a self-contained task; it works in the project directory and replies with its result."
          item.mode = "subagent"
          item.model = {
            providerID: Provider.ID.make(PROVIDER),
            id: Model.ID.make(DEFAULT_MODEL),
            variant: Model.VariantID.make(DEFAULT_EFFORT),
          }
          item.permissions.push({ action: "agy", resource: "*", effect: "ask" })
        })
      })

      yield* ctx.aisdk.hook(
        "sdk",
        (evt) =>
          Effect.sync(() => {
            if (evt.package !== PACKAGE) return
            const permissions = {
              ask: (sessionID: string, request: RequestPermissionRequest) =>
                run(
                  ctx.permission
                    .assert({
                      sessionID: sessionID as Session.ID,
                      agent: Agent.ID.make(AGENT),
                      action: "agy",
                      resources: [resource(request)],
                      // "Allow always" remembers this exact command; a wildcard would also cover chained commands.
                      save: [resource(request)],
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

      // Read-only shell commands skip the prompt. Deny rules are checked before this hook, so they still apply.
      yield* ctx.permission.hook("evaluate", (event) =>
        Effect.sync(() => {
          if (event.action !== "agy" || event.effect !== "ask") return
          if (event.metadata?.kind === "execute" && event.resources.every(readOnly)) event.effect = "allow"
        }),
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

const resource = (request: RequestPermissionRequest) => request.toolCall.title ?? request.toolCall.kind ?? "tool"
