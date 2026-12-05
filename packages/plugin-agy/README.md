# @opencode/plugin-agy

Runs Google's Antigravity CLI (`agy`) as an OpenCode subagent over ACP.

OpenCode registers a virtual provider `agy` with three Gemini 4 models and effort variants. Each model is a thin `LanguageModelV3` shim: `doStream` verifies the request belongs to a subagent session, configures ACP `model` and `thought_level` via `session/set_config_option`, and sends the latest user message to `agy acp`. agy's own agent loop does the work, ACP updates become stream parts (text, reasoning, and `providerExecuted` tool calls), and the step ends with `finish: stop`. No OpenCode LLM is called and OpenCode's loop makes no decisions for agy.

- Agent `agy` (mode `subagent`, default model `agy/gemini-4-neon#high`) is available through the `subagent` tool and `@agy`.
- Main sessions cannot use any `agy/*` model; requests without `x-opencode-parent-session-id` are rejected before creating an ACP session or sending a prompt.
- agy's ACP `session/request_permission` calls are mapped to OpenCode's standard permission actions so agent/session rules, saved approvals, managed policies, and `permission.evaluate` hooks all apply.
- The ACP session ID is stored per OpenCode session and resumed after a restart; it is released when a child session goes idle.
- agy uses its own login, so run `agy` once first.

## Permissions

Every ACP tool call still asks OpenCode before executing: the plugin always replies with `allow_once` or `reject_once` (or `cancelled` if those options are absent) and never `allow_always` / `reject_always`, keeping OpenCode as the single policy authority.

### ACP to OpenCode mapping

| ACP `ToolKind` | OpenCode action(s) | Notes |
| --- | --- | --- |
| `read` | (`external_directory` →) `read` | Resolves relative paths, `~`, Windows paths, and symlinks; project-outside paths check `external_directory` first. |
| `edit` | (`external_directory` →) `edit` | Extracts targets from `locations`, `rawInput`, and ACP `diff` content. |
| `delete` | (`external_directory` →) `edit` | Omits `save` so deleting a file cannot grant blanket `edit:*`; root/project-root deletion falls back to `agy`. |
| `move` | (`external_directory` →) `edit` | Requires both source and destination paths; missing either side falls back to `agy`. |
| `search` | `websearch`, or (`external_directory` →) `glob` / `grep` | Disambiguates web search, filename glob, and content search; ambiguous calls fall back to `agy`. |
| `execute` | (`external_directory` →) `shell` | Splits POSIX lists/pipelines into atomic subcommands with OpenCode-compatible `save` prefixes; unparseable/opaque commands fail closed when a `shell` deny rule exists and otherwise assert `external_directory: ["*"]` + `shell` (no `save`, `metadata.reason`). |
| `fetch` | `webfetch` | Strips `#fragment`, validates `http(s)` without URL credentials, and uses origin site patterns for `save`. |
| `think`, `switch_mode`, `other`, unmapped | `agy` | Falls back to `action: "agy"` (`ask` by default); `switch_mode` and wildcard titles disable `save`. |

### Default agent rules

`agy` starts from `Agent.Info.default` (`*:* allow`, `read:*.env ask`, `read:*.env.* ask`, `read:*.env.example allow`) and matches OpenCode's built-in `general` subagent baseline plus the `agy` fallback:

- `{ action: "question", resource: "*", effect: "deny" }`
- `{ action: "subagent", resource: "*", effect: "deny" }`
- `{ action: "agy", resource: "*", effect: "ask" }`

### Optional stricter configurations

You can tighten `agy` in `opencode.json` without modifying the plugin.

Prompt on external directories and `.env` edits:

```json
{
  "agents": {
    "agy": {
      "permissions": [
        { "action": "external_directory", "resource": "*", "effect": "ask" },
        { "action": "edit", "resource": "*.env", "effect": "ask" },
        { "action": "edit", "resource": "*.env.*", "effect": "ask" },
        { "action": "edit", "resource": "*.env.example", "effect": "allow" }
      ]
    }
  }
}
```

Also prompt on shell commands (saved approvals will remember command prefixes such as `git status *` and `bun test *`):

```json
{
  "agents": {
    "agy": {
      "permissions": [
        { "action": "external_directory", "resource": "*", "effect": "ask" },
        { "action": "edit", "resource": "*.env", "effect": "ask" },
        { "action": "edit", "resource": "*.env.*", "effect": "ask" },
        { "action": "edit", "resource": "*.env.example", "effect": "allow" },
        { "action": "shell", "resource": "*", "effect": "ask" }
      ]
    }
  }
}
```

### Known ACP rejection/feedback limitation

Standard ACP `RequestPermissionResponse` only carries a selected `optionId` or `cancelled` and has no text reason field. When an OpenCode deny rule, managed policy, or user rejection with feedback denies a tool call, `agy` receives `reject_once` and the denial reason or feedback is surfaced in OpenCode's `tool-result` stream part for the parent session.

### Migrating legacy `action: "agy"` rules

Previously every tool call used `action: "agy"`. Existing saved approvals and rules for `action: "agy"` now only match unmapped fallback operations. If you previously used `{ "action": "agy", "resource": "*", "effect": "allow" }` or `"deny"` to govern all `agy` tool calls, move those rules under `agents.agy.permissions` (for example `{ "action": "*", "resource": "*", "effect": "allow" }` or `"deny"`), or restrict `subagent: agy`.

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
