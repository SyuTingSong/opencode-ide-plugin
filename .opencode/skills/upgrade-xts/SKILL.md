---
name: upgrade-xts
description: Rebase the suggest-compact-v2 branch onto upstream/dev, rebuild the local -xts opencode CLI binary, smoke-test it, and repoint ~/.bin/opencode.
---

# Upgrade xts Build

Remotes in this repo: `upstream` → `anomalyco/opencode`, `origin` → the fork (`SyuTingSong/opencode-ide-plugin`).

## Workflow

Run the script from the repo/worktree root:

```bash
bun run .opencode/skills/upgrade-xts/scripts/upgrade-xts.ts
```

The script:

1. Detects an in-progress rebase (worktree-safe via `git rev-parse --git-dir`) and resumes straight to the build phase.
2. Otherwise switches to `suggest-compact-v2` (only when the working tree is clean), fetches `upstream dev --tags`, skips the rebase when the branch already contains `upstream/dev`, and otherwise rebases onto `upstream/dev`.
3. Verifies the pinned `bun` version in root `package.json`, runs `bun install`, picks the build version from the newest upstream `v[0-9]*` release tag whose release commit adds only version metadata on top of a parent already in `upstream/dev` (falling back to `upstream/dev`'s `package.json` version when no tag qualifies), and builds the xts binary with `OPENCODE_VERSION=<version>-xts`.
4. Smoke-tests the built binary with `--version` (expecting `opencode v<version>-xts`) and points `~/.bin/opencode` at it (`mkdir -p ~/.bin` then `ln -sfnh`).

It exits non-zero with the list of conflicted files if the rebase needs manual resolution.

### On rebase conflicts

Resolve them file by file:

- Keep upstream's changes when the conflict is pure refactoring of code the branch never touched.
- Keep the branch's feature logic when the conflict is between the xts feature and unrelated upstream churn; re-apply any upstream refactors around it.
- After editing, `git add <file>` then run `GIT_EDITOR=true git rebase --continue`. Plain `git rebase --continue` hangs without a TTY when `core.editor` is an interactive editor (vim). Expect `GIT_EDITOR=true` to finish in seconds — a "stuck" continue is usually a missing `GIT_EDITOR=true`, not a hung git process.
- If the resolution becomes messy, `git rebase --abort` and inspect both sides first.
- On `bun.lock` conflicts: take the upstream side with `git checkout --ours bun.lock`, run `bun install` to regenerate against the merged tree, `git add bun.lock`, and continue — avoid hand-merging lockfile hunks.

Then re-run the script; it resumes at the build phase.

### Optional fork push

Force-push to the fork only if the user explicitly asks to sync it:

```bash
git push --force-with-lease --no-verify origin suggest-compact-v2
```

Do not run that push unasked, and do not mention it only as inline text: end the turn with it as a `bash` code block so the user can confirm or run it directly. When the lease reports `stale info`, fetch `origin suggest-compact-v2` first, then push again.

## Notes

- The build script requires the exact `bun` version pinned in root `package.json` (`packageManager` field). When `bun` is managed by proto, `bun upgrade` fails; use `proto install bun <pinned-version> --pin` instead.
- After a pin bump, the bare `bun` shim may still resolve to the old version in the worktree — `proto exec bun -- bun run .opencode/skills/upgrade-xts/scripts/upgrade-xts.ts` honors the project `.prototools` pin.
- The built binary lives at `packages/cli/dist/cli-<os>-<arch>/bin/opencode`.
- `--single` builds only the current platform; `--skip-install` and `--skip-web-ui` skip cross-platform binary installs and web UI embedding, respectively.
- Do not set `OPENCODE_CHANNEL` or `OPENCODE_BUMP` — `OPENCODE_VERSION` is the only override needed.
- When the script logs `(no safe release tag; dev version)`, upstream shipped releases whose base commit is not in `dev` or whose release commit touches source files. Inspect the newest tags (`git diff --name-only <tag>^ <tag>` and `git merge-base --is-ancestor <tag>^ upstream/dev`) before trusting the dev fallback.
- If the pre-push hook's full `bun run check` fails on unrelated upstream packages, verify our own touched packages pass lint and typecheck before pushing with `--no-verify`.
