# @opencode/plugin-agy

Runs Google's Antigravity CLI (`agy`) as an OpenCode subagent over ACP.

OpenCode sees a normal subagent session on model `agy/acp`. The model is a thin `LanguageModelV3` shim: one `doStream` sends the latest user message to `agy acp`, and agy's own agent loop does the work. ACP updates become stream parts (text, reasoning, and `providerExecuted` tool calls), and the step ends with `finish: stop`. No OpenCode LLM is called and OpenCode's loop makes no decisions for agy.

- Agent `agy` (mode `subagent`) is available through the `subagent` tool and `@agy`.
- agy's permission requests go through `ctx.permission.assert` (action `agy`, default `ask`).
- The ACP session ID is stored per OpenCode session and resumed after a restart; it is released when a child session goes idle.
- agy uses its own login, so run `agy` once first.

## Develop

`bun run dev` starts an isolated standalone opencode from this worktree with the plugin loaded. Its config, data and database live in a temp directory, so a running opencode is untouched.

```sh
bun run dev                                 # TUI
bun run dev run -m agy/acp "say hi"         # one prompt against agy
AGY_DEV_ROOT=/tmp/agy bun run dev run -c ...  # keep sessions between runs
```

End to end, with a scripted stand-in for the main agent's LLM (needs a logged-in `agy`; the first prompt ends with the subagent's `e2e-pong`, and `followup` or `concurrent` in the prompt exercises a follow-up to the same child or two children at once):

```sh
AGY_DEV_PLUGINS=$PWD/test/e2e/fake-llm bun run dev run --auto -m fake/llm "go"
```
