import { describe, expect, test } from "bun:test"
import { Cause } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  classifyPermissionCause,
  mergeToolCall,
  planPermission,
  sitePatterns,
  type LocationContext,
} from "../src/permission.js"

const posixLocation: LocationContext = {
  directory: "/repo",
  projectDirectory: "/repo",
  home: "/Users/tester",
  platform: "linux",
}

const winLocation: LocationContext = {
  directory: "C:\\repo",
  projectDirectory: "C:\\repo",
  home: "C:\\Users\\tester",
  platform: "win32",
}

describe("mergeToolCall", () => {
  test("preserves previous fields when update omits or nulls them", () => {
    const first = mergeToolCall(undefined, {
      toolCallId: "t1",
      kind: "read",
      name: "read_file",
      title: "Read a.ts",
      rawInput: { path: "src/a.ts" },
      locations: [{ path: "/repo/src/a.ts" }],
    })
    const merged = mergeToolCall(first, {
      toolCallId: "t1",
      title: "Read a.ts (updated)",
      kind: null,
      locations: null,
    })
    expect(merged).toEqual({
      toolCallId: "t1",
      kind: "read",
      name: "read_file",
      title: "Read a.ts (updated)",
      rawInput: { path: "src/a.ts" },
      locations: [{ path: "/repo/src/a.ts" }],
      content: undefined,
    })
  })
})

describe("planPermission", () => {
  test("maps internal read to read action with relative resource and wildcard save", () => {
    const plan = planPermission(
      { toolCallId: "t1", kind: "read", title: "Read file", rawInput: { path: "src/index.ts" } },
      posixLocation,
    )
    expect(plan.steps).toEqual([
      {
        action: "read",
        resources: ["src/index.ts"],
        save: ["*"],
        metadata: {
          path: "src/index.ts",
          agy: { toolCallId: "t1", kind: "read", title: "Read file" },
        },
      },
    ])
  })

  test("tightens save on .env files while keeping .env.example wildcard", () => {
    const envPlan = planPermission(
      { toolCallId: "t1", kind: "read", rawInput: { path: ".env.local" } },
      posixLocation,
    )
    expect(envPlan.steps[0].save).toEqual([".env.local"])

    const examplePlan = planPermission(
      { toolCallId: "t2", kind: "read", rawInput: { path: ".env.example" } },
      posixLocation,
    )
    expect(examplePlan.steps[0].save).toEqual(["*"])
  })

  test("maps external read with two-stage external_directory + read and home expansion", () => {
    const plan = planPermission(
      { toolCallId: "t1", kind: "read", rawInput: { path: "~/.ssh/config" } },
      posixLocation,
    )
    expect(plan.steps).toEqual([
      {
        action: "external_directory",
        resources: ["/Users/tester/.ssh/*"],
        save: ["/Users/tester/.ssh/*"],
        metadata: {
          parentDir: "/Users/tester/.ssh",
          filepath: "/Users/tester/.ssh/config",
          agy: { toolCallId: "t1", kind: "read" },
        },
      },
      {
        action: "read",
        resources: ["/Users/tester/.ssh/config"],
        save: ["*"],
        metadata: {
          path: "/Users/tester/.ssh/config",
          agy: { toolCallId: "t1", kind: "read" },
        },
      },
    ])
  })

  test("handles Windows paths and MSYS/WSL drive prefixes", () => {
    const inside = planPermission(
      { toolCallId: "t1", kind: "read", rawInput: { path: "/c/repo/src/app.ts" } },
      winLocation,
    )
    expect(inside.steps).toHaveLength(1)
    expect(inside.steps[0]).toMatchObject({ action: "read", resources: ["src/app.ts"] })

    const outside = planPermission(
      { toolCallId: "t2", kind: "read", rawInput: { path: "/mnt/d/other/file.txt" } },
      winLocation,
    )
    expect(outside.steps[0]).toMatchObject({
      action: "external_directory",
      resources: ["D:/other/*"],
      metadata: { parentDir: "D:/other", filepath: "D:/other/file.txt" },
    })
    expect(outside.steps[1]).toMatchObject({
      action: "read",
      resources: ["D:/other/file.txt"],
    })
  })

  test("resolves symlinks escaping the project or pointing to .env", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "agy-perm-"))
    try {
      const repo = path.join(base, "repo")
      const outside = path.join(base, "outside")
      await fs.mkdir(repo, { recursive: true })
      await fs.mkdir(outside, { recursive: true })
      const secret = path.join(outside, "secret.txt")
      await Bun.write(secret, "top-secret")
      await Bun.write(path.join(repo, ".env"), "KEY=1")
      await fs.symlink(secret, path.join(repo, "leak.txt"))
      await fs.symlink(path.join(repo, ".env"), path.join(repo, "alias.txt"))

      const location: LocationContext = { directory: repo, projectDirectory: repo }
      const realOutside = await fs.realpath(outside)
      const realSecret = path.join(realOutside, "secret.txt").replaceAll("\\", "/")

      const escapePlan = planPermission(
        { toolCallId: "t1", kind: "read", rawInput: { path: "leak.txt" } },
        location,
      )
      expect(escapePlan.steps[0]).toMatchObject({
        action: "external_directory",
        resources: [`${realOutside.replaceAll("\\", "/")}/*`],
      })
      expect(escapePlan.steps[1]).toMatchObject({
        action: "read",
        resources: ["leak.txt", realSecret],
      })

      const envLinkPlan = planPermission(
        { toolCallId: "t2", kind: "read", rawInput: { path: "alias.txt" } },
        location,
      )
      expect(envLinkPlan.steps).toHaveLength(1)
      expect(envLinkPlan.steps[0]).toMatchObject({
        action: "read",
        resources: ["alias.txt", ".env"],
        save: ["alias.txt", ".env"],
      })
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })

  test("maps edit with diff preview metadata for TUI", () => {
    const plan = planPermission(
      {
        toolCallId: "t_edit",
        kind: "edit",
        locations: [{ path: "/repo/src/a.ts" }],
        content: [{ type: "diff", path: "/repo/src/a.ts", oldText: "old", newText: "new" }],
      },
      posixLocation,
    )
    expect(plan.steps).toHaveLength(1)
    expect(plan.steps[0]).toMatchObject({
      action: "edit",
      resources: ["src/a.ts"],
      save: ["*"],
      metadata: {
        filepath: "src/a.ts",
      },
    })
    expect(typeof plan.steps[0].metadata?.diff).toBe("string")
    expect(Array.isArray(plan.steps[0].metadata?.files)).toBe(true)
  })

  test("maps delete to edit without save and falls back on root deletion", () => {
    const fileDelete = planPermission(
      { toolCallId: "t_del", kind: "delete", rawInput: { path: "tmp/old.txt" } },
      posixLocation,
    )
    expect(fileDelete.steps).toEqual([
      {
        action: "edit",
        resources: ["tmp/old.txt"],
        save: undefined,
        metadata: {
          filepath: "tmp/old.txt",
          operation: "delete",
          agy: { toolCallId: "t_del", kind: "delete" },
        },
      },
    ])

    const rootDelete = planPermission(
      { toolCallId: "t_root", kind: "delete", rawInput: { path: "/repo" } },
      posixLocation,
    )
    expect(rootDelete.steps[0]).toMatchObject({ action: "agy", save: undefined })
  })

  test("maps move checking both endpoints and falls back when one side is missing", () => {
    const moved = planPermission(
      {
        toolCallId: "t_mv",
        kind: "move",
        rawInput: { source: "src/a.ts", destination: "/outside/b.ts" },
      },
      posixLocation,
    )
    expect(moved.steps[0]).toMatchObject({
      action: "external_directory",
      resources: ["/outside/*"],
    })
    expect(moved.steps[1]).toMatchObject({
      action: "edit",
      resources: ["src/a.ts", "/outside/b.ts"],
      save: ["*"],
      metadata: { filepath: "src/a.ts -> /outside/b.ts", operation: "move" },
    })

    const partial = planPermission(
      { toolCallId: "t_mv2", kind: "move", rawInput: { source: "src/a.ts" } },
      posixLocation,
    )
    expect(partial.steps[0]).toMatchObject({ action: "agy" })
  })

  test("maps search into websearch, glob, grep, or agy fallback", () => {
    const web = planPermission(
      { toolCallId: "s1", kind: "search", name: "search_web", rawInput: { query: "opencode acp" } },
      posixLocation,
    )
    expect(web.steps[0]).toMatchObject({
      action: "websearch",
      resources: ["opencode acp"],
      save: ["*"],
      metadata: { query: "opencode acp" },
    })

    const glob = planPermission(
      {
        toolCallId: "s2",
        kind: "search",
        name: "find_by_name",
        rawInput: { Pattern: "*.ts", SearchDirectory: "/outside/proj" },
      },
      posixLocation,
    )
    expect(glob.steps[0]).toMatchObject({ action: "external_directory", resources: ["/outside/proj/*"] })
    expect(glob.steps[1]).toMatchObject({ action: "glob", resources: ["*.ts"], save: ["*"] })

    const grep = planPermission(
      {
        toolCallId: "s3",
        kind: "search",
        name: "grep_search",
        rawInput: { Query: "TODO", SearchPath: "src" },
      },
      posixLocation,
    )
    expect(grep.steps).toHaveLength(1)
    expect(grep.steps[0]).toMatchObject({ action: "grep", resources: ["TODO"], save: ["*"] })

    const ambiguous = planPermission(
      { toolCallId: "s4", kind: "search", title: "Search something" },
      posixLocation,
    )
    expect(ambiguous.steps[0]).toMatchObject({ action: "agy", resources: ["Search something"] })
  })

  test("maps execute into split shell commands, external_directory for cd/cwd, and opaque fallback", () => {
    const compound = planPermission(
      {
        toolCallId: "e1",
        kind: "execute",
        rawInput: { command: "cd /outside && git status && bun test" },
      },
      posixLocation,
    )
    expect(compound.opaqueShell).toBeUndefined()
    expect(compound.steps[0]).toMatchObject({
      action: "external_directory",
      resources: ["/outside/*"],
    })
    expect(compound.steps[1]).toMatchObject({
      action: "shell",
      resources: ["git status", "bun test"],
      save: ["git status *", "bun test *"],
    })

    const opaque = planPermission(
      {
        toolCallId: "e2",
        kind: "execute",
        rawInput: { command: "git status $(rm -rf .)" },
      },
      posixLocation,
    )
    expect(opaque.opaqueShell).toEqual({ command: "git status $(rm -rf .)", reason: "expansion" })
    expect(opaque.steps).toEqual([
      {
        action: "external_directory",
        resources: ["*"],
        save: undefined,
        metadata: {
          command: "git status $(rm -rf .)",
          reason: "expansion",
          agy: { toolCallId: "e2", kind: "execute" },
        },
      },
      {
        action: "shell",
        resources: ["git status $(rm -rf .)"],
        save: undefined,
        metadata: {
          command: "git status $(rm -rf .)",
          reason: "expansion",
          opaque: true,
          agy: { toolCallId: "e2", kind: "execute" },
        },
      },
    ])
  })

  test("maps fetch to webfetch with site patterns and rejects unsafe URLs to agy fallback", () => {
    const ok = planPermission(
      {
        toolCallId: "f1",
        kind: "fetch",
        rawInput: { url: "https://opencode.ai/docs/plugins#hooks", method: "get" },
      },
      posixLocation,
    )
    expect(ok.steps).toEqual([
      {
        action: "webfetch",
        resources: ["https://opencode.ai/docs/plugins"],
        save: ["https://opencode.ai", "https://opencode.ai/*"],
        metadata: {
          url: "https://opencode.ai/docs/plugins",
          method: "GET",
          agy: { toolCallId: "f1", kind: "fetch" },
        },
      },
    ])

    const creds = planPermission(
      { toolCallId: "f2", kind: "fetch", rawInput: { url: "https://user:pass@evil.com/x" } },
      posixLocation,
    )
    expect(creds.steps[0]).toMatchObject({ action: "agy" })

    const fileUrl = planPermission(
      { toolCallId: "f3", kind: "fetch", rawInput: { url: "file:///etc/passwd" } },
      posixLocation,
    )
    expect(fileUrl.steps[0]).toMatchObject({ action: "agy" })
    expect(sitePatterns("https://example.com/a?b=1")).toEqual(["https://example.com", "https://example.com/*"])
  })

  test("keeps think, switch_mode, other, and wildcard titles on agy fallback", () => {
    expect(
      planPermission({ toolCallId: "k1", kind: "think", title: "Plan changes" }, posixLocation).steps[0],
    ).toMatchObject({ action: "agy", resources: ["Plan changes"], save: ["Plan changes"] })

    expect(
      planPermission({ toolCallId: "k2", kind: "switch_mode", title: "Switch to agent" }, posixLocation).steps[0],
    ).toMatchObject({ action: "agy", resources: ["Switch to agent"], save: undefined })

    expect(
      planPermission({ toolCallId: "k3", kind: "other", title: "mcp:custom *" }, posixLocation).steps[0],
    ).toMatchObject({ action: "agy", resources: ["mcp:custom *"], save: undefined })
  })
})

describe("classifyPermissionCause", () => {
  test("distinguishes BlockedError, CorrectedError, and DeclinedError", () => {
    const blocked = Cause.fail({
      message: "Blocked by Acme's policy",
      error: { _tag: "Permission.BlockedError" },
    })
    expect(classifyPermissionCause(blocked)).toEqual({
      outcome: "blocked",
      reason: "Blocked by Acme's policy",
    })

    const corrected = Cause.fail({
      message: "Use rg instead",
      error: { _tag: "Permission.CorrectedError", feedback: "Use rg instead" },
    })
    expect(classifyPermissionCause(corrected)).toEqual({
      outcome: "corrected",
      reason: "Use rg instead",
    })

    const declined = Cause.die({ _tag: "Permission.DeclinedError" })
    expect(classifyPermissionCause(declined)).toEqual({ outcome: "declined" })
  })
})
