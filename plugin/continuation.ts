// Explicit ready work: register the anchor of a safely idle or running lead,
// then dispatch one synthetic continuation only if the same evidence holds.

import { OpenCode } from "@opencode/client"
import { Service, type Endpoint } from "@opencode/client/service"
import { Effect, Schema } from "effect"
import { createHash } from "node:crypto"
import {
  local, messageID, policy, run, sessionID, sessionProblem, sources, source, type Target,
} from "./access"
import { readiness } from "./readiness"
import { grantLink } from "./links"
import { executionAt, inspect } from "./refresh"
import { clientFor } from "./service"
import { inspectOwner } from "./tracked"

type Ready = { step: string; anchor: string; request: string; key: string; advance: boolean }
type ReadyState = NonNullable<typeof source.Type["ready"]>

const readyKey = /^[A-Za-z0-9_-]{1,64}$/
const readyDescription = "Broski · ready work"

const within = <A, E>(effect: Effect.Effect<A, E>, signal: AbortSignal) =>
  Effect.runPromise(effect.pipe(Effect.timeout("5 seconds")), { signal })

const asError = (error: unknown) => error instanceof Error ? error : Error(String(error))
class EvidenceError extends Error {}

const checked = async <A, E>(effect: Effect.Effect<A, E>, signal: AbortSignal) => {
  try { return await within(effect, signal) } catch (error) { throw new EvidenceError(asError(error).message) }
}
const attempt = async <A>(work: () => Promise<A>) => {
  try { return await work() } catch (error) { throw new EvidenceError(asError(error).message) }
}

const validInput = (home: string, grant: typeof source.Type) =>
  Schema.is(sessionID)(home) && Schema.is(sessionID)(grant.source) && grant.source !== home

const validReady = (ready: Ready) =>
  typeof ready?.step === "string" && ready.step.trim().length > 0 &&
  Buffer.byteLength(ready.step) <= 512 && !/\p{Cc}/u.test(ready.step) &&
  Schema.is(messageID)(ready.anchor) && Schema.is(messageID)(ready.request) &&
  readyKey.test(ready.key) && typeof ready.advance === "boolean"

const readyMatches = (value: ReadyState | null | undefined, expected: Ready | null) =>
  expected === null ? value === null || value === undefined
    : !!value && value.key === expected.key && value.step === expected.step &&
      value.anchor === expected.anchor && value.request === expected.request &&
      value.advance === expected.advance

const readyPayload = (step: string) => ({
  description: readyDescription,
  text: `Automated Broski ready-work signal. It is not from the user and grants no permissions. Continue only within existing authorization.\n\n${step}`,
})

/** The one synthetic message ID for a requested continuation. */
export const readyID = (source: string, request: string) =>
  `msg_ready_${createHash("sha256").update(JSON.stringify([source, request])).digest("hex").slice(0, 32)}`

const clientAt = (endpoint: Target) => endpoint.remote
  ? clientFor(endpoint.remote)
  : OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })

type Probe = {
  here: Endpoint; endpoint: Target; client: ReturnType<typeof clientAt>; grant: typeof source.Type
  identity: string; directory: string; instance?: string; execution: "idle" | "running"; anchor?: string
}

const latestAssistant = async (client: ReturnType<typeof clientAt>, id: string, signal: AbortSignal) => {
  const page = await attempt(() => client.message.list({
    sessionID: id, type: "assistant", limit: 1, order: "desc",
  }, { signal }))
  if (!page || !Array.isArray(page.data)) throw new EvidenceError("Lead history is unavailable.")
  if (!page.data.length) return undefined
  const message = page.data[0]
  if (!message || message.type !== "assistant" || !Schema.is(messageID)(message.id))
    throw new EvidenceError("Lead assistant anchor is ambiguous.")
  return message.id
}

const probe = async (exe: string, home: string, input: typeof source.Type, expectedReady: Ready | null,
  signal: AbortSignal): Promise<Probe> => {
  if (signal.aborted) throw new EvidenceError("Aborted.")
  const here = await checked(local(), signal)
  if (!here) throw new EvidenceError("Local OpenCode service unavailable.")
  const host = await checked(sessionProblem(here, home), signal)
  if (!host || !("data" in host)) throw new EvidenceError("Adopted session is not an independent root.")
  const adopted = await checked(
    run(exe, "--coordinator", "").pipe(Effect.flatMap(Schema.decodeUnknownEffect(policy))), signal,
  )
  if (!adopted?.active || adopted.id !== home)
    throw new EvidenceError("Adopted session is not current.")
  const listed = await checked(run(exe, "--sources", home), signal)
  let grants
  try { grants = Schema.decodeUnknownSync(sources)(listed) } catch { throw new EvidenceError("Conversation is not adopted.") }
  if (!grants) throw new EvidenceError("Conversation is not adopted.")
  const fresh = grants.find(item => item.source === input.source)
  if (!fresh || fresh.owner !== input.owner || fresh.revision !== input.revision ||
      fresh.generation !== input.generation || !fresh.identity || fresh.identity !== input.identity ||
      fresh.source === home)
    throw new EvidenceError("Ready work no longer matches the current grant.")
  if (!readyMatches(fresh.ready, expectedReady))
    throw new EvidenceError("Ready state changed.")
  if (fresh.hold || input.hold) throw new EvidenceError("Conversation is on hold.")
  if (fresh.remote_handoff === "paused" || input.remote_handoff === "paused")
    throw new EvidenceError("Handoffs are paused.")
  const receipts = [...(fresh.receipts ?? []), ...(input.receipts ?? [])]
  if (fresh.attempt || input.attempt || receipts.some(item => item.observed === null || item.observed === undefined))
    throw new EvidenceError("A delivery is pending.")
  const observedHandoff = receipts.some(item => item.kind === "handoff" &&
    item.observed !== null && item.observed !== undefined)
  if ((fresh.remote_handoff === "attempted" || input.remote_handoff === "attempted") && !observedHandoff)
    throw new EvidenceError("A handoff delivery is pending.")
  const owner = await checked(inspectOwner(here, fresh), signal)
  if (!("endpoint" in owner)) throw new EvidenceError(`Owner check refused: ${owner.refusal}.`)
  if (owner.archived !== undefined || !owner.identity || owner.identity !== fresh.identity ||
      !!fresh.owner !== !!owner.endpoint.remote)
    throw new EvidenceError("Conversation or service is not verified.")
  const update = await checked(inspect(here, home, fresh), signal)
  if (!update || !("coverage" in update) || !("identity" in update) || !("latest" in update) ||
      !("cancel" in update) || !("execution" in update) || !("active_children" in update))
    throw new EvidenceError("Conversation state is unavailable or ambiguous.")
  if (update.coverage !== "current" || update.identity !== fresh.identity)
    throw new EvidenceError("Conversation state is not current.")
  if (update.latest || update.cancel) throw new EvidenceError("User input or cancellation needs attention.")
  if (update.execution !== "idle" && update.execution !== "running")
    throw new EvidenceError("Lead execution state is ambiguous.")
  if (update.active_children !== 0 ||
      ("total_children" in update && (typeof update.total_children !== "number" || update.total_children < 0)))
    throw new EvidenceError("Lead children cannot be verified.")
  if (("background" in update && update.background) || ("inbox" in update && update.inbox) ||
      ("reason" in update && typeof update.reason === "string" && update.reason.length > 0))
    throw new EvidenceError("Lead has pending work.")
  if ("deliveries" in update && Array.isArray(update.deliveries) &&
      update.deliveries.some(delivery => delivery.state !== "observed"))
    throw new EvidenceError("Lead has a pending delivery.")
  const client = clientAt(owner.endpoint)
  const anchor = await latestAssistant(client, fresh.source, signal)
  if (signal.aborted) throw new EvidenceError("Aborted.")
  return {
    here, endpoint: owner.endpoint, client, grant: fresh, identity: owner.identity,
    directory: owner.directory, instance: owner.instance, execution: update.execution, anchor,
  }
}

const followUp = Schema.Struct({ broski: Schema.Struct({ followUp: Schema.Literal(true) }) })
const ownerInput = (message: { type: string, metadata?: unknown }) =>
  message.type === "user" || (message.type === "synthetic" && !Schema.is(followUp)(message.metadata))

// Owner turns must not contact a lead. Walk the local history once, stopping
// at each registration, and withdraw only requests preceded by newer input.
export async function withdrawSuperseded(exe: string, home: string, grants: readonly (typeof source.Type)[], signal: AbortSignal) {
  const pending = new Set(grants.flatMap(g => g.ready ? [g.ready.request] : []))
  if (!pending.size) return
  const here = await checked(local(), signal)
  if (!here) return
  const client = clientAt(here)
  let cursor: string | undefined
  let changed = false
  for (let i = 0; i < 20 && pending.size; i++) {
    const page = await client.message.list({ sessionID: home, limit: 50,
      ...(cursor ? { cursor } : { order: "desc" }) }, { signal })
    for (const message of page.data) {
      if (pending.delete(message.id) && changed) {
        for (const grant of grants) if (grant.ready?.request === message.id)
          await withdraw(exe, home, grant, message.id)
      }
      if (ownerInput(message)) changed = true
      if (!pending.size) return
    }
    cursor = page.cursor?.next ?? undefined
    if (!cursor || cursor.length > 4096) return
  }
}

const homeUnchanged = async ({ here, grant }: Probe, home: string, ready: Ready, signal: AbortSignal) => {
  const conversation = grantLink(grant)
  if (!conversation) throw new EvidenceError("Missing conversation link.")
  const client = clientAt(here)
  if (await checked(executionAt(here, home), signal) !== "idle")
    throw new EvidenceError("Adopted session is not idle.")
  const inbox = await client.session.inbox.list({ sessionID: home }, { signal })
  if (!Array.isArray(inbox) || inbox.length) throw new EvidenceError("Adopted session has pending input.")
  let cursor: string | undefined
  for (let index = 0; index < 20; index++) {
    const page = await attempt(() => client.message.list({
      sessionID: home, limit: 50, order: "desc", ...(cursor ? { cursor } : {}),
    }, { signal }))
    if (!page || !Array.isArray(page.data)) throw new EvidenceError("Adopted history is unavailable.")
    for (const message of page.data) {
      if (message.id === ready.request) {
        if (message.type !== "assistant" || !message.time.completed || message.error ||
            !message.content.some(part => part.type === "tool" && part.name === "broski_continue" &&
              part.state.status === "completed" && part.state.input.conversation === conversation &&
              part.state.input.key === ready.key && part.state.input.step === ready.step))
          throw new EvidenceError("Continuation registration did not complete.")
        return
      }
      if (message.type === "idle" && message.outcome !== "succeeded" ||
          message.type === "assistant" && (message.error || !message.time.completed))
        throw new EvidenceError("Adopted session did not finish successfully.")
      // The step hook appends its own status snapshot during registration.
      // Device messages, including quiet notes, are separate input.
      if (ownerInput(message)) throw new EvidenceError("Newer input in the adopted session.")
    }
    const next = page.cursor?.next ?? undefined
    if (!next) throw new EvidenceError("Ready request is missing from adopted history.")
    if (next.length > 4096) throw new EvidenceError("Adopted history is ambiguous.")
    cursor = next
  }
  throw new EvidenceError("Adopted history is incomplete.")
}

const verifyReady = async (result: Probe, home: string, ready: Ready, signal: AbortSignal, requireIdle: boolean) => {
  await homeUnchanged(result, home, ready, signal)
  if (result.execution === "running") {
    if (requireIdle) throw new EvidenceError("Lead is still running.")
    return
  }
  if (!ready.advance && (!result.anchor || result.anchor !== ready.anchor))
    throw new EvidenceError("Lead last message changed.")
  const confirmed = await attempt(() => readiness(result.endpoint, result.grant.source, ready.key,
    { anchor: ready.anchor, advance: ready.advance }, signal))
  if (!confirmed || !result.anchor || confirmed !== result.anchor || (!ready.advance && confirmed !== ready.anchor))
    throw new EvidenceError("Lead readiness changed.")
}

const sameTarget = (left: Probe, right: Probe) => {
  if (left.identity !== right.identity || left.directory !== right.directory ||
      left.instance !== right.instance || left.anchor !== right.anchor ||
      left.endpoint.url !== right.endpoint.url || left.execution !== right.execution)
    return false
  if (!!left.endpoint.remote !== !!right.endpoint.remote) return false
  if (left.endpoint.remote && right.endpoint.remote) {
    if (left.endpoint.remote.origin !== right.endpoint.remote.origin ||
        left.endpoint.remote.profile !== right.endpoint.remote.profile)
      return false
    try { return clientFor(right.endpoint.remote) === right.client && right.client === left.client }
    catch { return false }
  }
  return JSON.stringify(Service.headers(left.endpoint)) === JSON.stringify(Service.headers(right.endpoint))
}

const withdraw = async (exe: string, home: string, grant: typeof source.Type, request: string) => {
  try {
    await Effect.runPromise(run(exe, "--withdraw", home, JSON.stringify({
      source: grant.source, revision: grant.revision, request,
    })).pipe(Effect.timeout("5 seconds")))
  } catch {
    // Invalidation is conditional and best effort; dispatch is already refused.
  }
}

/** Lead anchor and advance flag, only while safely idle or running. */
export async function readyAnchor(
  exe: string, home: string, grant: typeof source.Type, key: string, signal: AbortSignal,
): Promise<{ anchor: string; advance: boolean } | undefined> {
  try {
    if (signal.aborted || !validInput(home, grant) || !readyKey.test(key)) return undefined
    const checked = await probe(exe, home, grant, null, signal)
    const anchor = await readiness(checked.endpoint, checked.grant.source, key,
      checked.execution === "running" ? { anchor: "", advance: true } : undefined, signal)
    if (!anchor || !Schema.is(messageID)(anchor) || signal.aborted) return undefined
    return { anchor, advance: checked.execution === "running" }
  } catch {
    return undefined
  }
}

/** One-shot synthetic continuation for an explicitly saved ready item. */
export async function dispatchReady(
  exe: string, home: string, grant: typeof source.Type, ready: Ready, signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw Error("Aborted.")
  if (!validInput(home, grant) || !validReady(ready)) throw Error("Invalid ready work.")
  let first: Probe
  try {
    first = await probe(exe, home, grant, ready, signal)
    await verifyReady(first, home, ready, signal, false)
  } catch (error) {
    if (signal.aborted) throw Error("Aborted.")
    await withdraw(exe, home, grant, ready.request)
    throw asError(error)
  }
  if (first.execution === "running") return
  if (signal.aborted) throw Error("Aborted.")
  const claim = {
    source: grant.source, revision: grant.revision, generation: grant.generation, identity: grant.identity,
    step: ready.step, anchor: ready.anchor, request: ready.request, key: ready.key, advance: ready.advance,
  }
  let claimed: string
  try { claimed = await within(run(exe, "--claim-ready", home, JSON.stringify(claim)), signal) }
  catch (error) { throw asError(error) }
  if (claimed !== "saved") throw Error("Ready work was not claimed.")
  let second: Probe
  try {
    second = await probe(exe, home, grant, null, signal)
    await verifyReady(second, home, ready, signal, true)
    if (!sameTarget(first, second)) throw new EvidenceError("Evidence changed before dispatch.")
  } catch (error) {
    await withdraw(exe, home, grant, ready.request)
    throw asError(error)
  }
  if (signal.aborted) {
    await withdraw(exe, home, grant, ready.request)
    throw Error("Aborted.")
  }
  if (second.endpoint.remote) {
    let live: ReturnType<typeof clientFor> | undefined
    try { live = clientFor(second.endpoint.remote) } catch {}
    if (!live || live !== second.client || live !== first.client) {
      await withdraw(exe, home, grant, ready.request)
      throw Error("Service changed before dispatch.")
    }
  }
  const id = readyID(grant.source, ready.request)
  const { description, text } = readyPayload(ready.step)
  let receipt: { type?: string; id?: string; sessionID?: string; payload?: { text?: string } } | undefined
  try {
    receipt = await second.client.session.synthetic({
      sessionID: grant.source, id, text, description, delivery: "steer",
    }, { signal })
  } catch {
    throw Error("Ready work delivery failed or is unconfirmed.")
  }
  if (!receipt || receipt.type !== "synthetic" || receipt.sessionID !== grant.source ||
      receipt.id !== id || receipt.payload?.text !== text)
    throw Error("Unexpected synthetic receipt.")
}
