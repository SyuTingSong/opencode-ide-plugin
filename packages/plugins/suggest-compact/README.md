# Suggest Compact

Semantic-driven context compaction plugin for OpenCode. It exposes the `suggest_compaction` tool so models can propose compacting context at clean phase or topic boundaries, while enforcing deterministic step-boundary gates via `experimental.step.before`.

## Install

```sh
opencode plugin add 'git+https://github.com/anomalyco/opencode.git#path:packages/plugins/suggest-compact'
```

To customize thresholds or gate options, configure the entry in `opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "git+https://github.com/anomalyco/opencode.git#path:packages/plugins/suggest-compact",
      "options": {
        "subagent": { "minTokens": 140000, "minRatio": 0.25, "cooldownSteps": 8 },
        "primary": { "minTokens": 200000, "minRatio": 0.30, "cooldownSteps": 6 },
        "topicSwitch": { "minTokens": 60000, "minRatio": 0.10, "cooldownSteps": 3 },
        "rejectBackoffSteps": 3,
        "minRemainingSteps": 2,
        "requireExclusiveStep": true,
      },
    },
  ],
}
```

## How It Works

1. **Phase 1 (`suggest_compaction` tool)**: The model declares a `phase_complete` or `topic_switch` boundary along with `completed`, `next_work`, and optional `preserve` items. The tool records the suggestion and returns a neutral acknowledgement without mutating history mid-step.
2. **Phase 2 (`experimental.step.before` gate)**: After all tools from the step settle and before the next step promotes pending prompts, the plugin checks tool integrity, exclusivity, remaining step budget, step cooldown, reject backoff, and dual token thresholds (`Math.min(minTokens, Math.floor(window * minRatio))`).
3. **Focused compaction (`session.hook("compaction")`)**: When approved, the plugin triggers `ctx.session.compact({ sessionID, delivery: "steer" })` and appends a concise focus prompt at the tail of `event.messages` while keeping `event.system` identical to regular steps to preserve prompt cache hits.
