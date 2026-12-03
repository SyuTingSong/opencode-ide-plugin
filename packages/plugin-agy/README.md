# @opencode/plugin-agy

Runs Google's Antigravity CLI (`agy`) as an OpenCode subagent over ACP.

OpenCode registers a virtual provider `agy` with three Gemini 4 models and effort variants. Each model is a thin `LanguageModelV3` shim: `doStream` verifies the request belongs to a subagent session, configures ACP `model` and `thought_level` via `session/set_config_option`, and sends the latest user message to `agy acp`. agy's own agent loop does the work, ACP updates become stream parts (text, reasoning, and `providerExecuted` tool calls), and the step ends with `finish: stop`. No OpenCode LLM is called and OpenCode's loop makes no decisions for agy.

- Agent `agy` (mode `subagent`, default model `agy/gemini-4-neon#high`) is available through the `subagent` tool and `@agy`.
- Main sessions cannot use any `agy/*` model; requests without `x-opencode-parent-session-id` are rejected before creating an ACP session or sending a prompt.
- agy's permission requests go through `ctx.permission.assert` (action `agy`, default `ask`).
- The ACP session ID is stored per OpenCode session and resumed after a restart; it is released when a child session goes idle.
- agy uses its own login, so run `agy` once first.

## Supported models

| OpenCode model ref | ACP `model` | Effort variants |
| --- | --- | --- |
| `agy/gemini-4-neon` | `gemini-4-neon` | `low`, `medium`, `high`, `xhigh` |
| `agy/gemini-4-carbon` | `gemini-4-carbon` | `low`, `medium`, `high` |
| `agy/gemini-4-hydrogen` | `gemini-4-hydrogen` | `low`, `medium`, `high`, `xhigh` |

Omitting `#variant` defaults to `high`. Unsupported models or effort variants fail explicitly before any ACP prompt runs.

Use the standard `subagent` tool `model` parameter to choose a model and effort per call:

```ts
subagent({
  agent: "agy",
  model: "agy/gemini-4-neon#xhigh",
  description: "Analyze session recovery",
  prompt: "...",
})

subagent({
  agent: "agy",
  model: "agy/gemini-4-carbon#high",
  description: "Review ACP adapter",
  prompt: "...",
})
```

## Develop

`bun run dev` starts an isolated standalone opencode from this worktree with the plugin loaded. Its config, data and database live in a temp directory, so a running opencode is untouched.

```sh
bun run dev                                 # TUI
```

End to end, with a scripted stand-in for the main agent's LLM (needs a logged-in `agy`; `"go"` runs the default `agy/gemini-4-neon#high`, `"concurrent"` launches two children on `agy/gemini-4-neon#xhigh` and `agy/gemini-4-carbon#high`, `"followup"` switches to `agy/gemini-4-hydrogen#medium`, and `model:<ref>` / `followup:<ref>` override the selected model):

```sh
AGY_DEV_PLUGINS=$PWD/test/e2e/fake-llm bun run dev run --auto -m fake/llm "go"
AGY_DEV_PLUGINS=$PWD/test/e2e/fake-llm bun run dev run --auto -m fake/llm "concurrent"
AGY_DEV_PLUGINS=$PWD/test/e2e/fake-llm bun run dev run --auto -m fake/llm "followup"
```
