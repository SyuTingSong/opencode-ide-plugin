import {
  ClientSideConnection,
  type ContentBlock,
  ndJsonStream,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionConfigSelectOptions,
  type SessionUpdate,
} from "@agentclientprotocol/sdk"
import { spawn, type ChildProcess } from "node:child_process"
import { Readable, Writable } from "node:stream"

export interface SessionConfig {
  readonly model: string
  readonly effort: string
}

export interface Listener {
  readonly update: (update: SessionUpdate) => void
  readonly permission: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>
}

export interface Storage {
  readonly get: (key: string) => Promise<string | undefined>
  readonly set: (key: string, value: string) => Promise<void>
  readonly remove: (key: string) => Promise<void>
}

interface LiveSession {
  readonly id: string
  configOptions: SessionConfigOption[]
}

interface Process {
  readonly child: ChildProcess
  readonly connection: ClientSideConnection
  /** OpenCode session ID to live ACP session, for the sessions this process has open. */
  readonly live: Map<string, LiveSession>
  readonly listeners: Map<string, Listener>
}

const key = (sessionID: string) => `acp-session:${sessionID}`

/** One lazily started `agy acp` process shared by every OpenCode session, with one ACP session per OpenCode session. */
export function make(input: { readonly storage: Storage; readonly directory: string; readonly command?: string }) {
  let started: Promise<Process> | undefined
  let ready: Process | undefined

  const start = () => {
    if (started) return started
    const next = connect()
    started = next
    const forget = () => {
      if (started !== next) return
      started = undefined
      ready = undefined
    }
    next.then((process) => {
      if (started === next) ready = process
      return process.connection.closed.then(forget)
    }, forget)
    return next
  }

  const connect = async () => {
    const child = spawn(input.command ?? "agy", ["acp", "--disable-telemetry"], { stdio: ["pipe", "pipe", "ignore"] })
    const failed = new Promise<never>((_, reject) => child.once("error", reject))
    const live = new Map<string, LiveSession>()
    const listeners = new Map<string, Listener>()
    const connection = new ClientSideConnection(
      () => ({
        sessionUpdate: async (notification) => {
          if (notification.update.sessionUpdate === "config_option_update") {
            for (const entry of live.values()) {
              if (entry.id === notification.sessionId) entry.configOptions = notification.update.configOptions
            }
          }
          listeners.get(notification.sessionId)?.update(notification.update)
        },
        requestPermission: async (request) => {
          const listener = listeners.get(request.sessionId)
          return listener ? listener.permission(request) : { outcome: { outcome: "cancelled" } }
        },
      }),
      ndJsonStream(
        Writable.toWeb(child.stdin!),
        Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
      ),
    )
    await Promise.race([connection.initialize({ protocolVersion: 1, clientCapabilities: {} }), failed])
    return { child, connection, live, listeners }
  }

  const session = async (process: Process, sessionID: string): Promise<LiveSession> => {
    const known = process.live.get(sessionID)
    if (known) return known
    const saved = await input.storage.get(key(sessionID))
    const resumed = saved
      ? await process.connection
          .resumeSession({ sessionId: saved, cwd: input.directory, mcpServers: [] })
          .then((response) => ({ id: saved, configOptions: response.configOptions ?? [] }))
          .catch(() => undefined)
      : undefined
    const live: LiveSession =
      resumed ??
      (await process.connection
        .newSession({ cwd: input.directory, mcpServers: [] })
        .then((response): LiveSession => ({ id: response.sessionId, configOptions: response.configOptions ?? [] })))
    if (live.id !== saved) await input.storage.set(key(sessionID), live.id)
    process.live.set(sessionID, live)
    return live
  }

  return {
    /** Sends one prompt to the session's agy conversation and resolves when agy's own loop ends the turn. */
    prompt: async (
      sessionID: string,
      prompt: ContentBlock[],
      config: SessionConfig,
      listener: Listener,
      signal: AbortSignal,
    ): Promise<PromptResponse> => {
      const process = await start()
      const live = await session(process, sessionID)
      await configure(process, live, config)
      process.listeners.set(live.id, listener)
      const cancel = () => void process.connection.cancel({ sessionId: live.id }).catch(() => {})
      if (signal.aborted) cancel()
      signal.addEventListener("abort", cancel, { once: true })
      return process.connection.prompt({ sessionId: live.id, prompt }).finally(() => {
        signal.removeEventListener("abort", cancel)
        process.listeners.delete(live.id)
      })
    },
    /** Releases agy's in-memory session; the saved ID still lets the conversation resume later. */
    release: async (sessionID: string) => {
      const process = await started?.catch(() => undefined)
      const live = process?.live.get(sessionID)
      if (!process || !live) return
      process.live.delete(sessionID)
      await process.connection.closeSession({ sessionId: live.id }).catch(() => {})
      if (process.live.size > 0) return
      if (ready !== process) return
      // The connection only reports closing after the exit, and a prompt may arrive before that.
      started = undefined
      ready = undefined
      process.child.kill()
    },
    forget: (sessionID: string) => input.storage.remove(key(sessionID)),
    dispose: () => {
      void started?.then((process) => process.child.kill()).catch(() => {})
    },
  }
}

async function configure(process: Process, live: LiveSession, config: SessionConfig) {
  await applySelectOption(process, live, "model", config.model)
  await applySelectOption(process, live, "thought_level", config.effort)
}

async function applySelectOption(process: Process, live: LiveSession, configId: string, value: string) {
  const current = selectOption(live.configOptions, configId)
  if (!selectValues(current.options).includes(value)) {
    throw new Error(`agy does not support ${configId} "${value}"`)
  }
  if (current.currentValue === value) return
  const response = await process.connection.setSessionConfigOption({
    sessionId: live.id,
    configId,
    value,
  })
  live.configOptions = response.configOptions
  const updated = selectOption(live.configOptions, configId)
  if (updated.currentValue !== value) {
    throw new Error(`agy failed to set ${configId} to "${value}" (got "${updated.currentValue}")`)
  }
}

function selectOption(options: SessionConfigOption[], configId: string) {
  const option = options.find((item) => item.id === configId)
  if (!option || option.type !== "select") {
    throw new Error(`agy session is missing select config option "${configId}"`)
  }
  return option
}

function selectValues(options: SessionConfigSelectOptions): string[] {
  return options.flatMap((entry) => ("options" in entry ? entry.options.map((item) => item.value) : [entry.value]))
}

export type Agy = ReturnType<typeof make>
