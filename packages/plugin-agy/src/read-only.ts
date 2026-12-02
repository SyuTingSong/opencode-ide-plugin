const COMMANDS = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "rg",
  "tree",
  "which",
  "date",
  "stat",
  "du",
  "df",
])
const GIT = new Set(["status", "log", "diff", "show"])
// Anything that could chain, redirect, expand or quote a second command, so the first word decides.
const SHELL_SYNTAX = /[;&|<>$`(){}\\"'\n]/
// Paths outside the project and secrets stay behind a prompt.
const SENSITIVE = /^[/~]|\.\.|\.env|\.ssh|\.pem$/

/** Whether a shell command only reads inside the project, so agy may run it without asking. */
export function readOnly(command: string) {
  if (SHELL_SYNTAX.test(command)) return false
  const [name, ...args] = command.trim().split(/\s+/)
  if (!name || args.some((arg) => SENSITIVE.test(arg))) return false
  if (name === "git") return GIT.has(args[0] ?? "") && !args.some((arg) => arg.startsWith("--output"))
  return COMMANDS.has(name)
}
