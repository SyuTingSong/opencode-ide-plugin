import {
  ClientSideConnection,
  type ContentBlock,
  ndJsonStream,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionUpdate,
} from "@agentclientprotocol/sdk"
import { spawn, type ChildProcess } from "node:child_process"
import { Readable, Writable } from "node:stream"

export interface Listener {
  readonly update: (update: SessionUpdate) => void
  readonly permission: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>
}

export interface Storage {
  readonly get: (key: string) => Promise<string | undefined>
  readonly set: (key: string, value: string) => Promise<void>
  readonly remove: (key: string) => Promise<void>
}

interface Process {
  readonly child: ChildProcess
  readonly connection: ClientSideConnection
  /** OpenCode session ID to ACP session ID, for the sessions this process has open. */
  readonly live: Map<string, string>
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
    const live = new Map<string, string>()
    const listeners = new Map<string, Listener>()
    const connection = new ClientSideConnection(
      () => ({
        sessionUpdate: async (notification) => listeners.get(notification.sessionId)?.update(notification.update),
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

  const session = async (process: Process, sessionID: string) => {
    const known = process.live.get(sessionID)
    if (known) return known
    const saved = await input.storage.get(key(sessionID))
    const opened = saved
      ? await process.connection
          .resumeSession({ sessionId: saved, cwd: input.directory, mcpServers: [] })
          .then(() => saved)
          .catch(() => undefined)
      : undefined
    const acpID = opened ?? (await process.connection.newSession({ cwd: input.directory, mcpServers: [] })).sessionId
    if (acpID !== saved) await input.storage.set(key(sessionID), acpID)
    process.live.set(sessionID, acpID)
    return acpID
  }

  return {
    /** Sends one prompt to the session's agy conversation and resolves when agy's own loop ends the turn. */
    prompt: async (
      sessionID: string,
      prompt: ContentBlock[],
      listener: Listener,
      signal: AbortSignal,
    ): Promise<PromptResponse> => {
      const process = await start()
      const sessionId = await session(process, sessionID)
      process.listeners.set(sessionId, listener)
      const cancel = () => void process.connection.cancel({ sessionId }).catch(() => {})
      if (signal.aborted) cancel()
      signal.addEventListener("abort", cancel, { once: true })
      return process.connection.prompt({ sessionId, prompt }).finally(() => {
        signal.removeEventListener("abort", cancel)
        process.listeners.delete(sessionId)
      })
    },
    /** Releases agy's in-memory session; the saved ID still lets the conversation resume later. */
    release: async (sessionID: string) => {
      const process = await started?.catch(() => undefined)
      const acpID = process?.live.get(sessionID)
      if (!process || !acpID) return
      process.live.delete(sessionID)
      await process.connection.closeSession({ sessionId: acpID }).catch(() => {})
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

export type Agy = ReturnType<typeof make>
