// Stable conversation references and display names. Links carry only the
// session ID, creation time and a host tag, never the raw hostname or owner.

export function hostTag(hostname: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < hostname.length; i++) {
    h ^= hostname.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, "0")
}

export type ConversationLinkInput = {
  source: string
  created: number | string
  hostname: string
}

export function conversationLink({ source, created, hostname }: ConversationLinkInput): string {
  return `broski://conversation/${source}?created=${created}&host=${hostTag(hostname)}`
}

const whitespace = /[\s\p{Cc}]+/gu
const markdownSpecial = /[\[\]`*_<>!&~]/g

const collapse = (value: string) => value.replace(whitespace, " ").trim()

export function truncateCharacters(value: string, max: number): string {
  const characters = Array.from(value)
  return characters.length <= max ? value : characters.slice(0, max).join("")
}

export function capTitle(title: string): string {
  return truncateCharacters(collapse(title), 200)
}

export function conversationName(title?: string | null, task?: string | null): string {
  const named = collapse(typeof title === "string" ? title : "")
  if (named) return truncateCharacters(named, 200)
  // Trim, shorten, then collapse. `broski brief` trims and shortens the same way,
  // so every shown name matches.
  return collapse(truncateCharacters(typeof task === "string" ? task.trimStart() : "", 80))
}

export function conversationMarkdown(name: string, link?: string | null): string {
  const escaped = collapse(name)
    .replace(/\\/g, "\\\\")
    .replace(markdownSpecial, character => `\\${character}`)
  return link ? `[${escaped}](${link})` : escaped
}

type PinnedIdentity = [string, string, number, string, string]
export const parseIdentity = (value?: string | null): PinnedIdentity | undefined => {
  if (!value) return
  try {
    const parts: unknown = JSON.parse(value)
    if (Array.isArray(parts) && parts.length === 5 &&
        typeof parts[0] === "string" && typeof parts[1] === "string" && typeof parts[2] === "number" &&
        typeof parts[3] === "string" && typeof parts[4] === "string" && parts[4].startsWith("/"))
      return parts as PinnedIdentity
  } catch {}
}

export type ConversationGrant = {
  source: string
  identity?: string | null
  title?: string | null
  task?: string | null
  conversation?: string | null
}

export type MatchedConversation<T extends ConversationGrant> = {
  grant: T
  name: string
  link?: string
}

export type ConversationMatch<T extends ConversationGrant> =
  | { status: "match"; match: MatchedConversation<T> }
  | { status: "ambiguous"; matches: MatchedConversation<T>[] }
  | { status: "none" }

const grantName = (grant: ConversationGrant) =>
  typeof grant.conversation === "string" && collapse(grant.conversation)
    ? conversationName(grant.conversation, "")
    : conversationName(grant.title, grant.task)

export const grantLink = (grant: ConversationGrant) => {
  const identity = parseIdentity(grant.identity)
  if (!identity) return
  return conversationLink({ source: grant.source, created: identity[2], hostname: identity[1] })
}

const describe = <T extends ConversationGrant>(grant: T): MatchedConversation<T> => {
  const link = grantLink(grant)
  return { grant, name: grantName(grant), ...(link ? { link } : {}) }
}

// A first check pins the identity before the caller's grants are read again.
export const withObserved = <T extends { source: string; identity: string }>(
  grants: readonly T[], observations: readonly { source: string; identity?: unknown }[],
): T[] => grants.map(grant => {
  const identity = observations.find(item => item.source === grant.source)?.identity
  return typeof identity === "string" && identity ? { ...grant, identity } : grant
})

const normalizeName = (value: string) => collapse(value).toLowerCase()

const parseLink = (value: string) => {
  const match = /^broski:\/\/conversation\/([^/?#\s]+)\?([^\s]*)$/.exec(value)
  if (!match) return
  const params = new URLSearchParams(match[2])
  const created = params.get("created")
  const host = params.get("host")
  if (created === null || host === null || !/^[0-9a-f]{8}$/.test(host)) return
  return { source: match[1], created, host }
}

const extractLink = (value: string) => {
  if (value.startsWith("broski://")) return value
  const markdown = /^\[(?:\\.|[^\]\\])*\]\((broski:\/\/[^)\s]+)\)$/.exec(value)
  if (markdown) return markdown[1]
}

const result = <T extends ConversationGrant>(matches: MatchedConversation<T>[]): ConversationMatch<T> => {
  if (matches.length === 1) return { status: "match", match: matches[0] }
  if (matches.length > 1) return { status: "ambiguous", matches }
  return { status: "none" }
}

export function matchConversation<T extends ConversationGrant>(input: string, grants: readonly T[]): ConversationMatch<T> {
  const value = input.trim()
  const rawLink = extractLink(value)
  if (rawLink !== undefined) {
    const link = parseLink(rawLink)
    if (!link) return { status: "none" }
    const matches = grants.filter(grant => {
      if (grant.source !== link.source) return false
      const identity = parseIdentity(grant.identity)
      return !!identity && String(identity[2]) === link.created && hostTag(identity[1]) === link.host
    }).map(describe)
    return result(matches)
  }
  const exact = grants.filter(grant => grant.source === value).map(describe)
  if (exact.length) return result(exact)
  const normalized = normalizeName(value)
  if (!normalized) return { status: "none" }
  const matches = grants
    .filter(grant => normalizeName(grantName(grant)) === normalized)
    .map(describe)
  return result(matches)
}
