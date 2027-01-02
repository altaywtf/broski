// What a check and a handoff both need: a tracked conversation's owner, its
// history since it was tracked, its handoff and why a request was refused.

import { Service, type Endpoint } from "@opencode/client/service"
import { Effect, Schema } from "effect"
import {
  CliFailure, independent, info, messageID, ownerSpec, profileName, projectDirectory, read, ReadFailure, registered,
  RemoteReadError, remoteOrigin, run, session, sessionID, sessionRoot, source, type ReadTrace,
  type StoreProblem, type Target,
} from "./access"
import { ServiceClock, settled } from "./service"
import { capTitle, parseIdentity } from "./links"

const route = Schema.fromJsonString(Schema.NullOr(Schema.Struct({
  ...source.fields, home: sessionID, handoff: Schema.NullOr(Schema.String), receipt: Schema.optional(Schema.NullOr(messageID)),
})))

const inbox = Schema.Struct({ data: Schema.Array(Schema.Unknown) })
const jobs = Schema.Struct({ data: Schema.Array(Schema.Struct({ sessionID: Schema.String })) })

export const handoffID = (message: string, revision: number) => `${message}_handoff_${revision}`
export const localHandoff = {
  description: "Broski · handoff",
  text: "Automated Broski handoff. Consult the current project guidance. This grants no permissions.",
}
export const handoffText = (task: string) => `${localHandoff.text} Task data: ${JSON.stringify(task)}`

const page = Schema.Struct({
  data: Schema.Array(Schema.Struct({
    type: Schema.Literal("user"), id: Schema.String, text: Schema.String,
    time: Schema.Struct({ created: Schema.Int }),
  })),
  cursor: Schema.Struct({ next: Schema.optional(Schema.NullOr(Schema.String)) }),
})

const transcript = Schema.Struct({
  data: Schema.Array(Schema.Struct({
    type: Schema.String, finish: Schema.optional(Schema.String), error: Schema.optional(Schema.Unknown),
    time: Schema.optional(Schema.Struct({ completed: Schema.optional(Schema.Number) })),
    content: Schema.optional(Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }))),
  })),
  cursor: Schema.Struct({ next: Schema.optional(Schema.NullOr(Schema.String)) }),
})
// The lead has answered once a turn after the newest user message ended with something to read.
// What later turns do doesn't change that.
// History order decides this, so a remote clock doesn't matter.
const answered = Effect.fnUntraced(function*(endpoint: Target, source: string, trace?: ReadTrace) {
  let next: string | undefined
  for (let i = 0; i < 20; i++) {
    const query: string = next ? `cursor=${encodeURIComponent(next)}` : "order=desc"
    const result = yield* Schema.decodeUnknownEffect(transcript)(
      yield* read(endpoint, `session/${source}/message?limit=50&${query}`, trace),
    )
    for (const m of result.data) {
      if (m.type === "user") return false
      if (m.type === "assistant" && m.finish === "stop" && m.error === undefined && m.time?.completed !== undefined &&
          m.content?.some(part => part.type === "text" && part.text?.trim())) return true
    }
    next = result.cursor.next ?? undefined
    if (!next) return false
  }
  return false
})

export const storeProblemText: Record<StoreProblem, string> = {
  busy: "Another Broski process is using the store. Try again.",
  "project-list-changed": "The list of tracked conversations changed during the check. Try again.",
  "project-changed": "A tracked conversation changed during the check. Try again.",
  "store-unreadable": "The private Broski store cannot be opened or read. Run broski setup.",
  "invalid-data": "The request or private Broski store contains invalid data.",
}
export const notAdopted = "Conversation status is only available in the adopted assistant conversation."
export const genericStoreProblem = "Broski could not complete the private store request."

export type RefusalReason =
  | "inbox" | "background" | "pending" | "review" | "cancelled" | "completed"
  | "archived" | "moved" | "changed" | "untracked" | "retracked"
  | "paused" | "already-reserved" | "already-admitted" | "reservation-unknown"
  | "service-unavailable" | "history-unreadable" | "history-incomplete" | "clock"
  | "store-busy" | "store-unreadable" | "invalid-data" | "store-changed" | "store-generic"
  | "assistant-unavailable" | "stale-step" | "remote-target" | "remote-registration"
  | "remote-same-service" | "remote-unverified" | "remote-changed" | "timeout" | "aborted"

const refusalText: Record<RefusalReason, (name: string) => string> = {
  inbox: name => `Broski: ${name} has a message waiting in its inbox. Resolve it there; no handoff was sent. Do not dispatch a worker.`,
  background: name => `Broski: a background job is running in ${name}. Wait for it to finish; no handoff was sent. Do not dispatch a worker.`,
  pending: name => `Broski: ${name} has pending inbox input or background work. Resolve it there; no handoff was sent. Do not dispatch a worker.`,
  review: name => `Broski: ${name} has a message from the user that it hasn't answered yet. The hold ends by itself once it has; no handoff was sent. Do not dispatch a worker.`,
  cancelled: name => `Broski: the assignment for ${name} was cancelled. Leave it stopped; no handoff was sent. Do not dispatch a worker.`,
  completed: name => `Broski: the assignment for ${name} already has a verified outcome. Track a new task for more work; no handoff was sent. Do not dispatch a worker.`,
  archived: name => `Broski: ${name} is archived. Leave it stopped; no handoff was sent. Do not dispatch a worker.`,
  moved: name => `Broski: ${name} moved to another directory or project. Re-track it after confirming the new location; no handoff was sent. Do not dispatch a worker.`,
  changed: name => `Broski: ${name} changed or was replaced since it was tracked. Refresh the adopted conversation or re-track it; no handoff was sent. Do not dispatch a worker.`,
  untracked: name => `Broski: ${name} is no longer an active tracked conversation for this session. Refresh the adopted conversation or re-track it; no handoff was sent. Do not dispatch a worker.`,
  retracked: name => `Broski: ${name} was re-tracked since you chose it. Refresh the adopted conversation and copy its current link; no handoff was sent. Do not dispatch a worker.`,
  paused: name => `Broski: handoffs are paused for ${name}. Resume them when ready; no handoff was sent. Do not dispatch a worker.`,
  "already-reserved": name => `Broski: a duplicate handoff for ${name} was not sent; the original was already reserved and delivery is unconfirmed. Check broski brief; do not retry. Do not dispatch a worker.`,
  "already-admitted": name => `Broski: a duplicate handoff for ${name} was not sent; the original was already admitted. Check broski brief and the conversation; do not retry. Do not dispatch a worker.`,
  "reservation-unknown": name => `Broski: handoff for ${name} was not sent, but it may already be reserved. Check broski brief; do not send it again. Do not dispatch a worker.`,
  "service-unavailable": name => `Broski: the OpenCode service for ${name} is unavailable. Check that the service is running; no handoff was sent. Do not dispatch a worker.`,
  "history-unreadable": name => `Broski: the history for ${name} could not be read. Check conversation status and refresh the adopted conversation; no handoff was sent. Do not dispatch a worker.`,
  "history-incomplete": name => `Broski: the history for ${name} is incomplete. Check the original conversation; no handoff was sent. Do not dispatch a worker.`,
  clock: name => `Broski: the history timing for ${name} could not be verified. Check the service clocks and refresh the adopted conversation; no handoff was sent. Do not dispatch a worker.`,
  "store-busy": () => "Broski: handoff was not sent because another Broski process is using the store. The owner can ask again later; do not retry. Do not dispatch a worker.",
  "store-unreadable": () => "Broski: handoff was not sent because the private Broski store cannot be opened or read. Run broski setup; do not retry. Do not dispatch a worker.",
  "invalid-data": () => "Broski: handoff was not sent because the request or private Broski store contains invalid data. Check broski brief; do not retry. Do not dispatch a worker.",
  "store-changed": () => "Broski: handoff was not sent because the tracked conversations changed during the check. Refresh the adopted conversation; do not retry. Do not dispatch a worker.",
  "store-generic": () => "Broski: handoff was not sent because the private Broski store request failed. Check broski brief; do not retry. Do not dispatch a worker.",
  "assistant-unavailable": name => `Broski: the adopted assistant session is unavailable on the local service. Check that it is open and independent; no handoff was sent for ${name}. Do not dispatch a worker.`,
  "stale-step": name => `Broski: handoff needs the current assistant step for ${name}. Continue in the current turn; no handoff was sent. Do not dispatch a worker.`,
  "remote-target": name => `Broski: ${name} has no verified external target. Re-track it after confirming the service and root; no handoff was sent. Do not dispatch a worker.`,
  "remote-registration": name => `Broski: the service registration for ${name} is missing, unsafe or does not match the running service. Check the service registration or re-track it; no handoff was sent. Do not dispatch a worker.`,
  "remote-same-service": name => `Broski: the target for ${name} points to the same service, not an independent service. Re-track it on the external service; no handoff was sent. Do not dispatch a worker.`,
  "remote-unverified": name => `Broski: the external service and conversation for ${name} are not verified yet. Refresh the adopted conversation; no handoff was sent. Do not dispatch a worker.`,
  "remote-changed": name => `Broski: ${name} changed while checking the target. Refresh the adopted conversation and check broski brief; no handoff was sent. Do not dispatch a worker.`,
  timeout: name => `Broski: the check for ${name} timed out. Check conversation status; no handoff was sent. Do not dispatch a worker.`,
  aborted: name => `Broski: the handoff for ${name} was cancelled before sending. No handoff was sent. Do not dispatch a worker.`,
}
export const refusalMessage = (reason: RefusalReason, name = "the conversation") => refusalText[reason](name)

export const cliProblem = (error: unknown) => error instanceof CliFailure ? error.problem : undefined
const cliRefusal = (error: unknown): RefusalReason | undefined => {
  if (!(error instanceof CliFailure)) return
  switch (error.reason) {
    case "busy": return "store-busy"
    case "store-unreadable": return "store-unreadable"
    case "invalid-data": return "invalid-data"
    case "project-list-changed":
    case "project-changed": return "store-changed"
    case "reserved": return "already-reserved"
    case "admitted": return "already-admitted"
    case "paused": return "paused"
    case "cancelled": return "cancelled"
    case "review": return "review"
    case "completed": return "completed"
    case "reservation-unknown": return "reservation-unknown"
    case "changed": return "changed"
    default: return
  }
}
export const storeFailureMessage = (error: unknown) => {
  const problem = cliProblem(error)
  if (problem) return storeProblemText[problem]
  if (error instanceof CliFailure) return genericStoreProblem
  if (timedOut(error)) return "The private Broski store did not answer in time."
  if (error instanceof Error) return storeProblemText["invalid-data"]
  return genericStoreProblem
}

const timedOut = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error && error._tag === "TimeoutError"
const preconditionChanged = (error: unknown) => error instanceof Error && error.message === "Reservation precondition changed"
export const errorReason = (error: unknown, aborted = false): RefusalReason => {
  if (preconditionChanged(error)) return aborted ? "aborted" : "remote-changed"
  const cli = cliRefusal(error)
  if (cli) return cli
  if (error instanceof CliFailure) return "store-generic"
  if (timedOut(error)) return "timeout"
  if (error instanceof RemoteReadError) return "service-unavailable"
  if (error instanceof ReadFailure) return error.status === 404 ? "changed" : "service-unavailable"
  return "history-unreadable"
}
export const reservationFailureReason = (error: unknown, aborted = false): RefusalReason => {
  if (preconditionChanged(error)) return errorReason(error, aborted)
  if (error instanceof CliFailure) return cliRefusal(error) ?? "reservation-unknown"
  return "reservation-unknown"
}
export const storeErrorReason = (error: unknown): RefusalReason =>
  cliRefusal(error) ?? (error instanceof CliFailure ? "store-generic" : "invalid-data")
export const root = Effect.fnUntraced(function*(endpoint: Target, id: string, trace?: ReadTrace) {
  return !!(yield* independent(endpoint, id, trace))
})

const locationInfo = Schema.Struct({
  directory: Schema.String,
  project: Schema.Struct({ id: Schema.String, directory: Schema.String, canonical: Schema.String }),
})
const worktreeInventory = Schema.Array(Schema.Struct({
  directory: Schema.String, strategy: Schema.optional(Schema.String),
}))
// Keep the original pin. Prove the live worktree against it on every use.
const worktreeMoved = Effect.fnUntraced(function*(endpoint: Target, old: string, data: typeof session.Type["data"], trace?: ReadTrace) {
  if (!projectDirectory(old, endpoint.remote?.origin) || old === data.location.directory) return false
  const directory = data.location.directory
  const at = (path: string) => read(endpoint, `location?location[directory]=${encodeURIComponent(path)}`, trace).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(locationInfo)),
  )
  const current = yield* at(directory)
  if (current.directory !== directory || current.project.id !== data.projectID || current.project.directory !== directory) return false
  const original = yield* at(old)
  if (original.directory !== old || original.project.id !== data.projectID ||
      original.project.canonical !== current.project.canonical) return false
  const inventory = yield* Schema.decodeUnknownEffect(worktreeInventory)(
    yield* read(endpoint, `worktree?projectID=${encodeURIComponent(data.projectID)}`, trace),
  )
  return inventory.some(item => item.directory === directory && typeof item.strategy === "string" && item.strategy.length > 0)
})
// Only explicit handoffs and status checks wait. The monitor opens these
// connections, so waiting there would block the reconnection itself.
export const settleOwner = Effect.fnUntraced(function*(grant: Pick<typeof source.Type, "owner">) {
  if (!grant.owner) return
  const spec = yield* Schema.decodeUnknownEffect(ownerSpec)(grant.owner)
  const record = spec.file ? yield* registered(spec.file) : undefined
  // Any response means the local service is running, even if it isn't ready.
  // Nothing opens a connection to a stopped one, so don't wait for it.
  if (record) yield* Effect.tryPromise(signal => fetch(new URL("/api/info", record.url), {
    redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
  }).then(response => response.body?.cancel()))
  const origin = spec.file ? record?.url : spec.endpoint && remoteOrigin(spec.endpoint)
  if (origin) yield* Effect.tryPromise(signal => settled({ origin, profile: spec.file ? "" : spec.profile ?? "" }, signal))
}, Effect.catch(() => Effect.void))
export const ownerFailure = (refusal: RefusalReason, reason = "") => ({ reason, refusal })
export const inspectOwner = Effect.fnUntraced(function*(here: Endpoint, grant: Pick<typeof source.Type,"source"|"identity"|"owner">,
  trace?: ReadTrace, clock?: ServiceClock) {
  const spec = grant.owner ? yield* Schema.decodeUnknownEffect(ownerSpec)(grant.owner) : undefined
  const remote = spec?.endpoint && spec.profile && !spec.file ? remoteOrigin(spec.endpoint) : undefined
  let endpoint: Target
  let record: { id: string; pid: number; url: string; version: string; directory: string } | undefined
  let service: string
  if (spec && remote) {
    if (!profileName.test(spec.profile ?? "") || !spec.host ||
        !projectDirectory(spec.directory, remote) || spec.directory.length > 1024) return ownerFailure("remote-registration")
    endpoint = { url: remote, remote: { origin: remote, profile: spec.profile!, clock: clock ?? new ServiceClock() } }
    service = remote
  } else if (spec) {
    if (!spec.file) return ownerFailure("remote-registration")
    record = yield* registered(spec.file)
    if (!record) return ownerFailure("remote-registration")
    if (record.url === here.url || record.pid === process.pid) return ownerFailure("remote-same-service")
    const discovered = yield* Effect.tryPromise(() => Service.discover({ file: spec.file }))
    if (!discovered) return { reason: "OpenCode service unavailable or timed out.", refusal: "service-unavailable" as const }
    if (discovered.url !== record.url || !discovered.auth) return ownerFailure("remote-registration")
    endpoint = { ...discovered, remote: { origin: discovered.url, profile: "" } }
    service = record.directory
  } else {
    endpoint = here
    service = "local"
  }
  const server = yield* Schema.decodeUnknownEffect(info)(yield* read(endpoint, "info", trace))
  if (!server.hostname ||
      (record ? server.pid !== record.pid : !spec ? server.pid !== process.pid : false) ||
      (spec && (server.hostname !== spec.host || (record ? server.version !== record.version : false))))
    return ownerFailure(spec ? "remote-registration" : "changed")
  const data = yield* sessionRoot(endpoint, grant.source, trace)
  if (!data) return ownerFailure("changed")
  if (spec && spec.created !== String(data.time.created)) return ownerFailure("changed")
  const pins = grant.identity ? parseIdentity(grant.identity) : undefined
  if (grant.identity && (!pins || pins[0] !== service || pins[1] !== server.hostname ||
      pins[2] !== data.time.created)) return ownerFailure("changed")
  if (pins && spec && spec.directory !== pins[4]) return ownerFailure("changed")
  if (pins && pins[3] !== data.projectID)
    return ownerFailure(pins[4] === data.location.directory ? "changed" : "moved")
  const pinnedDirectory = pins?.[4] ?? spec?.directory ?? data.location.directory
  // Enrollment already records the external root, even before the first refresh.
  const identity = JSON.stringify([service, server.hostname, data.time.created, data.projectID, pinnedDirectory])
  if (identity.length > 2048 || (grant.identity && grant.identity !== identity)) return ownerFailure("changed")
  const directory = data.location.directory
  if (pinnedDirectory !== directory) {
    const verified = yield* worktreeMoved(endpoint, pinnedDirectory, data, trace).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    )
    if (verified === undefined) return ownerFailure("service-unavailable", "OpenCode service unavailable or timed out.")
    // A mismatched enrollment directory alone doesn't establish a move.
    if (!verified) return ownerFailure(pins ? "moved" : "changed")
  }
  return { endpoint, identity, directory, instance: record?.id, title: capTitle(data.title ?? ""),
    created: data.time.created, archived: data.time.archived }
})

// Only reconciliation may use an archived root. All handoff checks still refuse it.
export const resolveOwnerState = Effect.fnUntraced(function*(...args: Parameters<typeof inspectOwner>) {
  const owner = yield* inspectOwner(...args)
  return "archived" in owner && owner.archived !== undefined ? ownerFailure("archived") : owner
})

// The plugin's session.context stops at compaction. Only the history API can
// recover a missed input on the far side of that boundary.
export const collect = Effect.fnUntraced(function*(endpoint: Target, project: typeof source.Type, trace?: ReadTrace) {
  const { since, revision, generation } = project
  const grant = { source: project.source, revision, generation }
  const { source } = grant
  const queued = yield* Schema.decodeUnknownEffect(inbox)(yield* read(endpoint, `session/${source}/inbox`, trace))
  let next: string | undefined
  let latest = ""
  let cancel = ""
  const clock = endpoint.remote?.clock
  let ambiguous = false
  for (let i = 0; i < 20; i++) {
    const query: string = next ? `cursor=${encodeURIComponent(next)}` : "order=desc"
    const result = yield* Schema.decodeUnknownEffect(page)(
      yield* read(endpoint, `session/${source}/message?type=user&limit=50&${query}`, trace),
    )
    if (clock?.reason) return { ...grant, coverage: "unavailable", reason: clock.reason }
    let before = false
    for (const m of result.data) {
      const order = clock ? clock.compare(m.time.created, since) : m.time.created < since ? "before" : "after"
      if (order === "before") { before = true; continue }
      if (order === "unknown") { ambiguous = true; continue }
      latest ||= m.id
      if (m.text.trim().toLowerCase() === "broski: cancel") cancel ||= m.id
    }
    next = result.cursor.next ?? undefined
    if (!next || cancel || before) break
    if (i === 19) return { ...grant, coverage: "unavailable" }
  }
  if (ambiguous && !cancel) return { ...grant, coverage: "unavailable",
    reason: "Remote input is too close to enrollment to determine its order. Check the original conversation." }
  if (latest && !cancel && (yield* answered(endpoint, source, trace))) latest = ""
  const pending = yield* Schema.decodeUnknownEffect(inbox)(yield* read(endpoint, `session/${source}/inbox`, trace))
  const active = yield* Schema.decodeUnknownEffect(jobs)(
    yield* read(endpoint, `experimental/job?sessionID=${encodeURIComponent(source)}`, trace),
  )
  // Running or unconsumed background jobs are outstanding work even while idle.
  const background = active.data.some(job => job.sessionID === source)
  const hasInbox = queued.data.length + pending.data.length > 0
  if (!cancel && (hasInbox || background)) {
    return { ...grant, coverage: "pending", background, inbox: hasInbox }
  }
  return { ...grant, coverage: "current", latest, cancel }
})

export const syntheticMessage = Schema.Struct({ data: Schema.Struct({
  id: messageID, sessionID: Schema.optional(sessionID), type: Schema.Literal("synthetic"), time: Schema.Struct({ created: Schema.Int }),
  text: Schema.String, description: Schema.optional(Schema.String),
}) })
export const localDelivery = Effect.fnUntraced(function*(endpoint: Endpoint, grant: typeof source.Type, accepted?: string | null) {
  const expected = grant.attempt && handoffID(grant.attempt, grant.revision)
  const id = accepted ?? expected
  if (!id || grant.owner) return
  const message = yield* read(endpoint, `session/${grant.source}/message/${id}`).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(syntheticMessage)),
    Effect.map(({ data }) => data), Effect.catch(() => Effect.succeed(undefined)),
  )
  if (message?.id !== id || (message.sessionID && message.sessionID !== grant.source) || message.time.created < grant.since) return
  // Older admitted handoffs used service-generated IDs. Only a deterministic
  // ID and the original envelope can establish delivery without admission.
  if (id === expected && (message.text !== localHandoff.text || message.description !== localHandoff.description)) return
  return message
})
export const admit = (exe: string, source: string, revision: number, message: string, receipt: string) =>
  run(exe, "--admitted", source, JSON.stringify({ revision, message, kind: "handoff", topic: "general", receipt }))
export const admitLocal = Effect.fnUntraced(function*(exe: string, grant: typeof source.Type, message: string, id: string) {
  yield* admit(exe, grant.source, grant.revision, message, id).pipe(Effect.catch(error => Effect.gen(function*() {
    // Inspection and the sender can race to record the same admission.
    const current = yield* lookup(exe, grant.source)
    if (current?.revision !== grant.revision || current.attempt !== message || current.receipt !== id)
      return yield* Effect.fail(error)
  })))
})

export const lookup = Effect.fnUntraced(function*(exe: string, id: string) {
  return yield* Schema.decodeUnknownEffect(route)(yield* run(exe, "--route", id))
})

export type Grant = NonNullable<typeof route.Type>
