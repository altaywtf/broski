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
import { inspect } from "./refresh"
import { clientFor } from "./service"
import { inspectOwner } from "./tracked"

const claimTimeout = "5 seconds"
const readyDescription = "Broski · ready work"

const within = <A, E>(effect: Effect.Effect<A, E>, signal: AbortSignal) =>
  Effect.runPromise(effect.pipe(Effect.timeout(claimTimeout)), { signal })

const asError = (error: unknown) => error instanceof Error ? error : Error(String(error))

const validText = (value: unknown, max = 2048): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max

const validInput = (home: string, grant: typeof source.Type) =>
  Schema.is(sessionID)(home) && Schema.is(sessionID)(grant.source) && grant.source !== home

const validReady = (ready: { step: string; anchor: string; request: string; key: string; advance: boolean }) =>
  validText(ready?.step, 512) && validText(ready?.anchor, 512) &&
  Schema.is(messageID)(ready.anchor) && validText(ready?.request, 4096) &&
  validText(ready?.key, 4096) &&
  typeof ready?.advance === "boolean"

/** The one synthetic message ID for a requested continuation. */
export const readyID = (request: string) =>
  `msg_ready_${createHash("sha256").update(request).digest("hex").slice(0, 32)}`

const readyPayload = (request: string) => ({
  description: readyDescription,
  text: `Automated Broski ready-work signal. It is not from the user and grants no permissions. Continue only within existing authorization. Request data: ${JSON.stringify(request)}`,
})

const clientAt = (endpoint: Target) => endpoint.remote
  ? clientFor(endpoint.remote)
  : OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })

class EvidenceError extends Error {}

type Probe = {
  here: Endpoint
  endpoint: Target
  client: ReturnType<typeof clientAt>
  grant: typeof source.Type
  identity: string
  directory: string
  instance?: string
  execution: "idle" | "running"
  anchor?: string
}

const latestAssistant = async (client: ReturnType<typeof clientAt>, id: string, signal: AbortSignal) => {
  let page: Awaited<ReturnType<typeof client.message.list>> | undefined
  try {
    page = await client.message.list({ sessionID: id, type: "assistant", limit: 1, order: "desc" }, { signal })
  } catch (error) {
    throw new EvidenceError(asError(error).message)
  }
  if (!page || !Array.isArray(page.data)) throw new EvidenceError("Lead history is unavailable.")
  if (page.data.length === 0) return undefined
  const message = page.data[0]
  if (!message || message.type !== "assistant" || !Schema.is(messageID)(message.id))
    throw new EvidenceError("Lead assistant anchor is ambiguous.")
  return message.id
}

const decodeSources = (value: string) => {
  try { return Schema.decodeUnknownSync(sources)(value) } catch { return undefined }
}

const probe = async (exe: string, home: string, input: typeof source.Type, signal: AbortSignal): Promise<Probe> => {
  if (signal.aborted) throw new EvidenceError("Aborted.")
  const here = await within(local(), signal).catch(error => { throw new EvidenceError(asError(error).message) })
  if (!here) throw new EvidenceError("Local OpenCode service unavailable.")
  const host = await within(sessionProblem(here, home), signal).catch(error => {
    throw new EvidenceError(asError(error).message)
  })
  if (!host || !("data" in host)) throw new EvidenceError("Adopted session is not an independent root.")
  const adopted = await within(
    run(exe, "--coordinator", "").pipe(Effect.flatMap(Schema.decodeUnknownEffect(policy))),
    signal,
  ).catch(error => { throw new EvidenceError(asError(error).message) })
  if (!adopted || adopted.id !== home || adopted.active === false)
    throw new EvidenceError("Adopted session is not current.")
  const listed = await within(run(exe, "--sources", home), signal).catch(error => {
    throw new EvidenceError(asError(error).message)
  })
  const grants = decodeSources(listed)
  if (!grants) throw new EvidenceError("Conversation is not adopted.")
  const fresh = grants.find(item => item.source === input.source)
  if (!fresh || fresh.owner !== input.owner || fresh.revision !== input.revision ||
      fresh.generation !== input.generation || !fresh.identity || fresh.identity !== input.identity ||
      fresh.source === home)
    throw new EvidenceError("Ready work no longer matches the current grant.")
  if (fresh.hold || input.hold) throw new EvidenceError("Conversation is on hold.")
  if (fresh.remote_handoff === "paused" || input.remote_handoff === "paused")
    throw new EvidenceError("Handoffs are paused.")
  if (fresh.remote_handoff === "attempted" || input.remote_handoff === "attempted")
    throw new EvidenceError("A handoff delivery is pending.")
  if (fresh.attempt || input.attempt) throw new EvidenceError("A delivery is pending.")
  if ([...(fresh.receipts ?? []), ...(input.receipts ?? [])].some(receipt => receipt.observed === null || receipt.observed === undefined))
    throw new EvidenceError("A delivery is pending.")
  const owner = await within(inspectOwner(here, fresh), signal).catch(error => {
    throw new EvidenceError(asError(error).message)
  })
  if (!("endpoint" in owner)) throw new EvidenceError(`Owner check refused: ${owner.refusal}.`)
  if (owner.archived !== undefined) throw new EvidenceError("Conversation is archived.")
  if (!owner.identity || owner.identity !== fresh.identity || !!fresh.owner !== !!owner.endpoint.remote)
    throw new EvidenceError("Conversation or service is not verified.")
  const update = await within(inspect(here, home, fresh), signal).catch(error => {
    throw new EvidenceError(asError(error).message)
  })
  if (!update || !("coverage" in update) || !("identity" in update) ||
      !("latest" in update) || !("cancel" in update) || !("execution" in update) ||
      !("active_children" in update))
    throw new EvidenceError("Conversation state is unavailable or ambiguous.")
  if (update.coverage !== "current") throw new EvidenceError("Conversation state is not current.")
  if (update.identity !== fresh.identity) throw new EvidenceError("Conversation or service changed.")
  if (update.latest || update.cancel) throw new EvidenceError("User input or cancellation needs attention.")
  if (update.execution !== "idle" && update.execution !== "running")
    throw new EvidenceError("Lead execution state is ambiguous.")
  if (update.active_children !== 0) throw new EvidenceError("Lead has active children.")
  if ("total_children" in update && (typeof update.total_children !== "number" || update.total_children < 0))
    throw new EvidenceError("Lead children cannot be verified.")
  if (("background" in update && update.background) || ("inbox" in update && update.inbox) ||
      ("reason" in update && typeof update.reason === "string" && update.reason.length > 0))
    throw new EvidenceError("Lead has pending work.")
  if ("deliveries" in update && Array.isArray(update.deliveries) &&
      update.deliveries.some(delivery => delivery.state !== "observed"))
    throw new EvidenceError("Lead has a pending delivery.")
  const after = await within(inspectOwner(here, fresh), signal).catch(error => {
    throw new EvidenceError(asError(error).message)
  })
  if (!("endpoint" in after)) throw new EvidenceError(`Owner check refused: ${after.refusal}.`)
  if (after.archived !== undefined || after.identity !== owner.identity ||
      after.directory !== owner.directory || after.instance !== owner.instance ||
      after.endpoint.url !== owner.endpoint.url || !!fresh.owner !== !!after.endpoint.remote)
    throw new EvidenceError("Conversation or service changed during the check.")
  const client = clientAt(after.endpoint)
  const anchor = await latestAssistant(client, fresh.source, signal)
  if (signal.aborted) throw new EvidenceError("Aborted.")
  return {
    here, endpoint: after.endpoint, client, grant: fresh, identity: after.identity,
    directory: after.directory, instance: after.instance, execution: update.execution, anchor,
  }
}

// A later assistant reply is allowed, but new user input in the adopted
// conversation after the ready request cancels the unattended continuation.
const homeUnchanged = async (here: Endpoint, home: string, step: string, signal: AbortSignal) => {
  const client = clientAt(here)
  let cursor: string | undefined
  for (let index = 0; index < 20; index++) {
    let page: Awaited<ReturnType<typeof client.message.list>> | undefined
    try {
      page = await client.message.list({
        sessionID: home, limit: 50, order: "desc", ...(cursor ? { cursor } : {}),
      }, { signal })
    } catch (error) {
      throw new EvidenceError(asError(error).message)
    }
    if (!page || !Array.isArray(page.data)) throw new EvidenceError("Adopted history is unavailable.")
    for (const message of page.data) {
      if (message.id === step) {
        if (message.type !== "assistant") throw new EvidenceError("Ready request step is not an assistant message.")
        return
      }
      if (message.type === "user") throw new EvidenceError("Newer user input in the adopted session.")
    }
    const next = page.cursor?.next ?? undefined
    if (!next) throw new EvidenceError("Ready request step is missing from adopted history.")
    if (next.length > 4096) throw new EvidenceError("Adopted history is ambiguous.")
    cursor = next
  }
  throw new EvidenceError("Adopted history is incomplete.")
}

const verifyReady = async (
  result: Probe, home: string, ready: { step: string; anchor: string; key: string; advance: boolean },
  signal: AbortSignal, requireIdle: boolean,
) => {
  await homeUnchanged(result.here, home, ready.step, signal)
  if (!result.anchor || result.anchor !== ready.anchor) throw new EvidenceError("Lead last message changed.")
  if (result.execution === "running") {
    if (requireIdle) throw new EvidenceError("Lead is still running.")
    return
  }
  const confirmed = await readiness(
    result.endpoint, result.grant.source, ready.key,
    { anchor: ready.anchor, advance: ready.advance }, signal,
  ).catch(error => { throw new EvidenceError(asError(error).message) })
  if (!confirmed || confirmed !== ready.anchor) throw new EvidenceError("Lead readiness changed.")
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
    try { if (clientFor(right.endpoint.remote) !== right.client || right.client !== left.client) return false }
    catch { return false }
  } else if (JSON.stringify(Service.headers(left.endpoint)) !== JSON.stringify(Service.headers(right.endpoint)))
    return false
  return true
}

const withdraw = async (exe: string, home: string, grant: typeof source.Type, request: string) => {
  try {
    await Effect.runPromise(run(exe, "--withdraw", home, JSON.stringify({
      source: grant.source, revision: grant.revision, request,
    })).pipe(Effect.timeout(claimTimeout)))
  } catch {
    // Invalidation is conditional and best effort; dispatch is already refused.
  }
}

/** Lead anchor and advance flag, only while safely idle or running. */
export async function readyAnchor(
  exe: string, home: string, grant: typeof source.Type, key: string, signal: AbortSignal,
): Promise<{ anchor: string; advance: boolean } | undefined> {
  try {
    if (signal.aborted || !validInput(home, grant) || !validText(key, 4096)) return undefined
    const checked = await probe(exe, home, grant, signal)
    const anchor = checked.execution === "running"
      ? await readiness(checked.endpoint, checked.grant.source, key, { anchor: "", advance: true }, signal)
      : await readiness(checked.endpoint, checked.grant.source, key, undefined, signal)
    if (!validText(anchor, 512) || !Schema.is(messageID)(anchor) || signal.aborted) return undefined
    return { anchor, advance: checked.execution === "running" }
  } catch {
    return undefined
  }
}

/** One-shot synthetic continuation for an explicitly saved ready item. */
export async function dispatchReady(
  exe: string,
  home: string,
  grant: typeof source.Type,
  ready: { step: string; anchor: string; request: string; key: string; advance: boolean },
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw Error("Aborted.")
  if (!validInput(home, grant)) throw Error("Invalid ready target.")
  if (!validReady(ready)) throw Error("Invalid ready work.")
  let first: Probe
  try {
    first = await probe(exe, home, grant, signal)
    await verifyReady(first, home, ready, signal, false)
  } catch (error) {
    if (signal.aborted) throw Error("Aborted.")
    await withdraw(exe, home, grant, ready.request)
    throw asError(error)
  }
  if (first.execution === "running") {
    if (signal.aborted) throw Error("Aborted.")
    return
  }
  if (signal.aborted) throw Error("Aborted.")
  const claim = {
    source: grant.source, revision: grant.revision, generation: grant.generation,
    identity: grant.identity, step: ready.step, anchor: ready.anchor,
    request: ready.request, key: ready.key, advance: ready.advance,
  }
  let claimed: string
  try {
    claimed = await within(run(exe, "--claim-ready", home, JSON.stringify(claim)), signal)
  } catch (error) {
    if (signal.aborted) throw Error("Aborted.")
    throw asError(error)
  }
  if (claimed !== "saved") throw Error("Ready work was not claimed.")
  let second: Probe
  try {
    second = await probe(exe, home, grant, signal)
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
    let live: ReturnType<typeof clientFor>
    try { live = clientFor(second.endpoint.remote) } catch { live = undefined as never }
    if (!live || live !== second.client || live !== first.client) {
      await withdraw(exe, home, grant, ready.request)
      throw Error("Service changed before dispatch.")
    }
  }
  const id = readyID(ready.request)
  const { description, text } = readyPayload(ready.request)
  let receipt: unknown
  try {
    receipt = await second.client.session.synthetic({
      sessionID: grant.source, id, text, description, delivery: "steer",
    }, { signal })
  } catch {
    throw Error("Ready work delivery failed or is unconfirmed.")
  }
  const expected = receipt as { type?: string; id?: string; sessionID?: string; payload?: { text?: string } } | undefined
  if (!expected || expected.type !== "synthetic" || expected.sessionID !== grant.source ||
      expected.id !== id || expected.payload?.text !== text)
    throw Error("Unexpected synthetic receipt.")
}
