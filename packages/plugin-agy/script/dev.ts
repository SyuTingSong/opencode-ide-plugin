#!/usr/bin/env bun
// Runs an isolated opencode from this worktree with the agy plugin loaded. Config, data, state, cache and the database
// live in a temp directory, and `--standalone` keeps it off the background service, so a running opencode is untouched.
// AGY_DEV_PLUGINS adds more plugin directories, colon separated. agy keeps using the real HOME login. Arguments pass through, for example:
//   bun run dev                                                                          (TUI)
//   AGY_DEV_PLUGINS=$PWD/test/e2e/fake-llm bun run dev run --auto -m fake/llm "go"       (isolated subagent e2e)
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const cli = path.resolve(import.meta.dir, "../../cli")
const plugin = path.resolve(import.meta.dir, "..")
// Set AGY_DEV_ROOT to reuse one directory, and keep its sessions, between runs.
const persistent = process.env.AGY_DEV_ROOT
const root = persistent ?? (await fs.mkdtemp(path.join(os.tmpdir(), "opencode-agy-")))
const project = path.join(root, "project")
await fs.mkdir(project, { recursive: true })
await Bun.write(
  path.join(project, "opencode.json"),
  JSON.stringify({ plugin: [plugin, ...(process.env.AGY_DEV_PLUGINS?.split(":") ?? [])] }, null, 2),
)

// Bun reads bunfig.toml from the working directory, which is the project, so the CLI's preload is repeated here.
await Bun.write(
  path.join(project, "bunfig.toml"),
  `preload = [${JSON.stringify(Bun.resolveSync("@opentui/solid/preload", cli))}]\n`,
)

const child = Bun.spawn([process.execPath, path.join(cli, "src/index.ts"), "--standalone", ...process.argv.slice(2)], {
  cwd: project,
  stdio: ["inherit", "inherit", "inherit"],
  env: {
    ...process.env,
    OPENCODE_DB: path.join(root, "opencode.db"),
    OPENCODE_TEST_HOME: root,
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
  },
})
const code = await child.exited
if (!persistent) await fs.rm(root, { recursive: true, force: true })
process.exit(code)
