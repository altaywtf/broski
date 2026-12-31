import { OpenCode } from "@opencode/client"

// Isolated, read-only observer for one owner-approved remote OpenCode service.
// The caller supplies the authenticated transport; this module never reads,
// stores, logs or returns credentials. Only the routes below can leave here.
const SESSION = /^ses_[a-zA-Z0-9_-]+$/
const MESSAGE = /^msg_[a-zA-Z0-9_-]+$/
const MAX_IDENTITY = 2048
const MAX_PAGES = 20
const PAGE_LIMIT = 50

export type RemoteTransport = (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => ReturnType<typeof globalThis.fetch>

export const EVENT_TYPES = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.status",
  "session.idle",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.inbox.delivery.changed",
  "session.synthetic",
  "session.shell.started",
  "session.shell.ended",
  "session.moved",
  "session.archived",
  "session.unarchived",
  "session.deleted",
  "experimental.job.updated",
] as const

export type RemoteService = {
  origin: string
  hostname: string
  pid: number
  version: string
}

export type RemoteSession = {
  source: string
  created: number
  projectID: string
  directory: string
}

export type RemoteBinding = {
  service: RemoteService
  session: RemoteSession
}

export type RemoteGrant = {
  source: string
  revision: number
  generation: number
  since: number
  identity?: string
  receipts?: ReadonlyArray<{ id: string; kind: string; observed: number | null }>
}

export type RemoteObservation = {
  source: string
  revision: number
  generation: number
  coverage: "current" | "pending" | "unavailable"
  latest: string
  cancel: string
  identity: string
  execution: "running" | "idle" | "unknown"
  action: string
  deliveries: Array<{ id: string; state: "queued" | "observed"; action?: string }>
}

export type ReadOnlyClient = {
  readonly origin: string
  serverOffset(): number
  info(signal?: AbortSignal): Promise<unknown>
  session(id: string, signal?: AbortSignal): Promise<unknown>
  active(signal?: AbortSignal): Promise<unknown>
  inbox(id: string, signal?: AbortSignal): Promise<unknown>
  messages(id: string, query: MessageQuery, signal?: AbortSignal): Promise<unknown>
  jobs(id: string, signal?: AbortSignal): Promise<unknown>
  events(signal?: AbortSignal): AsyncIterable<unknown>
}

type MessageQuery = {
  limit: 50
  order?: "desc"
  type?: "user"
  cursor?: string
}

export type RemoteSignal = {
  id?: string
  type: string
  sessionID: string
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const integer = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value)

const originOf = (value: string) => {
  const url = new URL(value)
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      url.pathname !== "/") throw Error("Expected an HTTP(S) service origin without credentials, path or query")
  return url.origin
}

const allowedTypes = new Set<string>(EVENT_TYPES)

// Only fixed GET routes for granted sessions may cross the injected transport.
// Redirects, other origins, write methods, bodies and unknown queries fail before
// reaching the caller's transport.
function guard(input: {
  origin: string
  sessions: ReadonlySet<string>
  transport: RemoteTransport
}): RemoteTransport {
  return async (resource, init) => {
    if (!(resource instanceof URL) && typeof resource !== "string") throw Error("Unsupported remote request")
    const url = resource instanceof URL ? resource : new URL(resource)
    if (url.origin !== input.origin || url.username || url.password || url.hash) throw Error("Remote origin mismatch")
    if ((init?.method ?? "GET").toUpperCase() !== "GET" || init?.body !== undefined) throw Error("Remote write refused")
    const path = url.pathname
    const message = /^\/api\/session\/([^/]+)\/message$/.exec(path)
    const inbox = /^\/api\/session\/([^/]+)\/inbox$/.exec(path)
    const session = path === "/api/session/active" ? null : /^\/api\/session\/([^/]+)$/.exec(path)
    const id = message?.[1] ?? inbox?.[1] ?? session?.[1]
    if (id !== undefined && (!input.sessions.has(id) || !SESSION.test(id))) throw Error("Remote session is not allowed")
    const fixed = path === "/api/info" || path === "/api/session/active" || path === "/api/experimental/job" ||
      path === "/api/event" || (id !== undefined && (path === `/api/session/${id}` || path === `/api/session/${id}/inbox` ||
        path === `/api/session/${id}/message`))
    if (!fixed) throw Error("Remote endpoint is not allowed")
    const entries = Array.from(url.searchParams.entries())
    if (path === `/api/session/${id}/message`) {
      const keys = new Set(entries.map(([key]) => key))
      if (!Array.from(keys).every(key => ["type", "limit", "order", "cursor"].includes(key)) ||
          entries.some(([key, value]) => key === "type" ? value !== "user" :
            key === "limit" ? value !== String(PAGE_LIMIT) :
            key === "order" ? value !== "desc" : !value || value.length > 4096) ||
          (keys.has("cursor") && keys.has("order"))) throw Error("Remote message query is not allowed")
    } else if (path === "/api/experimental/job") {
      if (entries.length !== 1 || entries[0]![0] !== "sessionID" || !input.sessions.has(entries[0]![1]) ||
          !SESSION.test(entries[0]![1])) throw Error("Remote job query is not allowed")
    } else if (path === "/api/event") {
      if (!entries.every(([key, value]) => key === "types" && allowedTypes.has(value))) throw Error("Remote event query is not allowed")
    } else if (entries.length !== 0) {
      throw Error("Remote query is not allowed")
    }
    return input.transport(url, { ...init, redirect: "error" })
  }
}

export function createReadOnlyClient(input: {
  origin: string
  sessions: readonly string[]
  transport: RemoteTransport
}): ReadOnlyClient {
  const origin = originOf(input.origin)
  if (!input.sessions.length || input.sessions.some(id => !SESSION.test(id))) throw Error("Invalid remote session allowlist")
  const allowed = new Set(input.sessions)
  if (allowed.size !== input.sessions.length) throw Error("Duplicate remote session allowlist")
  // HTTP Date has one-second resolution. Each header bounds the service clock
  // offset to a 999 ms interval; keep the intersection of observed intervals.
  let offsetLow = -Infinity
  let offsetHigh = Infinity
  const captureDate: RemoteTransport = async (resource, init) => {
    const response = await input.transport(resource, init)
    const date = response.headers.get("date")
    if (date) {
      const parsed = Date.parse(date)
      if (Number.isFinite(parsed)) {
        const low = parsed - Date.now()
        const high = low + 999
        const nextLow = Math.max(offsetLow, low)
        const nextHigh = Math.min(offsetHigh, high)
        if (nextLow <= nextHigh) {
          offsetLow = nextLow
          offsetHigh = nextHigh
        } else {
          offsetLow = low
          offsetHigh = high
        }
      }
    }
    return response
  }
  const sdk = OpenCode.make({
    baseUrl: origin,
    fetch: guard({ origin, sessions: allowed, transport: captureDate }) as unknown as typeof globalThis.fetch,
  })
  const sessionID = (id: string) => {
    if (!allowed.has(id)) throw Error("Remote session is not allowed")
    return id
  }
  return {
    origin,
    // When the interval contains zero, compare in the caller's clock directly;
    // otherwise use the latest possible offset so pre-grant items never match.
    serverOffset: () => offsetLow <= 0 && 0 <= offsetHigh ? 0 : offsetHigh,
    info: signal => sdk.server.info({ signal }),
    session: (id, signal) => sdk.session.get({ sessionID: sessionID(id) }, { signal }),
    active: signal => sdk.session.active({ signal }),
    inbox: (id, signal) => sdk.session.inbox.list({ sessionID: sessionID(id) }, { signal }),
    messages: (id, query, signal) => sdk.message.list({ sessionID: sessionID(id), ...query }, { signal }),
    jobs: (id, signal) => sdk.experimental.job.list({ sessionID: sessionID(id) }, { signal }),
    events: signal => sdk.event.subscribe({ types: [...EVENT_TYPES], signal }),
  }
}

function parseInfo(raw: unknown) {
  if (!record(raw) || typeof raw.hostname !== "string" || !raw.hostname || !integer(raw.pid) || raw.pid < 1 ||
      typeof raw.version !== "string" || !raw.version) return
  return { hostname: raw.hostname, pid: raw.pid, version: raw.version }
}

function parseSession(raw: unknown) {
  if (!record(raw) || !SESSION.test(String(raw.id)) || raw.fork !== undefined || raw.parentID !== undefined ||
      raw.revert !== undefined || typeof raw.projectID !== "string" || !raw.projectID || !record(raw.time) ||
      !integer(raw.time.created) || raw.time.created <= 0 || raw.time.archived !== undefined ||
      !record(raw.location) || typeof raw.location.directory !== "string" || !raw.location.directory.startsWith("/")) return
  return {
    id: raw.id as string,
    projectID: raw.projectID,
    created: raw.time.created,
    directory: raw.location.directory,
  }
}

function parseActive(raw: unknown) {
  if (!record(raw)) throw Error("Malformed active session response")
  for (const [id, value] of Object.entries(raw)) {
    if (!SESSION.test(id) || !record(value) || value.type !== "running") throw Error("Malformed active session response")
  }
  return raw
}

function parseInbox(raw: unknown) {
  if (!Array.isArray(raw) || raw.some(item => !record(item))) throw Error("Malformed inbox response")
  return raw
}

function parseMessagePage(raw: unknown, userOnly: boolean) {
  if (!record(raw) || !Array.isArray(raw.data) || (raw.cursor !== undefined && !record(raw.cursor))) {
    throw Error("Malformed message response")
  }
  const cursor = raw.cursor as Record<string, unknown> | undefined
  if (cursor?.next !== undefined && cursor.next !== null && (typeof cursor.next !== "string" || !cursor.next || cursor.next.length > 4096)) {
    throw Error("Malformed message cursor")
  }
  const data = raw.data.map((item): {
    id: string
    type: string
    text?: string
    created: number
    content?: Array<{ type?: string; name?: string; state?: { status?: string } }>
  } => {
    if (!record(item) || !MESSAGE.test(String(item.id)) || typeof item.type !== "string" ||
        !record(item.time) || !integer(item.time.created) || item.time.created < 0) throw Error("Malformed message")
    if (userOnly && (item.type !== "user" || typeof item.text !== "string")) throw Error("Malformed user message")
    if (item.content !== undefined && (!Array.isArray(item.content) || item.content.some(part => !record(part) ||
        (part.type !== undefined && typeof part.type !== "string") ||
        (part.name !== undefined && typeof part.name !== "string") ||
        (part.state !== undefined && (!record(part.state) || (part.state.status !== undefined && typeof part.state.status !== "string")))))) {
      throw Error("Malformed message content")
    }
    return {
      id: item.id as string,
      type: item.type,
      ...(typeof item.text === "string" ? { text: item.text } : {}),
      created: item.time.created,
      ...(item.content !== undefined ? { content: item.content as Array<{ type?: string; name?: string; state?: { status?: string } }> } : {}),
    }
  })
  return { data, cursor: typeof cursor?.next === "string" ? cursor.next : undefined }
}

function parseJobs(raw: unknown, source: string) {
  if (!Array.isArray(raw) || raw.some(job => !record(job) || (job.sessionID !== undefined && typeof job.sessionID !== "string"))) {
    throw Error("Malformed job response")
  }
  // A server ignoring the session filter must not make an unrelated job block this grant.
  return raw.filter(job => job.sessionID === source)
}

function validateGrant(grant: RemoteGrant) {
  if (!SESSION.test(grant.source) || !integer(grant.revision) || grant.revision < 1 ||
      !integer(grant.generation) || grant.generation < 0 || !integer(grant.since) || grant.since < 0) {
    throw Error("Invalid remote grant")
  }
}

const timeout = (parent: AbortSignal | undefined, ms: number) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(Error("Remote observation timed out")), ms)
  const abort = () => controller.abort(parent?.reason)
  if (parent?.aborted) abort()
  else parent?.addEventListener("abort", abort, { once: true })
  return {
    signal: controller.signal,
    close: () => {
      clearTimeout(timer)
      parent?.removeEventListener("abort", abort)
    },
  }
}

async function resolve(client: ReadOnlyClient, binding: RemoteBinding, grant: RemoteGrant, signal: AbortSignal) {
  if (originOf(binding.service.origin) !== client.origin) return
  if (!SESSION.test(binding.session.source) || binding.session.source !== grant.source ||
      !integer(binding.session.created) || binding.session.created <= 0 ||
      !binding.session.projectID || !binding.session.directory.startsWith("/")) return
  // Stock /api/info has no stable server certificate or instance ID. Pin the
  // owner-approved process identity; a restart/remap holds until re-approved.
  const server = parseInfo(await client.info(signal))
  if (!server || server.hostname !== binding.service.hostname || server.pid !== binding.service.pid ||
      server.version !== binding.service.version) return
  const data = parseSession(await client.session(grant.source, signal))
  if (!data || data.id !== grant.source || data.created !== binding.session.created ||
      data.projectID !== binding.session.projectID || data.directory !== binding.session.directory) return
  const identity = JSON.stringify([
    "remote", client.origin, server.hostname, server.pid, server.version,
    data.id, data.created, data.projectID, data.directory,
  ])
  if (identity.length > MAX_IDENTITY || (grant.identity && grant.identity !== identity)) return
  return { identity }
}

async function collect(client: ReadOnlyClient, source: string, since: number, signal: AbortSignal) {
  const queued = parseInbox(await client.inbox(source, signal))
  let next: string | undefined
  let latest = ""
  let cancel = ""
  // The grant uses the caller's clock while message times use the service clock.
  const remoteSince = since + client.serverOffset()
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = parseMessagePage(await client.messages(source,
      next ? { limit: PAGE_LIMIT, type: "user", cursor: next } : { limit: PAGE_LIMIT, type: "user", order: "desc" }, signal), true)
    for (const message of result.data) {
      const prompt = message.created >= remoteSince
      const stop = message.text?.trim().toLowerCase() === "broski: cancel" && message.created >= remoteSince
      if (!prompt && !stop) continue
      if (prompt) latest ||= message.id
      if (stop) {
        cancel ||= message.id
        latest ||= message.id
      }
    }
    next = result.cursor
    if (!next || cancel || result.data.some(message => message.created < remoteSince)) break
    if (page === MAX_PAGES - 1) return
  }
  const pending = parseInbox(await client.inbox(source, signal))
  // Running or unconsumed background jobs are outstanding work even while the agent is idle.
  const jobs = parseJobs(await client.jobs(source, signal), source)
  if (!cancel && (queued.length || pending.length || jobs.length)) return { coverage: "pending" as const, latest: "", cancel: "" }
  return { coverage: "current" as const, latest, cancel }
}

async function evidence(client: ReadOnlyClient, grant: RemoteGrant, source: string, signal: AbortSignal) {
  const queue = parseInbox(await client.inbox(source, signal))
  const { data } = parseMessagePage(await client.messages(source,
    { limit: PAGE_LIMIT, order: "desc" }, signal), false)
  const remoteSince = grant.since + client.serverOffset()
  const index = data.findIndex(message => message.type === "assistant" && message.created >= remoteSince &&
    message.content?.some(part => part.type === "tool" && part.name !== "broski_report" && part.state?.status === "completed"))
  const action = index >= 0 ? data[index]!.id : ""
  const deliveries: RemoteObservation["deliveries"] = []
  for (const receipt of grant.receipts ?? []) {
    if (receipt.kind !== "handoff" || !MESSAGE.test(receipt.id)) continue
    const at = data.findIndex(message => message.id === receipt.id && message.type === "synthetic")
    if (at >= 0) {
      deliveries.push({ id: receipt.id, state: "observed", ...(action && index >= 0 && index < at ? { action } : {}) })
    } else if (queue.some(item => item.id === receipt.id && item.sessionID === source && item.type === "synthetic")) {
      deliveries.push({ id: receipt.id, state: "queued" })
    } else if (receipt.observed !== null && index >= 0 && data[index]!.created > receipt.observed) {
      deliveries.push({ id: receipt.id, state: "observed", ...(action ? { action } : {}) })
    }
  }
  return { action, deliveries }
}

function unavailable(grant: RemoteGrant): RemoteObservation {
  return {
    source: grant.source, revision: grant.revision, generation: grant.generation,
    coverage: "unavailable", latest: "", cancel: "", identity: "", execution: "unknown", action: "", deliveries: [],
  }
}

// One bounded reconciliation: fixed reads only, no event payload as evidence,
// no retry or polling timer. Any failed, unauthorized or changed source fails closed.
export async function observeRemote(input: {
  binding: RemoteBinding
  grant: RemoteGrant
  client: ReadOnlyClient
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<RemoteObservation> {
  try {
    validateGrant(input.grant)
    if (input.binding.session.source !== input.grant.source) return unavailable(input.grant)
    const clock = timeout(input.signal, input.timeoutMs ?? 2000)
    try {
      const before = await resolve(input.client, input.binding, input.grant, clock.signal)
      if (!before) return unavailable(input.grant)
      const collected = await collect(input.client, input.grant.source, input.grant.since, clock.signal)
      if (!collected) return unavailable(input.grant)
      const active = parseActive(await input.client.active(clock.signal))
      const execution = Object.hasOwn(active, input.grant.source) ? "running" as const : "idle" as const
      const observed = await evidence(input.client, input.grant, input.grant.source, clock.signal)
      const after = await resolve(input.client, input.binding, input.grant, clock.signal)
      if (!after || after.identity !== before.identity) return unavailable(input.grant)
      return {
        source: input.grant.source,
        revision: input.grant.revision,
        generation: input.grant.generation,
        ...collected,
        identity: before.identity,
        execution,
        action: observed.action,
        deliveries: observed.deliveries,
      }
    } finally {
      clock.close()
    }
  } catch {
    return unavailable(input.grant)
  }
}

// Reduce a native event to the only fields this module uses. Event payloads are
// volatile hints and never become observation evidence.
export function remoteSignal(event: unknown): RemoteSignal | undefined {
  if (!record(event) || typeof event.type !== "string" || !allowedTypes.has(event.type)) return
  if (!record(event.data)) return
  const info = record(event.data.info) ? event.data.info : undefined
  const shell = record(event.data.shell) ? event.data.shell : undefined
  const metadata = shell && record(shell.metadata) ? shell.metadata : undefined
  const sessionID = typeof event.data.sessionID === "string" ? event.data.sessionID :
    typeof info?.sessionID === "string" ? info.sessionID :
      typeof metadata?.sessionID === "string" ? metadata.sessionID : undefined
  if (!sessionID || !SESSION.test(sessionID)) return
  const id = typeof event.id === "string" && event.id && event.id.length <= 256 ? event.id : undefined
  return { ...(id ? { id } : {}), type: event.type, sessionID }
}

export function subscribeRemoteEvents(client: ReadOnlyClient, signal?: AbortSignal): AsyncIterable<RemoteSignal> {
  return {
    async* [Symbol.asyncIterator]() {
      for await (const event of client.events(signal)) {
        const parsed = remoteSignal(event)
        if (parsed) yield parsed
      }
    },
  }
}

// Coalesce event hints into single-flight reconciliations. A disconnected
// stream calls reconnect(), which always reconciles because events in the gap
// are not replayed. Duplicate IDs are ignored within a small bounded cache.
export class RemoteReconciler {
  #running: Promise<void> | undefined
  #pending = false
  #closed = false
  readonly #seen = new Set<string>()
  readonly #sessions: ReadonlySet<string>

  constructor(
    private readonly reconcile: () => Promise<void>,
    sessions: readonly string[],
    private readonly maxSeen = 64,
  ) {
    this.#sessions = new Set(sessions)
  }

  #kick(): Promise<void> {
    if (this.#closed) return Promise.resolve()
    if (this.#running) {
      this.#pending = true
      return this.#running
    }
    const run = (async () => {
      try {
        do {
          this.#pending = false
          await this.reconcile()
        } while (this.#pending && !this.#closed)
      } finally {
        this.#running = undefined
      }
    })()
    this.#running = run
    return run
  }

  signal(event: RemoteSignal): Promise<void> {
    if (this.#closed || !this.#sessions.has(event.sessionID)) return Promise.resolve()
    if (event.id) {
      if (this.#seen.has(event.id)) return Promise.resolve()
      this.#seen.add(event.id)
      while (this.#seen.size > this.maxSeen) this.#seen.delete(this.#seen.values().next().value!)
    }
    return this.#kick()
  }

  reconnect(): Promise<void> {
    if (this.#closed) return Promise.resolve()
    this.#seen.clear()
    return this.#kick()
  }

  close() {
    this.#closed = true
  }
}
