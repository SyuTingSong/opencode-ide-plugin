import { describe, expect, test } from "bun:test"
import { analyzeShell, hasShellDeny } from "../src/shell.js"

const posix = { platform: "darwin" as const }

describe("analyzeShell", () => {
  test("parses simple commands and computes OpenCode-aligned save prefixes", () => {
    expect(analyzeShell("rg foo src", posix)).toEqual({
      kind: "parsed",
      commands: [{ resource: "rg foo src", save: "rg *" }],
      directories: [],
    })
    expect(analyzeShell("git status -s", posix)).toEqual({
      kind: "parsed",
      commands: [{ resource: "git status -s", save: "git status *" }],
      directories: [],
    })
    expect(analyzeShell("bun run test packages/plugin-agy", posix)).toEqual({
      kind: "parsed",
      commands: [{ resource: "bun run test packages/plugin-agy", save: "bun run test *" }],
      directories: [],
    })
    expect(analyzeShell("aws s3 ls s3://bucket", posix)).toEqual({
      kind: "parsed",
      commands: [{ resource: "aws s3 ls s3://bucket", save: "aws s3 ls *" }],
      directories: [],
    })
  })

  test("splits compound lists, pipelines, and newlines while preserving quoted operators", () => {
    expect(analyzeShell('git status && rg "a && b" src | head -n 20; echo \'x; y\'', posix)).toEqual({
      kind: "parsed",
      commands: [
        { resource: "git status", save: "git status *" },
        { resource: 'rg "a && b" src', save: "rg *" },
        { resource: "head -n 20", save: "head *" },
        { resource: "echo 'x; y'", save: "echo *" },
      ],
      directories: [],
    })
    expect(analyzeShell("ls -la\n# comment\nwc -l README.md;", posix)).toEqual({
      kind: "parsed",
      commands: [
        { resource: "ls -la", save: "ls *" },
        { resource: "wc -l README.md", save: "wc *" },
      ],
      directories: [],
    })
    expect(analyzeShell("bun test || git diff |& head -n 5", posix)).toEqual({
      kind: "parsed",
      commands: [
        { resource: "bun test", save: "bun test *" },
        { resource: "git diff", save: "git diff *" },
        { resource: "head -n 5", save: "head *" },
      ],
      directories: [],
    })
  })

  test("strips safe fd-to-fd and /dev/null redirects", () => {
    expect(analyzeShell("bun test 2>&1 | head -n 50", posix)).toEqual({
      kind: "parsed",
      commands: [
        { resource: "bun test", save: "bun test *" },
        { resource: "head -n 50", save: "head *" },
      ],
      directories: [],
    })
    expect(analyzeShell("rg foo src 2>/dev/null", posix)).toEqual({
      kind: "parsed",
      commands: [{ resource: "rg foo src", save: "rg *" }],
      directories: [],
    })
    expect(analyzeShell("rg foo src 2> /dev/null", posix)).toEqual({
      kind: "parsed",
      commands: [{ resource: "rg foo src", save: "rg *" }],
      directories: [],
    })
  })

  test("tracks static cd directories and omits cd from chained commands", () => {
    expect(analyzeShell("cd packages/plugin-agy && bun test", posix)).toEqual({
      kind: "parsed",
      commands: [{ resource: "bun test", save: "bun test *" }],
      directories: ["packages/plugin-agy"],
    })
    expect(analyzeShell("cd /tmp", posix)).toEqual({
      kind: "parsed",
      commands: [{ resource: "cd /tmp" }],
      directories: ["/tmp"],
    })
  })

  test("omits save prefix for inline-code interpreters, path executables, and flag subcommands", () => {
    expect(analyzeShell('bash -c "rm -rf ."', posix)).toEqual({
      kind: "parsed",
      commands: [{ resource: 'bash -c "rm -rf ."', save: undefined }],
      directories: [],
    })
    expect(analyzeShell('node -e "process.exit(1)"', posix)).toEqual({
      kind: "parsed",
      commands: [{ resource: 'node -e "process.exit(1)"', save: undefined }],
      directories: [],
    })
    expect(analyzeShell("./scripts/deploy.sh", posix)).toEqual({
      kind: "parsed",
      commands: [{ resource: "./scripts/deploy.sh", save: undefined }],
      directories: [],
    })
    expect(analyzeShell("git -C /tmp status", posix)).toEqual({
      kind: "parsed",
      commands: [{ resource: "git -C /tmp status", save: undefined }],
      directories: [],
    })
  })

  test.each([
    ["empty command", "   ", "empty-command"],
    ["command substitution", "echo $(whoami)", "expansion"],
    ["backticks", "echo `whoami`", "expansion"],
    ["unquoted variable", "cat $HOME/.env", "expansion"],
    ["double-quoted variable", 'echo "$SECRET"', "expansion"],
    ["process substitution", "diff <(ls a) <(ls b)", "process-substitution"],
    ["heredoc", "cat <<EOF\nhi\nEOF", "heredoc"],
    ["file write redirect", "echo hi > out.txt", "redirect"],
    ["file append redirect", "echo hi >> out.txt", "redirect"],
    ["file read redirect", "cat < secret.txt", "redirect"],
    ["subshell", "(cd /tmp && ls)", "compound-command"],
    ["brace group", "{ ls; pwd; }", "compound-command"],
    ["for loop", "for f in a b; do echo f; done", "control-structure"],
    ["eval builtin", "eval 'rm -rf .'", "dynamic-execution"],
    ["source builtin", "source ./env.sh", "dynamic-execution"],
    ["env assignment", "PATH=/tmp/evil git status", "env-assignment"],
    ["background operator", "sleep 10 &", "background-operator"],
    ["dynamic cd dash", "cd - && ls", "dynamic-cd"],
    ["popd", "popd && ls", "dynamic-cd"],
    ["unterminated quote", 'echo "hello', "unterminated-quote"],
    ["trailing pipe", "ls |", "invalid-structure"],
  ])("marks %s as opaque (%s)", (_label, command, reason) => {
    expect(analyzeShell(command, posix)).toEqual({ kind: "opaque", reason })
  })

  test("marks commands opaque on win32", () => {
    expect(analyzeShell("git status", { platform: "win32" })).toEqual({
      kind: "opaque",
      reason: "windows-shell",
    })
  })
})

describe("hasShellDeny", () => {
  test("detects reachable shell deny rules across agent and session layers", () => {
    expect(
      hasShellDeny([
        [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "rm *", effect: "deny" },
        ],
      ]),
    ).toBe(true)

    expect(
      hasShellDeny([
        [{ action: "*", resource: "*", effect: "allow" }],
        [{ action: "shell", resource: "*", effect: "deny" }],
      ]),
    ).toBe(true)

    expect(
      hasShellDeny([
        [
          { action: "*", resource: "*", effect: "allow" },
          { action: "shell", resource: "rm *", effect: "deny" },
        ],
        [{ action: "shell", resource: "*", effect: "allow" }],
      ]),
    ).toBe(false)

    expect(
      hasShellDeny([
        [
          { action: "*", resource: "*", effect: "allow" },
          { action: "edit", resource: "*", effect: "deny" },
        ],
      ]),
    ).toBe(false)
  })
})
