import {
  ClientSideConnection,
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
}

const key = (sessionID: string) => `acp-session:${sessionID}`

/** One lazily started `agy acp` process shared by every OpenCode session, with one ACP session per OpenCode session. */
export function make(input: { readonly storage: Storage; readonly directory: string; readonly command?: string }) {
  const listeners = new Map<string, Listener>()
  const live = new Map<string, string>()
  let started: Promise<Process> | undefined

  const start = () => {
    started ??= connect().catch((error) => {
      started = undefined
      throw error
    })
    return started
  }

  const connect = async () => {
    const child = spawn(input.command ?? "agy", ["acp", "--disable-telemetry"], { stdio: ["pipe", "pipe", "ignore"] })
    const failed = new Promise<never>((_, reject) => child.once("error", reject))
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
    void connection.closed.then(() => {
      if (started) started = undefined
      live.clear()
      listeners.clear()
    })
    await Promise.race([connection.initialize({ protocolVersion: 1, clientCapabilities: {} }), failed])
    return { child, connection }
  }

  const session = async (sessionID: string) => {
    const known = live.get(sessionID)
    if (known) return known
    const { connection } = await start()
    const saved = await input.storage.get(key(sessionID))
    const opened = saved
      ? await connection
          .resumeSession({ sessionId: saved, cwd: input.directory, mcpServers: [] })
          .then(() => saved)
          .catch(() => undefined)
      : undefined
    const acpID = opened ?? (await connection.newSession({ cwd: input.directory, mcpServers: [] })).sessionId
    if (acpID !== saved) await input.storage.set(key(sessionID), acpID)
    live.set(sessionID, acpID)
    return acpID
  }

  return {
    /** Sends one prompt to the session's agy conversation and resolves when agy's own loop ends the turn. */
    prompt: async (
      sessionID: string,
      text: string,
      listener: Listener,
      signal: AbortSignal,
    ): Promise<PromptResponse> => {
      const sessionId = await session(sessionID)
      const { connection } = await start()
      listeners.set(sessionId, listener)
      const cancel = () => void connection.cancel({ sessionId }).catch(() => {})
      if (signal.aborted) cancel()
      signal.addEventListener("abort", cancel, { once: true })
      return connection.prompt({ sessionId, prompt: [{ type: "text", text }] }).finally(() => {
        signal.removeEventListener("abort", cancel)
        listeners.delete(sessionId)
      })
    },
    /** Releases agy's in-memory session; the saved ID still lets the conversation resume later. */
    release: async (sessionID: string) => {
      const acpID = live.get(sessionID)
      if (!acpID) return
      live.delete(sessionID)
      const process = await start()
      await process.connection.closeSession({ sessionId: acpID }).catch(() => {})
      if (live.size === 0) process.child.kill()
    },
    forget: (sessionID: string) => input.storage.remove(key(sessionID)),
    dispose: () => {
      void started?.then((process) => process.child.kill()).catch(() => {})
    },
  }
}

export type Agy = ReturnType<typeof make>
