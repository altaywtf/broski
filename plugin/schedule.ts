import type { Plugin } from "@opencode/plugin"
import { Effect, Schema } from "effect"
import { local, policy, run, sources, type Call } from "./access"
import { readyAnchor, withdrawSuperseded } from "./continuation"
import { currentBrief } from "./handoff"
import { grantLink } from "./links"
import { readinessKey } from "./readiness"
import { root } from "./tracked"

export const continuation = Schema.Struct({
  conversation: Schema.String,
  key: readinessKey,
  step: Schema.NullOr(Schema.String),
})

export async function scheduleStep(exe: string, ctx: Plugin.Context, call: Call, input: typeof continuation.Type) {
  const { key, step, conversation } = input
  const home = call.sessionID
  const options = { signal: call.signal }
  if (step !== null && (!step.trim() || Buffer.byteLength(step) > 512 || /\p{Cc}/u.test(step)))
    throw Error("Give one plain-text step of at most 512 bytes.")
  const selected = (replace = false) => Effect.runPromise(Effect.gen(function*() {
    const config = yield* Schema.decodeUnknownEffect(policy)(yield* run(exe, "--coordinator", ""))
    if (!config?.active || config.id !== home) return
    const grants = yield* Schema.decodeUnknownEffect(sources)(yield* run(exe, "--sources", home))
    let grant = grants?.find(g => grantLink(g) === conversation)
    if (!grant) return
    const here = yield* local()
    if (!here || !(yield* root(here, home)) || (step !== null && !(yield* currentBrief(here, home, call.messageID)))) return
    if (replace && step !== null && grant.ready) {
      const previous = grant
      yield* Effect.tryPromise(signal => withdrawSuperseded(exe, home, [previous], signal))
      const fresh = yield* Schema.decodeUnknownEffect(sources)(yield* run(exe, "--sources", home))
      grant = fresh?.find(g => g.revision === previous.revision && grantLink(g) === conversation)
    }
    if (!grant || (step === null ? grant.ready?.key !== key : grant.ready)) return
    return grant
  }), options)
  const before = await selected(true)
  if (!before) throw Error("Check coordinator mode, the current assignment link and any pending continuation.")
  await ctx.permission.assert({
    sessionID: home, agent: call.agent, action: "broski_continue", resources: [before.source], save: [],
    source: { type: "tool", messageID: call.messageID, id: call.id },
  })
  const grant = await selected()
  if (!grant || before.revision !== grant.revision || before.identity !== grant.identity ||
      before.owner !== grant.owner || before.ready?.request !== grant.ready?.request)
    throw Error("Assignment changed during approval. Check the current status.")
  const { source, revision, identity, generation } = grant
  if (step === null) {
    await Effect.runPromise(run(exe, "--withdraw", home, JSON.stringify({ source, revision, request: grant.ready!.request })), options)
    return { content: "Pending step withdrawn." }
  }
  const anchor = await readyAnchor(exe, home, grant, key, call.signal)
  if (!anchor) throw Error("No eligible turn. Check the lead’s readiness and any pending work.")
  const current = await selected()
  if (!current || current.revision !== revision || current.identity !== identity || current.generation !== generation)
    throw Error("Assignment changed while checking readiness.")
  const payload = { source, revision, generation, identity, step, key, ...anchor, request: call.messageID }
  const result = await Effect.runPromise(run(exe, "--ready", home, JSON.stringify(payload)), options)
  if (result !== "saved") throw Error("Continuation could not be confirmed. Check status before acting.")
  return { content: "One step registered. Delivery requires matching readiness and a fresh check. Do not send it separately." }
}
