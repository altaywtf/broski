// Hands a tracked task to its conversation once, and tells that conversation.

import { Service, type Endpoint } from "@opencode/client/service"
import type { Plugin } from "@opencode/plugin"
import { Effect, Schema } from "effect"
import {
  info, local, ownerSpec, read, registered, run, session, sessionID, sessionProblem, source, sources,
  type Call, type Target,
} from "./access"
import { clientFor } from "./service"
import { conversationMarkdown, matchConversation } from "./links"
import {
  admitLocal, collect, errorReason, handoffID, handoffText, localDelivery, localHandoff, lookup, ownerFailure,
  refusalMessage, reservationFailureReason, resolveOwnerState, root, settleOwner, storeErrorReason,
  type Grant, type RefusalReason,
} from "./tracked"

const assistants = Schema.Struct({ data: Schema.Array(Schema.Struct({
  id: Schema.String, type: Schema.Literal("assistant"), time: Schema.Struct({ created: Schema.Int }),
})) })
const historyMessage = Schema.Struct({
  id: Schema.String, type: Schema.String, time: Schema.Struct({ created: Schema.Int }),
  text: Schema.optional(Schema.String),
  metadata: Schema.optional(Schema.Unknown), content: Schema.optional(Schema.Array(Schema.Unknown)),
})
const history = Schema.Struct({
  data: Schema.Array(historyMessage),
  cursor: Schema.optional(Schema.Struct({ next: Schema.optional(Schema.NullOr(Schema.String)) })),
})

const callback = Schema.Struct({ source: Schema.Literal("subagent"), childID: sessionID, state: Schema.Literal("completed") })
const childResult = Schema.Struct({ data: Schema.Tuple([Schema.Struct({
  type: Schema.Literal("assistant"), time: Schema.Struct({ created: Schema.Int, completed: Schema.Int }),
  content: Schema.Array(Schema.Unknown),
})]) })
const textPart = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })
const subagent = Schema.Struct({ type: Schema.Literal("tool"), name: Schema.Literal("subagent") })
const childReference = Schema.Struct({ sessionID: Schema.optional(sessionID) })
const delegation = Schema.Struct({ ...subagent.fields,
  state: Schema.Struct({
    status: Schema.String, metadata: Schema.optional(childReference), input: Schema.optional(childReference),
  }),
  time: Schema.optional(Schema.Unknown),
})
const delegationTime = Schema.Struct({ created: Schema.Int, ran: Schema.Int, completed: Schema.Int })

const remoteAssignment = Schema.fromJsonString(Schema.Struct({ revision: Schema.Int, assignment: Schema.String }))

const remoteProblem = Effect.fnUntraced(function*(here: Endpoint, grant: Pick<typeof source.Type,"source"|"identity"|"owner">): Effect.fn.Return<RefusalReason> {
  const spec = grant.owner
    ? yield* Schema.decodeUnknownEffect(ownerSpec)(grant.owner).pipe(Effect.catch(() => Effect.succeed(undefined)))
    : undefined
  if (!spec) return "remote-registration"
  const file = spec.file
  if (!file) return "remote-registration"
  const record = yield* registered(file).pipe(Effect.catch(() => Effect.succeed(undefined)))
  if (!record) return "remote-registration"
  if (record.url === here.url || record.pid === process.pid) return "remote-same-service"
  const endpoint = yield* Effect.tryPromise(() => Service.discover({ file })).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  )
  if (!endpoint) return "service-unavailable"
  if (endpoint.url !== record.url || !endpoint.auth) return "remote-registration"
  const server = yield* read(endpoint, "info").pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(info)), Effect.catch(() => Effect.succeed(undefined)),
  )
  if (!server) return "service-unavailable"
  if (!server.hostname || server.pid !== record.pid || server.hostname !== spec.host || server.version !== record.version)
    return "remote-registration"
  const checked = yield* sessionProblem(endpoint, grant.source).pipe(Effect.catch(() => Effect.succeed(undefined)))
  if (!checked) return "service-unavailable"
  if (!("data" in checked)) return checked.reason
  const data = checked.data
  if (spec.created !== String(data.time.created)) return "changed"
  if (spec.directory !== data.location.directory) return "moved"
  return "changed"
})

type Collected = Effect.Success<ReturnType<typeof collect>>
const collectRefusal = (result: Collected, grant: Pick<typeof source.Type, "acknowledged">, endpoint: Target): RefusalReason | undefined => {
  if ("latest" in result) {
    if (result.cancel) return "cancelled"
    if (result.latest !== (grant.acknowledged ?? "")) return "review"
    return
  }
  if ("background" in result) {
    if (result.background && result.inbox) return "pending"
    if (result.background) return "background"
    if (result.inbox) return "inbox"
    return "pending"
  }
  if (endpoint.remote?.clock?.reason) return "clock"
  const reason = "reason" in result ? result.reason ?? "" : ""
  if (reason.includes("acknowledged message") || reason.includes("too close to enrollment")) return "history-incomplete"
  return "history-unreadable"
}

type ActiveOutcome = { endpoint: Endpoint } | { reason: RefusalReason }
const active = Effect.fnUntraced(function*(grant: Grant): Effect.fn.Return<ActiveOutcome> {
  const endpoint = yield* local().pipe(Effect.catch(() => Effect.succeed(undefined)))
  if (!endpoint) return { reason: "service-unavailable" }
  const home = yield* sessionProblem(endpoint, grant.home).pipe(
    Effect.map(result => ({ result })),
    Effect.catch(error => Effect.succeed({ reason: errorReason(error) })),
  )
  if ("reason" in home) return { reason: home.reason }
  if (!("data" in home.result)) return { reason: "assistant-unavailable" }
  const before = yield* resolveOwnerState(endpoint, grant).pipe(
    Effect.catch(error => Effect.succeed(ownerFailure(errorReason(error)))),
  )
  if (!("endpoint" in before)) return { reason: before.refusal }
  const check = yield* collect(endpoint, grant).pipe(
    Effect.map(result => ({ result })),
    Effect.catch(error => Effect.succeed({ reason: errorReason(error) })),
  )
  if ("reason" in check) return { reason: check.reason }
  const refusal = collectRefusal(check.result, grant, endpoint)
  if (refusal) return { reason: refusal }
  const after = yield* resolveOwnerState(endpoint, grant).pipe(
    Effect.catch(error => Effect.succeed(ownerFailure(errorReason(error)))),
  )
  if (!("endpoint" in after)) return { reason: after.refusal }
  if (after.identity !== before.identity || after.directory !== before.directory) return { reason: "changed" }
  return { endpoint }
})

// A callback can continue an existing brief. Synthetic text and metadata alone
// cannot establish either an owner instruction or a native child relationship.
export const currentBrief = Effect.fnUntraced(function*(endpoint: Endpoint, sender: string, message: string) {
  let next: string | undefined
  let continuation: { childID: string, text: string, created: number } | undefined
  let delegatedAt: number | undefined
  let assistantAt: number | undefined
  for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
    const query = next ? `cursor=${encodeURIComponent(next)}` : "order=desc"
    const page = yield* Schema.decodeUnknownEffect(history)(
      yield* read(endpoint, `session/${sender}/message?limit=50&${query}`),
    )
    if (!next && (page.data[0]?.id !== message || page.data[0].type !== "assistant")) return false
    for (const item of page.data) {
      if (item.id === message) {
        if (assistantAt !== undefined) return false
        assistantAt = item.time.created
        continue
      }
      if (!continuation) {
        if (item.type === "user") return true
        if (item.type === "synthetic") {
          const metadata = item.metadata
          if (!Schema.is(callback)(metadata) || !item.text || assistantAt === undefined || item.time.created > assistantAt) return false
          continuation = { childID: metadata.childID, text: item.text, created: item.time.created }
        } else if (item.type === "idle") {
          return false
        }
        continue
      }
      const { childID, text, created } = continuation
      // A copied callback cannot reuse a delegation, even for a new assignment.
      if (delegatedAt === undefined && item.type === "synthetic" &&
          (!Schema.is(callback)(item.metadata) || item.metadata.childID === childID)) return false
      if (item.type === "user") {
        if (delegatedAt === undefined || item.time.created > delegatedAt) return false
        const child = (yield* Schema.decodeUnknownEffect(session)(yield* read(endpoint, `session/${childID}`))).data
        if (child.id !== childID || child.parentID !== sender || child.fork || child.time.archived || child.revert) return false
        const latest = yield* read(endpoint, `session/${childID}/message?type=assistant&limit=1&order=desc`)
        if (!Schema.is(childResult)(latest)) return false
        const [result] = latest.data
        // A fast child can finish before the tool returns. Its reply must
        // still have started after this invocation, even on a reused session.
        if (result.time.created <= delegatedAt ||
            result.time.created < child.time.created || result.time.completed < result.time.created ||
            result.time.completed > created) return false
        const output = result.content.filter(Schema.is(textPart)).map(p => p.text).join("\n").trim()
        const header = `<background-result kind="subagent" sessionID="${childID}" state="completed"`
        return !!output && text.startsWith(header) && text.endsWith("</background-result>") &&
          text.slice(text.indexOf(">") + 1, -"</background-result>".length).trim() === output
      }
      if (delegatedAt === undefined && item.type === "assistant") {
        for (const part of item.content ?? []) {
          if (!Schema.is(subagent)(part)) continue
          if (!Schema.is(delegation)(part)) return false
          const { status, metadata, input } = part.state
          // Unfinished siblings may have only their input. A pending resume
          // of this child still blocks reuse of an older completion.
          if (metadata?.sessionID !== childID && input?.sessionID !== childID) continue
          if (status !== "completed" || metadata?.sessionID !== childID ||
              (input?.sessionID && input.sessionID !== childID)) return false
          const { time } = part
          if (delegatedAt !== undefined || !Schema.is(delegationTime)(time) || time.created < item.time.created ||
              time.ran < time.created || time.completed < time.ran || time.ran >= created) return false
          delegatedAt = time.ran
        }
      }
    }
    next = page.cursor?.next ?? undefined
    if (!next) return false
    if (next.length > 4096) return false
  }
  return false
})

const holdReason = (grant: Pick<typeof source.Type, "hold">): RefusalReason | undefined =>
  grant.hold === "review" || grant.hold === "completed" ? grant.hold : undefined
// `--route` hides conversations that are on hold. `--sources` still lists
// them, so it tells a hold apart from an untracked conversation.
const routeProblem = Effect.fnUntraced(function*(exe: string, home: string, grant: Pick<typeof source.Type, "source" | "revision">) {
  const grants = yield* Schema.decodeUnknownEffect(sources)(yield* run(exe, "--sources", home))
  const current = grants?.find(item => item.source === grant.source && !item.owner)
  if (!current) return "untracked" as const
  if (current.revision !== grant.revision) return "retracked" as const
  return holdReason(current) ?? "changed" as const
})

type SaveOutcome = { saved: true } | { saved: false, reason: RefusalReason }
const save = Effect.fnUntraced(function*(exe: string, grant: Grant, message: string, onReserve: () => void): Effect.fn.Return<SaveOutcome, unknown> {
  const checked = yield* active(grant)
  if ("reason" in checked) return { saved: false, reason: checked.reason }
  const fresh = yield* lookup(exe, grant.source).pipe(
    Effect.map(current => ({ current })),
    Effect.catch(error => Effect.succeed({ failure: error })),
  )
  if ("failure" in fresh) return { saved: false, reason: errorReason(fresh.failure) }
  if (!fresh.current) {
    const reason = yield* routeProblem(exe, grant.home, grant).pipe(
      Effect.catch(error => Effect.succeed(storeErrorReason(error))),
    )
    return { saved: false, reason }
  }
  if (fresh.current.home !== grant.home) return { saved: false, reason: "untracked" }
  if (fresh.current.revision !== grant.revision) return { saved: false, reason: "retracked" }
  if (fresh.current.handoff) return { saved: false, reason: fresh.current.receipt ? "already-admitted" : "already-reserved" }
  const endpoint = checked.endpoint
  const { data } = yield* Schema.decodeUnknownEffect(assistants)(
    yield* read(endpoint, `session/${grant.home}/message?type=assistant&limit=1&order=desc`),
  )
  if (data[0]?.id !== message || !(yield* currentBrief(endpoint,grant.home,message))) return { saved: false, reason: "stale-step" }
  onReserve()
  const outcome = yield* run(exe, "--notice", grant.source, JSON.stringify({ revision: grant.revision, message, kind: "handoff", topic: "general" })).pipe(
    Effect.map(value => ({ value })),
    Effect.catch(error => Effect.succeed({ failure: error })),
  )
  if ("failure" in outcome) return { saved: false, reason: reservationFailureReason(outcome.failure) }
  if (outcome.value !== "saved") return { saved: false, reason: "store-generic" }
  return { saved: true }
})

export const lead = Effect.fnUntraced(function*(exe: string, id: string, worker?: string) {
  const initial = yield* lookup(exe, id)
  if (!initial || initial.source !== id) return
  const checked = yield* active(initial)
  if ("reason" in checked) return
  const endpoint = checked.endpoint
  // A grant may have been replaced during the history scan.
  const grant = yield* lookup(exe, id)
  if (!grant || grant.revision !== initial.revision) return
  // The synthetic turn can start before the sender records --admitted.
  const delivered = grant.handoff && (yield* localDelivery(endpoint, grant, grant.receipt))
  if (delivered && (yield* lookup(exe, id))?.revision !== grant.revision) return
  const preference = worker
    ? `\nWorker model preference for native subagents: ${JSON.stringify(worker)}. Pass it as the model argument when delegating if available and appropriate; you choose the model.`
    : ""
  return `You lead this tracked project. Keep routine progress and evidence here. Never prompt the assistant as the user. Normal child-agent callbacks stay native. Respect real user steering, approvals and stops.
${delivered ? `The assistant handed off this task. Continue within existing authorization only. Task data: ${JSON.stringify(grant.handoff)}` : "Tracking alone assigns no new work."}${preference}`
})

export const handoff = Schema.Struct({ conversation: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)) })
export const send = async (exe: string, ctx: Plugin.Context, call: Call, action: typeof handoff.Type) => {
  const unavailable = { content: "No new delivery confirmed. Keep the update here. Do not retry or prompt another session." }
  const resolve = Effect.gen(function*() {
    const grants = yield* Schema.decodeUnknownEffect(sources)(yield* run(exe, "--sources", call.sessionID))
    if (!grants)
      return { denied: "Broski: handoff is only available from the adopted assistant. No message was sent. Do not dispatch a worker." }
    const matched = matchConversation(action.conversation, grants)
    if (matched.status === "ambiguous") {
      const choices = matched.matches.map(match => conversationMarkdown(match.name, match.link)).join(", ")
      return { denied: `Broski: that name matches more than one tracked conversation: ${choices}. No handoff was sent; use one exact conversation link. Do not dispatch a worker.` }
    }
    if (matched.status === "none")
      return { denied: "Broski: no tracked conversation matches that link, session ID or name. Refresh the adopted conversation and copy a current conversation link; no handoff was sent. Do not dispatch a worker." }
    const target = matched.match.grant
    const name = matched.match.name
    if (target.owner) return { remote: target, name }
    const grant = yield* lookup(exe, target.source)
    if (!grant) return { denied: refusalMessage(yield* routeProblem(exe, call.sessionID, target), name) }
    if (grant.home !== call.sessionID) return { denied: refusalMessage("untracked", name) }
    if (grant.revision !== target.revision) return { denied: refusalMessage("retracked", name) }
    return { local: grant, name }
  })
  const resolved = await Effect.runPromise(resolve.pipe(
    Effect.catch(error => Effect.succeed({ failure: storeErrorReason(error) })),
  ))
  if ("failure" in resolved) return { content: refusalMessage(resolved.failure) }
  if ("denied" in resolved) return { content: resolved.denied }
  if ("remote" in resolved) {
    const target = resolved.remote
    const name = resolved.name
    if (!target || !target.owner || !target.task)
      return { content: refusalMessage("remote-target", name) }
    if (target.receipts?.some(receipt => receipt.kind === "handoff"))
      return { content: refusalMessage("already-admitted", name) }
    if (target.remote_handoff === "attempted")
      return { content: refusalMessage("already-reserved", name) }
    if (target.remote_handoff === "paused")
      return { content: refusalMessage("paused", name) }
    const held = holdReason(target)
    if (held) return { content: refusalMessage(held, name) }
    await ctx.permission.assert({
      sessionID: call.sessionID, agent: call.agent, action: "broski_handoff",
      resources: [target.source], save: [],
      source: { type: "tool", messageID: call.messageID, id: call.id },
    })
    const prepare = Effect.gen(function*() {
      const problem = (refusal: RefusalReason) => ({ refusal })
      const here = yield* local().pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!here || !(yield* root(here, call.sessionID).pipe(Effect.catch(() => Effect.succeed(false)))))
        return problem("assistant-unavailable")
      // The store watcher owns connection setup and the first pin. Enrollment
      // in this turn can race both. Only re-read the local grant, never retry a send.
      let identity = target.identity
      for (let delay = 50; !identity && delay <= 1600; delay *= 2) {
        yield* Effect.sleep(delay)
        const grants = yield* Schema.decodeUnknownEffect(sources)(yield* run(exe, "--sources", call.sessionID))
        const current = grants?.find(g => g.revision === target.revision && g.source === target.source)
        if (!current) return problem("untracked")
        if (current.owner !== target.owner || current.task !== target.task) return problem("remote-changed")
        if (current.remote_handoff === "paused") return problem("paused")
        if (current.remote_handoff === "attempted")
          return problem(current.receipts?.some(receipt => receipt.kind === "handoff") ? "already-admitted" : "already-reserved")
        identity = current.identity
      }
      if (!identity) return problem("remote-unverified")
      const remoteGrant = { source: target.source, revision: target.revision, since: target.since,
        generation: target.generation, identity, owner: target.owner, acknowledged: target.acknowledged }
      if (!(yield* currentBrief(here,call.sessionID,call.messageID).pipe(Effect.catch(() => Effect.succeed(false)))))
        return problem("stale-step")
      yield* settleOwner(remoteGrant)
      const before = yield* resolveOwnerState(here, remoteGrant).pipe(
        Effect.catch(error => Effect.succeed(ownerFailure(errorReason(error)))),
      )
      if (!("endpoint" in before)) {
        const refusal = before.refusal === "remote-registration"
          ? yield* remoteProblem(here, remoteGrant).pipe(Effect.catch(() => Effect.succeed("remote-registration" as const)))
          : before.refusal
        return problem(refusal)
      }
      const endpoint = before.endpoint
      if (!endpoint.remote) return problem("remote-target")
      const client = clientFor(endpoint.remote)
      const check = yield* collect(endpoint, remoteGrant).pipe(
        Effect.map(result => ({ result })),
        Effect.catch(error => Effect.succeed({ reason: errorReason(error) })),
      )
      if ("reason" in check) return problem(check.reason)
      const refusal = collectRefusal(check.result, target, endpoint)
      if (refusal) return problem(refusal)
      const after = yield* resolveOwnerState(here, remoteGrant, undefined, endpoint.remote.clock).pipe(
        Effect.catch(error => Effect.succeed(ownerFailure(errorReason(error)))),
      )
      if (!("endpoint" in after)) return problem(after.refusal)
      if (endpoint.remote.clock?.reason) return problem("clock")
      if (after.identity !== before.identity || after.directory !== before.directory ||
          after.instance !== before.instance || after.endpoint.url !== endpoint.url)
        return problem("remote-changed")
      return { endpoint: after.endpoint, client, identity: after.identity }
    })
    const prepared = await Effect.runPromise(prepare.pipe(
      Effect.timeout("5 seconds"),
      Effect.catch(error => Effect.succeed({ refusal: errorReason(error) as RefusalReason })),
    ), { signal: call.signal })
    if ("refusal" in prepared) return { content: refusalMessage(prepared.refusal, name) }
    const endpoint = prepared.endpoint
    if (!endpoint || call.signal.aborted)
      return { content: refusalMessage("aborted", name) }
    const ready = () => !call.signal.aborted && !!endpoint.remote && clientFor(endpoint.remote) === prepared.client
    const consumed = await Effect.runPromise(run(exe, "--handoff-remote", target.source, JSON.stringify({
      revision: target.revision, message: call.messageID,
      home: call.sessionID, identity: prepared.identity, owner: target.owner, assignment: target.task,
    }), ready).pipe(
      Effect.timeout("5 seconds"),
      Effect.map(value => ({ value })),
      Effect.catch(error => Effect.succeed({ failure: error })),
    ))
    if ("failure" in consumed)
      return { content: refusalMessage(reservationFailureReason(consumed.failure, call.signal.aborted), name) }
    let assignment = ""
    try { assignment = Schema.decodeUnknownSync(remoteAssignment)(consumed.value).assignment } catch {}
    if (!assignment)
      return { content: `Broski: remote handoff for ${name} was reserved but the saved assignment was unavailable. Check broski brief; do not retry. Do not dispatch a worker.` }
    const text = handoffText(assignment)
    const id = handoffID(call.messageID,target.revision)
    try {
      if (!ready()) throw Error("Service changed")
      const receipt = await prepared.client.session.synthetic({
        sessionID: target.source, id, text, description: "Broski · handoff", delivery: "steer",
      }, { signal: call.signal })
      if (receipt.type !== "synthetic" || receipt.sessionID !== target.source || receipt.id !== id || receipt.payload.text !== text)
        throw Error("Unexpected remote receipt")
      await Effect.runPromise(run(exe, "--admitted", target.source, JSON.stringify({
        revision: target.revision, message: call.messageID, kind: "handoff", topic: "general", receipt: receipt.id,
      })).pipe(Effect.timeout("5 seconds")))
      return { content: "Signal admitted. Receipt and action unconfirmed." }
    } catch {
      return { content: `Broski: handoff for ${name} was reserved but delivery is unconfirmed. Check broski brief and both sessions; do not retry or dispatch a worker.` }
    }
  }
  const { local: grant, name } = resolved
  if (grant.handoff) return { content: refusalMessage(grant.receipt ? "already-admitted" : "already-reserved", name) }
  const early = await Effect.runPromise(active(grant).pipe(
    Effect.timeout("5 seconds"),
    Effect.catch(error => Effect.succeed({ reason: errorReason(error) as RefusalReason })),
  ))
  if ("reason" in early) return { content: refusalMessage(early.reason, name) }
  await ctx.permission.assert({
    sessionID: call.sessionID, agent: call.agent, action: "broski_handoff", resources: [grant.source],
    source: { type: "tool", messageID: call.messageID, id: call.id },
  })
  let reserving = false
  const saved = await Effect.runPromise(save(exe, grant, call.messageID, () => { reserving = true }).pipe(
    Effect.timeout("5 seconds"),
    Effect.catch(error => Effect.succeed({ saved: false as const,
      reason: reserving ? "reservation-unknown" as const : errorReason(error) })),
  ), { signal: call.signal })
  if (!saved.saved) return { content: refusalMessage(saved.reason, name) }
  if (call.signal.aborted)
    return { content: `Broski: handoff for ${name} was reserved but not sent. Check broski brief; do not retry. Do not dispatch a worker.` }
  // Reserve before sending. An ambiguous failure must never start a second turn.
  try {
    const id = handoffID(call.messageID, grant.revision)
    const receipt = await ctx.session.synthetic({ id, sessionID: grant.source, delivery: "steer", ...localHandoff })
    if (receipt.type !== "synthetic" || receipt.sessionID !== grant.source || receipt.id !== id) return unavailable
    await Effect.runPromise(admitLocal(exe, grant, call.messageID, receipt.id))
    return { content: "Signal admitted. Receipt and action unconfirmed." }
  } catch {
    return { content: `Broski: handoff for ${name} was reserved but delivery is unconfirmed. Check broski brief and the conversation session; do not retry or dispatch a worker.` }
  }
}
