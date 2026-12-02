import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { ContentBlock } from "@agentclientprotocol/sdk"
import os from "node:os"
import path from "node:path"

// Images up to this size travel inline; ACP messages are capped at 32 MB.
const INLINE_IMAGE_BYTES = 8 * 1024 * 1024

/**
 * What the user added since agy last answered, as ACP content. agy keeps its own history, so earlier turns are not
 * resent. Images go inline; other files are written under the temp directory and handed over by path.
 */
export async function latestPrompt(prompt: LanguageModelV3Prompt, sessionID: string): Promise<ContentBlock[]> {
  const last = prompt.findLastIndex((message) => message.role === "assistant")
  const parts = prompt.slice(last + 1).flatMap((message) => (message.role === "user" ? message.content : []))
  const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n")
  const files = await Promise.all(parts.flatMap((part) => (part.type === "file" ? [attachment(part, sessionID)] : [])))
  return [...(text ? [{ type: "text" as const, text }] : []), ...files]
}

async function attachment(
  part: Extract<LanguageModelV3Prompt[number]["content"][number], { type: "file" }>,
  sessionID: string,
): Promise<ContentBlock> {
  const name = part.filename ?? "attachment"
  if (part.data instanceof URL) return { type: "resource_link", name, uri: part.data.href, mimeType: part.mediaType }
  const bytes = typeof part.data === "string" ? Buffer.from(part.data, "base64") : Buffer.from(part.data)
  if (part.mediaType.startsWith("image/") && bytes.length <= INLINE_IMAGE_BYTES)
    return { type: "image", mimeType: part.mediaType, data: bytes.toString("base64") }
  const hash = new Bun.CryptoHasher("sha1").update(bytes).digest("hex").slice(0, 12)
  const file = path.join(os.tmpdir(), "opencode-agy", sessionID, `${hash}-${path.basename(name)}`)
  await Bun.write(file, bytes)
  return { type: "resource_link", name, uri: Bun.pathToFileURL(file).href, mimeType: part.mediaType }
}
