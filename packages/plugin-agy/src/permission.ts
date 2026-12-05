import type { ToolCallContent, ToolCallLocation, ToolCallUpdate, ToolKind } from "@agentclientprotocol/sdk"
import { Cause, Result } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { analyzeShell } from "./shell.js"

export type PermissionDecision =
  | { readonly outcome: "allow" }
  | { readonly outcome: "blocked"; readonly reason?: string }
  | { readonly outcome: "corrected"; readonly reason?: string }
  | { readonly outcome: "declined" }

export interface ToolCallContext {
  readonly toolCallId: string
  readonly kind?: ToolKind
  readonly name?: string
  readonly title?: string
  readonly rawInput?: unknown
  readonly locations?: readonly ToolCallLocation[]
  readonly content?: readonly ToolCallContent[]
}

export interface LocationContext {
  readonly directory: string
  readonly projectDirectory: string
  readonly home?: string
  readonly platform?: NodeJS.Platform
}

export interface PermissionStep {
  readonly action: string
  readonly resources: readonly string[]
  readonly save?: readonly string[]
  readonly metadata?: Record<string, unknown>
}

export interface PermissionPlan {
  readonly steps: readonly PermissionStep[]
  readonly opaqueShell?: { readonly command: string; readonly reason: string }
}

interface ExternalEntry {
  readonly parentDir: string
  readonly filepath: string
  readonly resource: string
}

interface ResolvedPath {
  readonly absolute: string
  readonly resources: readonly string[]
  readonly external: readonly ExternalEntry[]
}

const WEB_SEARCH_NAME = /^(?:web[_-]?search|search[_-]?web|google[_-]?search)$/i
const GLOB_SEARCH_NAME = /^(?:glob|find[_-]?by[_-]?name|find[_-]?files|list[_-]?dir)$/i
const GREP_SEARCH_NAME = /^(?:grep|grep[_-]?search|ripgrep|rg|search[_-]?files|find[_-]?by[_-]?content|code[_-]?search)$/i
const DIRECTORY_READ_NAME = /^(?:list[_-]?dir|ls|read[_-]?dir)$/i

const SINGLE_PATH_KEYS = [
  "path",
  "filePath",
  "filepath",
  "file",
  "AbsolutePath",
  "absolutePath",
  "TargetFile",
  "targetFile",
  "target_file",
  "DirectoryPath",
  "directoryPath",
  "directory",
  "SearchPath",
  "searchPath",
  "SearchDirectory",
  "searchDirectory",
  "uri",
] as const

const MULTI_PATH_KEYS = ["paths", "files", "filePaths"] as const

const MOVE_SOURCE_KEYS = ["source", "src", "from", "oldPath", "old_path", "sourcePath", "source_path", "path"] as const
const MOVE_DEST_KEYS = [
  "destination",
  "dest",
  "to",
  "newPath",
  "new_path",
  "destinationPath",
  "destination_path",
  "target",
  "targetPath",
  "movePath",
  "move_path",
] as const

const COMMAND_KEYS = ["command", "CommandLine", "commandLine", "cmd", "script"] as const
const CWD_KEYS = ["cwd", "Cwd", "workdir", "workingDirectory", "working_directory"] as const
const URL_KEYS = ["url", "Url", "uri", "href"] as const
const PATTERN_KEYS = ["pattern", "Pattern", "glob", "Glob", "query", "Query", "regex"] as const
const QUERY_KEYS = ["query", "Query", "q", "search", "pattern", "Pattern"] as const

/** Merges an ACP `tool_call`, `tool_call_update`, or `requestPermission.toolCall` into the accumulated call state. */
export function mergeToolCall(previous: ToolCallContext | undefined, update: ToolCallUpdate): ToolCallContext {
  return {
    toolCallId: update.toolCallId,
    kind: update.kind ?? previous?.kind,
    name: update.name ?? previous?.name,
    title: update.title ?? previous?.title,
    rawInput: update.rawInput !== undefined ? update.rawInput : previous?.rawInput,
    locations: update.locations ?? previous?.locations,
    content: update.content ?? previous?.content,
  }
}

/** Maps a merged ACP tool call into ordered OpenCode permission assertions. */
export function planPermission(toolCall: ToolCallContext, location: LocationContext): PermissionPlan {
  const agy = compact({
    toolCallId: toolCall.toolCallId,
    kind: toolCall.kind,
    name: toolCall.name,
    title: toolCall.title,
  })

  switch (toolCall.kind) {
    case "read":
      return planRead(toolCall, location, agy)
    case "edit":
      return planEdit(toolCall, location, agy)
    case "delete":
      return planDelete(toolCall, location, agy)
    case "move":
      return planMove(toolCall, location, agy)
    case "search":
      return planSearch(toolCall, location, agy)
    case "execute":
      return planExecute(toolCall, location, agy)
    case "fetch":
      return planFetch(toolCall, agy)
    case "switch_mode":
      return fallbackPlan(toolCall, agy, false)
    case "think":
    case "other":
    default:
      return fallbackPlan(toolCall, agy, true)
  }
}

function planRead(toolCall: ToolCallContext, location: LocationContext, agy: Record<string, unknown>): PermissionPlan {
  const rawPaths = extractPaths(toolCall)
  if (rawPaths.length === 0) return fallbackPlan(toolCall, agy, true)

  const kindHint = toolCall.name && DIRECTORY_READ_NAME.test(toolCall.name) ? "directory" : undefined
  const resolved = resolveAllPaths(rawPaths, location.directory, location, kindHint)
  if (!resolved) return fallbackPlan(toolCall, agy, true)

  const resources = dedupe(resolved.flatMap((item) => item.resources))
  const external = externalDirectoryStep(resolved.flatMap((item) => item.external), agy)
  return {
    steps: [
      ...(external ? [external] : []),
      {
        action: "read",
        resources,
        save: pathActionSave(resources),
        metadata: compact({ path: resources[0], agy }),
      },
    ],
  }
}

function planEdit(toolCall: ToolCallContext, location: LocationContext, agy: Record<string, unknown>): PermissionPlan {
  const diffPaths = (toolCall.content ?? []).flatMap((item) => (item.type === "diff" ? [item.path] : []))
  const rawPaths = dedupe([...extractPaths(toolCall), ...diffPaths])
  if (rawPaths.length === 0) return fallbackPlan(toolCall, agy, true)

  const resolved = resolveAllPaths(rawPaths, location.directory, location, "file")
  if (!resolved) return fallbackPlan(toolCall, agy, true)

  const resources = dedupe(resolved.flatMap((item) => item.resources))
  const external = externalDirectoryStep(resolved.flatMap((item) => item.external), agy)
  const preview = editDiffPreview(toolCall.content)
  return {
    steps: [
      ...(external ? [external] : []),
      {
        action: "edit",
        resources,
        save: pathActionSave(resources),
        metadata: compact({
          filepath: resources.join(", "),
          diff: preview?.diff,
          files: preview?.files,
          agy,
        }),
      },
    ],
  }
}

function planDelete(toolCall: ToolCallContext, location: LocationContext, agy: Record<string, unknown>): PermissionPlan {
  const rawPaths = extractPaths(toolCall)
  if (rawPaths.length === 0) return fallbackPlan(toolCall, agy, true)

  const resolved = resolveAllPaths(rawPaths, location.directory, location)
  if (!resolved) return fallbackPlan(toolCall, agy, true)

  const rules = pathRules(location.platform)
  const dir = rules.resolve(location.directory)
  const projectDir = rules.resolve(location.projectDirectory)
  const dangerousRoot = resolved.some((item) => {
    const parsedRoot = rules.parse(item.absolute).root
    return item.absolute === parsedRoot || item.absolute === dir || item.absolute === projectDir
  })
  if (dangerousRoot) return fallbackPlan(toolCall, agy, false)

  const resources = dedupe(resolved.flatMap((item) => item.resources))
  const external = externalDirectoryStep(resolved.flatMap((item) => item.external), agy)
  return {
    steps: [
      ...(external ? [external] : []),
      {
        action: "edit",
        resources,
        // Deleting a file should not grant blanket `edit:*` approval on "Always allow".
        save: undefined,
        metadata: compact({ filepath: resources.join(", "), operation: "delete", agy }),
      },
    ],
  }
}

function planMove(toolCall: ToolCallContext, location: LocationContext, agy: Record<string, unknown>): PermissionPlan {
  const pair = extractMovePair(toolCall)
  if (!pair) return fallbackPlan(toolCall, agy, true)

  const resolved = resolveAllPaths([pair.source, pair.destination], location.directory, location)
  if (!resolved) return fallbackPlan(toolCall, agy, true)

  const resources = dedupe(resolved.flatMap((item) => item.resources))
  const external = externalDirectoryStep(resolved.flatMap((item) => item.external), agy)
  return {
    steps: [
      ...(external ? [external] : []),
      {
        action: "edit",
        resources,
        save: pathActionSave(resources),
        metadata: compact({
          filepath: `${resolved[0].resources[0]} -> ${resolved[1].resources[0]}`,
          operation: "move",
          agy,
        }),
      },
    ],
  }
}

function planSearch(toolCall: ToolCallContext, location: LocationContext, agy: Record<string, unknown>): PermissionPlan {
  const input = asRecord(toolCall.rawInput)
  const name = toolCall.name ?? ""
  const localPaths = extractPaths(toolCall)
  const hasDomain = input !== undefined && (typeof input.domain === "string" || Array.isArray(input.domains))

  if (WEB_SEARCH_NAME.test(name) || (hasDomain && localPaths.length === 0)) {
    const query = firstString(input, QUERY_KEYS)
    if (!query) return fallbackPlan(toolCall, agy, true)
    return {
      steps: [
        {
          action: "websearch",
          resources: [query],
          save: ["*"],
          metadata: compact({ query, agy }),
        },
      ],
    }
  }

  if (GLOB_SEARCH_NAME.test(name)) {
    const pattern = firstString(input, PATTERN_KEYS) ?? (DIRECTORY_READ_NAME.test(name) ? "*" : undefined)
    if (!pattern) return fallbackPlan(toolCall, agy, true)
    const rawDir = localPaths[0] ?? "."
    const target = resolvePathTarget(rawDir, location.directory, location, "directory")
    if (!target) return fallbackPlan(toolCall, agy, true)
    const external = externalDirectoryStep(target.external, agy)
    return {
      steps: [
        ...(external ? [external] : []),
        {
          action: "glob",
          resources: [pattern],
          save: ["*"],
          metadata: compact({ path: rawDir, pattern, agy }),
        },
      ],
    }
  }

  const isGrep = GREP_SEARCH_NAME.test(name) || (localPaths.length > 0 && firstString(input, PATTERN_KEYS) !== undefined)
  if (!isGrep) return fallbackPlan(toolCall, agy, true)

  const pattern = firstString(input, PATTERN_KEYS)
  if (!pattern) return fallbackPlan(toolCall, agy, true)
  const rawPath = localPaths[0] ?? "."
  const target = resolvePathTarget(rawPath, location.directory, location)
  if (!target) return fallbackPlan(toolCall, agy, true)
  const external = externalDirectoryStep(target.external, agy)
  return {
    steps: [
      ...(external ? [external] : []),
      {
        action: "grep",
        resources: [pattern],
        save: ["*"],
        metadata: compact({ path: rawPath, pattern, agy }),
      },
    ],
  }
}

function planExecute(toolCall: ToolCallContext, location: LocationContext, agy: Record<string, unknown>): PermissionPlan {
  const input = asRecord(toolCall.rawInput)
  const rawCommand =
    firstString(input, COMMAND_KEYS) ??
    (input === undefined || Object.keys(input).length === 0 ? nonEmpty(toolCall.title) : undefined)
  if (!rawCommand) return fallbackPlan(toolCall, agy, true)

  const rawCwd = firstString(input, CWD_KEYS)
  const cwdTarget = rawCwd ? resolvePathTarget(rawCwd, location.directory, location, "directory") : undefined
  if (rawCwd && !cwdTarget) return opaqueShellPlan(rawCommand, "unresolved-cwd", rawCwd, agy)

  const analyzed = analyzeShell(rawCommand, { platform: location.platform })
  if (analyzed.kind === "opaque") return opaqueShellPlan(rawCommand, analyzed.reason, rawCwd, agy)

  const externals: ExternalEntry[] = [...(cwdTarget?.external ?? [])]
  let currentCwd = cwdTarget?.absolute ?? location.directory
  for (const directory of analyzed.directories) {
    const resolved = resolvePathTarget(directory, currentCwd, location, "directory")
    if (!resolved) return opaqueShellPlan(rawCommand, "unresolved-cd", rawCwd, agy)
    externals.push(...resolved.external)
    currentCwd = resolved.absolute
  }

  const external = externalDirectoryStep(externals, agy)
  const resources = analyzed.commands.map((item) => item.resource)
  const save =
    analyzed.commands.length > 0 && analyzed.commands.every((item) => item.save !== undefined)
      ? dedupe(analyzed.commands.flatMap((item) => (item.save ? [item.save] : [])))
      : undefined

  const steps: PermissionStep[] = [
    ...(external ? [external] : []),
    ...(resources.length > 0
      ? [
          {
            action: "shell",
            resources,
            save,
            metadata: compact({ command: rawCommand, cwd: rawCwd, agy }),
          },
        ]
      : []),
  ]
  if (steps.length === 0) return fallbackPlan(toolCall, agy, true)
  return { steps }
}

function opaqueShellPlan(
  command: string,
  reason: string,
  cwd: string | undefined,
  agy: Record<string, unknown>,
): PermissionPlan {
  return {
    opaqueShell: { command, reason },
    steps: [
      {
        action: "external_directory",
        resources: ["*"],
        save: undefined,
        metadata: compact({ command, cwd, reason, agy }),
      },
      {
        action: "shell",
        resources: [command],
        save: undefined,
        metadata: compact({ command, cwd, reason, opaque: true, agy }),
      },
    ],
  }
}

function planFetch(toolCall: ToolCallContext, agy: Record<string, unknown>): PermissionPlan {
  const input = asRecord(toolCall.rawInput)
  const rawUrl =
    firstString(input, URL_KEYS) ?? (toolCall.title && /^https?:\/\//i.test(toolCall.title.trim()) ? toolCall.title.trim() : undefined)
  if (!rawUrl) return fallbackPlan(toolCall, agy, true)

  const url = rawUrl.split("#")[0]
  const parsed = URL.parse(url)
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return fallbackPlan(toolCall, agy, true)
  if (parsed.username || parsed.password) return fallbackPlan(toolCall, agy, true)

  const method = typeof input?.method === "string" ? input.method.toUpperCase() : undefined
  const save = sitePatterns(url)
  return {
    steps: [
      {
        action: "webfetch",
        resources: [url],
        save: save.length > 0 ? save : undefined,
        metadata: compact({ url, method, agy }),
      },
    ],
  }
}

function fallbackPlan(toolCall: ToolCallContext, agy: Record<string, unknown>, allowSave: boolean): PermissionPlan {
  const value = fallbackResource(toolCall)
  const save = allowSave && !/[*?]/.test(value) ? [value] : undefined
  return {
    steps: [
      {
        action: "agy",
        resources: [value],
        save,
        metadata: compact({ kind: toolCall.kind, name: toolCall.name, input: toolCall.rawInput, agy }),
      },
    ],
  }
}

function fallbackResource(toolCall: ToolCallContext): string {
  return nonEmpty(toolCall.title) ?? nonEmpty(toolCall.name) ?? toolCall.kind ?? "tool"
}

/** Matches OpenCode's `Permission.site(url)` rule for webfetch "Always allow" patterns. */
export function sitePatterns(url: string): readonly string[] {
  const origin = /^https?:\/\/[^/\\?#@\s*]+(?=[/\\?#]|$)/i.exec(url)?.[0]
  if (origin) return [origin, `${origin}/*`]
  return /[*?]/.test(url) ? [] : [url]
}

function resolveAllPaths(
  rawPaths: readonly string[],
  baseDir: string,
  location: LocationContext,
  kindHint?: "file" | "directory",
): readonly ResolvedPath[] | undefined {
  const resolved: ResolvedPath[] = []
  for (const raw of rawPaths) {
    const target = resolvePathTarget(raw, baseDir, location, kindHint)
    if (!target) return undefined
    resolved.push(target)
  }
  return resolved
}

function resolvePathTarget(
  rawPath: string,
  baseDir: string,
  location: LocationContext,
  kindHint?: "file" | "directory",
): ResolvedPath | undefined {
  const platform = location.platform ?? process.platform
  const rules = pathRules(platform)
  const home = location.home ?? os.homedir()
  const decoded = decodeLocalPath(rawPath, platform)
  if (!decoded) return undefined

  const expanded = expandHome(normalizeWindowsPath(decoded, platform), home, platform, rules)
  if (!expanded) return undefined

  const normalizedBase = normalizeWindowsPath(baseDir, platform)
  const normalizedDir = rules.resolve(normalizeWindowsPath(location.directory, platform))
  const normalizedProject = rules.resolve(normalizeWindowsPath(location.projectDirectory, platform))
  const absolute = rules.resolve(normalizedBase, expanded)

  const checkHostFs = platform === process.platform
  const realAbsolute = checkHostFs ? resolveRealPath(absolute, rules) : absolute
  const realDir = checkHostFs ? resolveRealPath(normalizedDir, rules) : normalizedDir
  const realProject = checkHostFs ? resolveRealPath(normalizedProject, rules) : normalizedProject

  const lexicalInternal = isWithinProject(absolute, normalizedDir, normalizedProject, rules)
  const realInternal = isWithinProject(realAbsolute, realDir, realProject, rules)

  const lexicalResource = lexicalInternal ? toPosix(rules.relative(normalizedDir, absolute) || ".") : toPosix(absolute)
  const realResource = realInternal ? toPosix(rules.relative(realDir, realAbsolute) || ".") : toPosix(realAbsolute)
  const resources = dedupe([lexicalResource, realResource])

  const external: ExternalEntry[] = []
  if (!lexicalInternal) {
    external.push(externalBoundary(absolute, rules, kindHint, checkHostFs))
  }
  if (!realInternal) {
    const entry = externalBoundary(realAbsolute, rules, kindHint, checkHostFs)
    if (!external.some((existing) => existing.resource === entry.resource)) external.push(entry)
  }

  return { absolute, resources, external }
}

function externalBoundary(
  absolute: string,
  rules: path.PlatformPath,
  kindHint: "file" | "directory" | undefined,
  checkHostFs: boolean,
): ExternalEntry {
  const stat =
    kindHint === undefined && checkHostFs ? Result.try(() => fs.statSync(absolute).isDirectory()) : undefined
  const isDirectory = kindHint === "directory" || (stat !== undefined && Result.isSuccess(stat) && stat.success)
  const boundaryDir = isDirectory ? absolute : rules.dirname(absolute)
  return {
    parentDir: toPosix(boundaryDir),
    filepath: toPosix(absolute),
    resource: toPosix(rules.join(boundaryDir, "*")),
  }
}

function externalDirectoryStep(
  entries: readonly ExternalEntry[],
  agy: Record<string, unknown>,
): PermissionStep | undefined {
  const unique = entries.filter(
    (entry, index) => entries.findIndex((other) => other.resource === entry.resource) === index,
  )
  if (unique.length === 0) return undefined
  const resources = unique.map((item) => item.resource)
  return {
    action: "external_directory",
    resources,
    save: resources,
    metadata: compact({
      parentDir: unique[0].parentDir,
      filepath: unique[0].filepath,
      agy,
    }),
  }
}

function pathActionSave(resources: readonly string[]): readonly string[] | undefined {
  const sensitive = resources.some(isEnvResource)
  if (!sensitive) return ["*"]
  const exact = resources.filter((item) => !/[*?]/.test(item))
  return exact.length === resources.length ? exact : undefined
}

function isEnvResource(resource: string): boolean {
  const base = path.posix.basename(resource.replaceAll("\\", "/")).toLowerCase()
  if (base === ".env.example") return false
  return base === ".env" || base.startsWith(".env.")
}

function decodeLocalPath(raw: string, platform: NodeJS.Platform): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith("file://")) {
    const parsed = URL.parse(trimmed)
    if (!parsed) return undefined
    const decoded = Result.try(() => decodeURIComponent(parsed.pathname))
    if (Result.isFailure(decoded)) return undefined
    if (platform === "win32" && /^\/[A-Za-z]:/.test(decoded.success)) return decoded.success.slice(1)
    return decoded.success
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return undefined
  return trimmed
}

function expandHome(
  input: string,
  home: string,
  platform: NodeJS.Platform,
  rules: path.PlatformPath,
): string | undefined {
  if (input === "~") return home
  if (input.startsWith("~/") || (platform === "win32" && input.startsWith("~\\")))
    return rules.join(home, input.slice(2))
  if (input.startsWith("~")) return undefined
  return input
}

function normalizeWindowsPath(input: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return input
  return input
    .replace(/^\/([a-zA-Z]):(?:[\\/]|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`)
    .replace(/^\/([a-zA-Z])(?:\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`)
    .replace(/^\/cygdrive\/([a-zA-Z])(?:\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`)
    .replace(/^\/mnt\/([a-zA-Z])(?:\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`)
}

function resolveRealPath(target: string, rules: path.PlatformPath): string {
  const tail: string[] = []
  let current = target
  while (true) {
    const real = Result.try(() => fs.realpathSync(current))
    if (Result.isSuccess(real)) return tail.length > 0 ? rules.join(real.success, ...tail.toReversed()) : real.success
    const parent = rules.dirname(current)
    if (parent === current) return target
    tail.push(rules.basename(current))
    current = parent
  }
}

function isWithinProject(
  absolute: string,
  directory: string,
  projectDirectory: string,
  rules: path.PlatformPath,
): boolean {
  if (contains(directory, absolute, rules)) return true
  const projectRoot = rules.parse(projectDirectory).root
  return projectDirectory !== projectRoot && contains(projectDirectory, absolute, rules)
}

function contains(parent: string, child: string, rules: path.PlatformPath): boolean {
  const relative = rules.relative(parent, child)
  return relative === "" || (!rules.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${rules.sep}`))
}

function pathRules(platform: NodeJS.Platform | undefined): path.PlatformPath {
  return (platform ?? process.platform) === "win32" ? path.win32 : path.posix
}

function toPosix(value: string): string {
  return value.replaceAll("\\", "/")
}

function extractPaths(toolCall: ToolCallContext): readonly string[] {
  const fromLocations = (toolCall.locations ?? []).map((item) => item.path).filter((value) => value.trim().length > 0)
  if (fromLocations.length > 0) return dedupe(fromLocations)

  const input = asRecord(toolCall.rawInput)
  if (!input) return []

  const direct = firstString(input, SINGLE_PATH_KEYS)
  const listed = MULTI_PATH_KEYS.flatMap((key) => {
    const value = input[key]
    if (!Array.isArray(value)) return []
    return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
  })
  return dedupe([...(direct ? [direct] : []), ...listed])
}

function extractMovePair(toolCall: ToolCallContext): { readonly source: string; readonly destination: string } | undefined {
  const input = asRecord(toolCall.rawInput)
  const source = firstString(input, MOVE_SOURCE_KEYS)
  const destination = firstString(input, MOVE_DEST_KEYS)
  if (source && destination) return { source, destination }

  const locations = dedupe(
    (toolCall.locations ?? []).map((item) => item.path).filter((value) => value.trim().length > 0),
  )
  if (locations.length >= 2) return { source: locations[0], destination: locations[1] }
  return undefined
}

function editDiffPreview(content: readonly ToolCallContent[] | undefined) {
  const diffs = (content ?? []).filter(
    (item): item is Extract<ToolCallContent, { type: "diff" }> => item.type === "diff",
  )
  if (diffs.length === 0) return undefined
  const files = diffs.map((item) => {
    const removed = (item.oldText ?? "").split("\n").map((line) => `-${line}`)
    const added = item.newText.split("\n").map((line) => `+${line}`)
    const patch = [
      `--- ${item.oldText == null ? "/dev/null" : `a/${item.path}`}`,
      `+++ b/${item.path}`,
      "@@ -1 +1 @@",
      ...(item.oldText == null ? [] : removed),
      ...added,
    ].join("\n")
    return { file: item.path, patch }
  })
  return {
    files,
    diff: files.map((item) => item.patch).join("\n"),
  }
}

function firstString(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function nonEmpty(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function dedupe(items: readonly string[]): readonly string[] {
  return [...new Set(items)]
}

function compact(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined))
}

/** Classifies a failed `ctx.permission.assert` Cause into BlockedError, CorrectedError, or DeclinedError. */
export function classifyPermissionCause(cause: Cause.Cause<unknown>): Exclude<PermissionDecision, { readonly outcome: "allow" }> {
  for (const reason of cause.reasons) {
    if (Cause.isDieReason(reason)) {
      if (errorTag(reason.defect) === "Permission.DeclinedError") return { outcome: "declined" }
      continue
    }
    if (!Cause.isFailReason(reason)) continue
    const error = reason.error
    const innerTag = errorTag(asRecord(error)?.error) ?? errorTag(error)
    const message = errorMessage(error)
    if (innerTag === "Permission.DeclinedError") return { outcome: "declined" }
    if (innerTag === "Permission.CorrectedError") return { outcome: "corrected", reason: message }
    if (innerTag === "Permission.BlockedError") return { outcome: "blocked", reason: message }
    return { outcome: "blocked", reason: message }
  }
  return { outcome: "declined" }
}

function errorTag(value: unknown): string | undefined {
  const record = asRecord(value)
  return typeof record?._tag === "string" ? record._tag : undefined
}

function errorMessage(value: unknown): string | undefined {
  if (value instanceof Error && value.message) return value.message
  const record = asRecord(value)
  if (typeof record?.message === "string" && record.message) return record.message
  if (typeof record?.feedback === "string" && record.feedback) return record.feedback
  return undefined
}
