import type { Permission } from "@opencode/schema/permission"

export interface ShellCommand {
  readonly resource: string
  readonly save?: string
}

export type ShellAnalysis =
  | {
      readonly kind: "parsed"
      readonly commands: readonly ShellCommand[]
      readonly directories: readonly string[]
    }
  | {
      readonly kind: "opaque"
      readonly reason: string
    }

const MAX_COMMAND_LENGTH = 64 * 1024

// Subcommand depth tables matching OpenCode's shell permission prefix granularity.
// These never allow a command on their own; they only shape the wildcard saved on "Always allow".
const TWO_WORD = new Set([
  "bazel",
  "brew",
  "bun",
  "cargo",
  "cdk",
  "cf",
  "cmake",
  "composer",
  "consul",
  "crictl",
  "deno",
  "docker",
  "eksctl",
  "firebase",
  "flyctl",
  "git",
  "go",
  "gradle",
  "helm",
  "heroku",
  "hugo",
  "ip",
  "kind",
  "kubectl",
  "kustomize",
  "make",
  "mc",
  "minikube",
  "mongosh",
  "mysql",
  "mvn",
  "ng",
  "npm",
  "npx",
  "nvm",
  "nx",
  "openssl",
  "pip",
  "pipenv",
  "pnpm",
  "poetry",
  "podman",
  "psql",
  "pulumi",
  "python",
  "python3",
  "pyenv",
  "rake",
  "rbenv",
  "redis-cli",
  "rustup",
  "serverless",
  "skaffold",
  "sls",
  "sst",
  "swift",
  "systemctl",
  "terraform",
  "tmux",
  "turbo",
  "ufw",
  "vault",
  "vercel",
  "volta",
  "wp",
  "yarn",
])

const THREE_WORD = new Set(["aws", "az", "doctl", "gcloud", "gh", "sfdx"])

const THREE_PAIR = new Set([
  "bun run",
  "bun x",
  "cargo add",
  "cargo run",
  "consul kv",
  "deno task",
  "docker builder",
  "docker compose",
  "docker container",
  "docker image",
  "docker network",
  "docker volume",
  "eksctl create",
  "git config",
  "git remote",
  "git stash",
  "ip addr",
  "ip link",
  "ip netns",
  "ip route",
  "kind create",
  "kubectl kustomize",
  "kubectl rollout",
  "mc admin",
  "npm exec",
  "npm init",
  "npm run",
  "npm view",
  "openssl req",
  "openssl x509",
  "pnpm dlx",
  "pnpm exec",
  "pnpm run",
  "podman container",
  "podman image",
  "pulumi stack",
  "terraform workspace",
  "vault auth",
  "vault kv",
  "yarn dlx",
  "yarn run",
])

const CONTROL_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "while",
  "until",
  "do",
  "done",
  "case",
  "esac",
  "select",
  "function",
  "time",
  "coproc",
  "!",
])

const DYNAMIC_BUILTINS = new Set(["eval", "exec", "source", "."])

const INLINE_CODE_INTERPRETERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "pwsh",
  "powershell",
  "cmd",
  "node",
  "bun",
  "deno",
  "python",
  "python3",
  "ruby",
  "perl",
  "php",
])

const INLINE_CODE_FLAGS = new Set(["-c", "-e", "--eval", "-p", "--print", "-command", "/c", "/k"])

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const FD_REDIRECT = /^\d*[<>]&(?:\d+|-)$/
const DEV_NULL_REDIRECT = /^(?:\d*(?:>>|>|\|>|<)|&>>|&>)\/dev\/null$/
const DEV_NULL_OPERATOR = /^(?:\d*(?:>>|>|\|>|<)|&>>|&>)$/

interface Token {
  readonly kind: "word" | "sep" | "redir"
  readonly raw: string
  readonly text: string
  readonly quoted: boolean
}

/**
 * Conservatively splits POSIX shell lists and pipelines into atomic commands.
 * Any construct that cannot be verified statically (expansions, redirects, subshells, control flow)
 * is marked opaque so callers fail closed.
 */
export function analyzeShell(command: string, options?: { readonly platform?: NodeJS.Platform }): ShellAnalysis {
  if (!command.trim()) return { kind: "opaque", reason: "empty-command" }
  if (command.length > MAX_COMMAND_LENGTH) return { kind: "opaque", reason: "command-too-long" }
  if ((options?.platform ?? process.platform) === "win32") return { kind: "opaque", reason: "windows-shell" }

  const tokenized = tokenize(command)
  if (tokenized.kind === "opaque") return tokenized

  const segments = splitSegments(tokenized.tokens)
  if (segments.kind === "opaque") return segments

  const commands: ShellCommand[] = []
  const directories: string[] = []
  const multiple = segments.segments.length > 1

  for (const segment of segments.segments) {
    const cleaned = stripSafeRedirects(segment)
    if (cleaned.kind === "opaque") return cleaned
    if (cleaned.words.length === 0) return { kind: "opaque", reason: "invalid-structure" }

    const head = cleaned.words[0].text
    if (CONTROL_KEYWORDS.has(head)) return { kind: "opaque", reason: "control-structure" }
    if (DYNAMIC_BUILTINS.has(head)) return { kind: "opaque", reason: "dynamic-execution" }
    if (ENV_ASSIGNMENT.test(cleaned.words[0].raw) && !cleaned.words[0].quoted)
      return { kind: "opaque", reason: "env-assignment" }

    if (head === "popd") return { kind: "opaque", reason: "dynamic-cd" }
    if (head === "cd" || head === "pushd") {
      const target = staticDirectoryOperand(cleaned.words.slice(1))
      if (!target) return { kind: "opaque", reason: "dynamic-cd" }
      directories.push(target)
      if (multiple) continue
      commands.push({ resource: cleaned.words.map((word) => word.raw).join(" ") })
      continue
    }

    commands.push({
      resource: cleaned.words.map((word) => word.raw).join(" "),
      save: buildSavePrefix(cleaned.words),
    })
  }

  return { kind: "parsed", commands, directories }
}

/**
 * Sound check matching OpenCode's `PermissionPolicy.hasDeny(policy, "shell")`:
 * true when any reachable rule in the combined rulesets can deny `shell`.
 */
export function hasShellDeny(rulesets: readonly Permission.Ruleset[]): boolean {
  const reachable = new Set<Permission.Effect>(["ask"])
  for (const rules of rulesets) {
    for (const rule of rules) {
      if (!wildcardMatch("shell", rule.action)) continue
      if (isUniversalPattern(rule.resource)) {
        reachable.clear()
        reachable.add(rule.effect)
        continue
      }
      reachable.add(rule.effect)
    }
  }
  return reachable.has("deny")
}

export function wildcardMatch(input: string, pattern: string, ignoreCase = process.platform === "win32"): boolean {
  const normalized = input.replaceAll("\\", "/")
  const base = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  const escaped = base.endsWith(" .*") ? base.slice(0, -3) + "( .*)?" : base
  return new RegExp("^" + escaped + "$", ignoreCase ? "si" : "s").test(normalized)
}

function isUniversalPattern(pattern: string): boolean {
  return /^\*+(?: \*)?$/.test(pattern)
}

function tokenize(input: string): { readonly kind: "ok"; readonly tokens: readonly Token[] } | { readonly kind: "opaque"; readonly reason: string } {
  const tokens: Token[] = []
  let index = 0

  while (index < input.length) {
    const ch = input[index]
    if (ch === " " || ch === "\t" || ch === "\r") {
      index++
      continue
    }
    if (ch === "\n") {
      tokens.push({ kind: "sep", raw: "\n", text: "\n", quoted: false })
      index++
      continue
    }
    if (ch === "#") {
      // Unquoted comment runs to the end of the line.
      while (index < input.length && input[index] !== "\n") index++
      continue
    }
    if (ch === ";") {
      if (input[index + 1] === ";") return { kind: "opaque", reason: "control-structure" }
      tokens.push({ kind: "sep", raw: ";", text: ";", quoted: false })
      index++
      continue
    }
    if (ch === "|") {
      const two = input.slice(index, index + 2)
      if (two === "||" || two === "|&") {
        tokens.push({ kind: "sep", raw: two, text: two, quoted: false })
        index += 2
        continue
      }
      tokens.push({ kind: "sep", raw: "|", text: "|", quoted: false })
      index++
      continue
    }
    if (ch === "&") {
      const two = input.slice(index, index + 2)
      if (two === "&&") {
        tokens.push({ kind: "sep", raw: "&&", text: "&&", quoted: false })
        index += 2
        continue
      }
      if (two === "&>") {
        const op = input.startsWith("&>>", index) ? "&>>" : "&>"
        tokens.push({ kind: "redir", raw: op, text: op, quoted: false })
        index += op.length
        continue
      }
      return { kind: "opaque", reason: "background-operator" }
    }
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") return { kind: "opaque", reason: "compound-command" }
    if (ch === "$" || ch === "`") return { kind: "opaque", reason: "expansion" }
    if (ch === "<" || ch === ">") {
      const parsed = readRedirectToken(input, index)
      if (parsed.kind === "opaque") return parsed
      tokens.push(parsed.token)
      index = parsed.next
      continue
    }

    const word = readWordToken(input, index)
    if (word.kind === "opaque") return word
    tokens.push(word.token)
    index = word.next
  }

  return { kind: "ok", tokens }
}

function readRedirectToken(
  input: string,
  start: number,
):
  | { readonly kind: "ok"; readonly token: Token; readonly next: number }
  | { readonly kind: "opaque"; readonly reason: string } {
  const two = input.slice(start, start + 2)
  if (two === "<<" || two === "<<<") return { kind: "opaque", reason: "heredoc" }
  if (two === "<(" || two === ">(") return { kind: "opaque", reason: "process-substitution" }
  if (two === ">&" || two === "<&") {
    let end = start + 2
    while (end < input.length && !/[\s;|&<>(){}]/.test(input[end])) end++
    const raw = input.slice(start, end)
    return { kind: "ok", token: { kind: "redir", raw, text: raw, quoted: false }, next: end }
  }
  const op = two === ">>" || two === ">|" || two === "<>" ? two : input[start]
  let end = start + op.length
  if (input.startsWith("/dev/null", end) && (end + 9 >= input.length || /[\s;|&]/.test(input[end + 9]))) end += 9
  const raw = input.slice(start, end)
  return { kind: "ok", token: { kind: "redir", raw, text: raw, quoted: false }, next: end }
}

function readWordToken(
  input: string,
  start: number,
):
  | { readonly kind: "ok"; readonly token: Token; readonly next: number }
  | { readonly kind: "opaque"; readonly reason: string } {
  let index = start
  let text = ""
  let quoted = false

  while (index < input.length) {
    const ch = input[index]
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === ";" || ch === "|" || ch === "&") break
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}") return { kind: "opaque", reason: "compound-command" }
    if (ch === "$" || ch === "`") return { kind: "opaque", reason: "expansion" }

    if (ch === "<" || ch === ">") {
      // Allow fd-prefixed redirects like `2>&1` or `2>/dev/null` when the prefix is pure digits.
      if (/^\d+$/.test(input.slice(start, index))) {
        const parsed = readRedirectToken(input, index)
        if (parsed.kind === "opaque") return parsed
        const raw = input.slice(start, parsed.next)
        return { kind: "ok", token: { kind: "redir", raw, text: raw, quoted: false }, next: parsed.next }
      }
      break
    }

    if (ch === "'") {
      quoted = true
      const end = input.indexOf("'", index + 1)
      if (end === -1) return { kind: "opaque", reason: "unterminated-quote" }
      text += input.slice(index + 1, end)
      index = end + 1
      continue
    }

    if (ch === '"') {
      quoted = true
      index++
      let closed = false
      while (index < input.length) {
        const inner = input[index]
        if (inner === '"') {
          closed = true
          index++
          break
        }
        if (inner === "\\") {
          const next = input[index + 1]
          if (next === undefined) return { kind: "opaque", reason: "unterminated-escape" }
          if (next === "\n") {
            index += 2
            continue
          }
          text += '$`"\\'.includes(next) ? next : "\\" + next
          index += 2
          continue
        }
        if (inner === "$" || inner === "`") return { kind: "opaque", reason: "expansion" }
        text += inner
        index++
      }
      if (!closed) return { kind: "opaque", reason: "unterminated-quote" }
      continue
    }

    if (ch === "\\") {
      const next = input[index + 1]
      if (next === undefined) return { kind: "opaque", reason: "unterminated-escape" }
      if (next === "\n") {
        index += 2
        continue
      }
      text += next
      index += 2
      continue
    }

    text += ch
    index++
  }

  const raw = input.slice(start, index)
  return { kind: "ok", token: { kind: "word", raw, text, quoted }, next: index }
}

function splitSegments(
  tokens: readonly Token[],
): { readonly kind: "ok"; readonly segments: readonly (readonly Token[])[] } | { readonly kind: "opaque"; readonly reason: string } {
  const segments: Token[][] = []
  let current: Token[] = []
  let trailingChain = false

  for (const token of tokens) {
    if (token.kind !== "sep") {
      current.push(token)
      trailingChain = false
      continue
    }
    const isListBreak = token.raw === ";" || token.raw === "\n"
    if (current.length === 0) {
      if (isListBreak && !trailingChain) continue
      return { kind: "opaque", reason: "invalid-structure" }
    }
    segments.push(current)
    current = []
    trailingChain = !isListBreak
  }

  if (trailingChain) return { kind: "opaque", reason: "invalid-structure" }
  if (current.length > 0) segments.push(current)
  if (segments.length === 0) return { kind: "opaque", reason: "empty-command" }
  return { kind: "ok", segments }
}

function stripSafeRedirects(
  segment: readonly Token[],
): { readonly kind: "ok"; readonly words: readonly Token[] } | { readonly kind: "opaque"; readonly reason: string } {
  const words: Token[] = []
  for (let index = 0; index < segment.length; index++) {
    const token = segment[index]
    if (token.kind === "word") {
      words.push(token)
      continue
    }
    if (token.kind !== "redir") return { kind: "opaque", reason: "invalid-structure" }
    if (FD_REDIRECT.test(token.raw) || DEV_NULL_REDIRECT.test(token.raw)) continue
    if (DEV_NULL_OPERATOR.test(token.raw)) {
      const next = segment[index + 1]
      if (next?.kind === "word" && next.text === "/dev/null") {
        index++
        continue
      }
    }
    return { kind: "opaque", reason: "redirect" }
  }
  return { kind: "ok", words }
}

function staticDirectoryOperand(args: readonly Token[]): string | undefined {
  let endOfOptions = false
  const operands: Token[] = []

  for (const arg of args) {
    if (!endOfOptions && !arg.quoted && arg.text === "--") {
      endOfOptions = true
      continue
    }
    if (!endOfOptions && !arg.quoted && arg.text.startsWith("-") && arg.text !== "-") {
      // Only allow standard cd/pushd flags without taking a separate operand.
      if (!/^-[LPen@]+$/.test(arg.text)) return undefined
      continue
    }
    operands.push(arg)
  }

  if (operands.length !== 1) return undefined
  const target = operands[0]
  if (!target.text || target.text === "-") return undefined
  if (!target.quoted && /[*?[\]]/.test(target.raw)) return undefined
  if (!target.quoted && target.text.startsWith("~") && target.text !== "~" && !target.text.startsWith("~/"))
    return undefined
  return target.text
}

function buildSavePrefix(words: readonly Token[]): string | undefined {
  const head = words[0]?.text ?? ""
  if (!head || head.includes("/") || head.includes("\\")) return undefined
  if (INLINE_CODE_INTERPRETERS.has(head.toLowerCase())) {
    if (words.slice(1).some((word) => INLINE_CODE_FLAGS.has(word.text.toLowerCase()))) return undefined
  }

  const tokens = words.map((word) => word.text)
  const desired = prefixTokens(tokens)
  if (desired.length === 0) return undefined
  if (desired.some((item, index) => !item || /[*?[\]\s]/.test(item) || (index > 0 && item.startsWith("-"))))
    return undefined
  return `${desired.join(" ")} *`
}

function prefixTokens(tokens: readonly string[]): readonly string[] {
  const head = tokens[0] ?? ""
  if (tokens.length > 1 && THREE_PAIR.has(`${head} ${tokens[1]}`)) return tokens.slice(0, 3)
  if (THREE_WORD.has(head)) return tokens.slice(0, 3)
  return TWO_WORD.has(head) ? tokens.slice(0, 2) : tokens.slice(0, 1)
}
