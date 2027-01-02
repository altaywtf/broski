import type { Plugin } from "@opencode/plugin"
import { setTimeout as delay } from "node:timers/promises"
import { Effect, Schema } from "effect"
import { detailLimit, projectStatuses } from "./status"
import { matchConversation, withObserved } from "./links"
import { device, leadOf, modelProblem } from "./device"
import { type Policy, run, policy, sources, local, runtime, workersOf } from "./access"
import { outgoing, sendMessage } from "./messages"
import { deviceOptions, subscribe } from "./monitor"
import { handoff, lead, send } from "./handoff"
import { executionAt, hold, inspect, refresh, refreshSnapshot } from "./refresh"
import { lookup, notAdopted, root, storeFailureMessage } from "./tracked"
import { readinessKey, readyReceipt } from "./readiness"
import { continuation, scheduleStep } from "./schedule"

const routing = (p?: Policy | null) => p && p.active !== false && (p.worker || p.coordinator) ? p : undefined
const managed = (p: Policy, id: string) => p.projects.some(project => project.source === id)
const sessionAdmin = (tool: string) => /^opencode[._]session[._]/.test(tool)
const managedWorker = async (ctx: Plugin.Context, p: Policy, id: string) => {
  for (let depth = 0; depth < 32; depth++) {
    const session = await ctx.session.get({ sessionID: id }).catch(() => undefined)
    if (!session?.parentID) return false
    const parent = session.parentID
    if (parent === p.id || managed(p, parent)) return true
    id = parent
  }
  throw Error("Broski: cannot establish worker ancestry.")
}

// The same schema tells the model what to send and checks what it sent.
const strict = { onExcessProperty: "error" } as const
const inputOf = (schema: Schema.Constraint) => Schema.toJsonSchemaDocument(schema, strict).schema

const statusRequest = Schema.Struct({
  conversations: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(detailLimit)).annotate({
    description: "Links of tracked conversations, copied exactly, to check only these and get their full details.",
  })),
})

const choice = (description: string) => Schema.optionalKey(Schema.NullOr(Schema.String).annotate({
  description: `${description} Written as provider/model or provider/model#variant. null clears it.`,
}))
const models = Schema.Struct({
  worker: choice("The model for every new worker that you or a tracked conversation starts without naming one."),
  coordinator: choice("The model the user wants for project leads. Nothing applies it automatically: pass it when you create a lead's session."),
})

const modelRef = (value: string) => {
  const match = /^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/.exec(value)
  if (match) return { providerID: match[1], id: match[2], variant: match[3] }
}

export default (exe: string): Plugin.Plugin => ({
  id: "broski",
  async setup(ctx) {
    const devices = deviceOptions(ctx.options)
    // SQLite owns activation and revocation. A previous match may still scope
    // worker restrictions during a store outage.
    let known: Policy | null = null
    const load = async () => {
      const current = await Effect.runPromise(run(exe, "--coordinator", "").pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(policy)), Effect.catch(() => Effect.succeed(undefined)),
      ))
      if (current !== undefined) known = current
      return current
    }
    await load()
    await ctx.tool.hook("execute.before", async event => {
      const { tool, sessionID } = event
      if (tool === "broski_projects") {
        const access = await Effect.runPromise(Effect.gen(function*() {
          const grants = yield* Schema.decodeUnknownEffect(sources)(yield* run(exe, "--sources", sessionID))
          return { grants }
        }).pipe(
          Effect.timeout("2 seconds"),
          Effect.catch(error => Effect.succeed({ unavailable: storeFailureMessage(error) })),
        ))
        if ("unavailable" in access) throw Error(`Broski: conversation status unavailable: ${access.unavailable}`)
        if (!access.grants) throw Error("Broski: conversation status is only available in the adopted assistant conversation.")
        return
      }
      if (tool === "broski_handoff" || tool === "broski_send" || tool === "broski_models" ||
          tool === "broski_continue" || tool === "broski_ready") {
        const caller = await ctx.session.get({ sessionID }).catch(() => undefined)
        if (!caller || caller.parentID || caller.fork || caller.time.archived !== undefined)
          throw Error("Broski: management tools are unavailable to worker, forked or archived sessions. Use the adopted assistant.")
      }
      const current = await load()
      const policy = current === undefined ? known : current
      if (policy && sessionAdmin(tool) && await managedWorker(ctx, policy, sessionID).catch(() => true))
        throw Error("Broski: management and cross-session tools are unavailable to worker descendants. Return the result to your parent session; do not prompt other sessions.")
      const p = routing(policy)
      const input = event.input
      if (!p || tool !== "subagent" || typeof input !== "object" || !input || !("sessionID" in input) || typeof input.sessionID !== "string" || !input.sessionID) return
      if (await leadOf(ctx, sessionID, [p.id, ...p.projects.map(({ source }) => source)]) !== p.id) return
      const child = await ctx.session.get({ sessionID: input.sessionID })
      const ref = "model" in input && typeof input.model === "string" ? modelRef(input.model) : undefined
      const switching = ref && (child.model?.providerID !== ref.providerID || child.model.id !== ref.id || child.model.variant !== ref.variant)
      const endpoint = switching ? await Effect.runPromise(local()) : undefined
      if (child.parentID !== sessionID || child.fork !== undefined || child.time.archived !== undefined ||
        (switching && (!endpoint || await Effect.runPromise(executionAt(endpoint, child.id)) !== "idle")))
        throw Error("Broski: cannot switch a running or mismatched worker. Leave the existing turn alone.")
    })
    // A previous match may route a generic warning, never authorize a read.
    let lastMatch: string | undefined
    await ctx.tool.transform(editor => {
      const ready = Schema.Struct({ key: readinessKey })
      editor.add({
        name: "broski_ready",
        input: inputOf(ready),
        description: "As your last tool of this turn, confirm readiness for the agreed key of one approved next step. Never signal when blocked, finished, awaiting approval or uncertain. This records a signal only.",
        options: { codemode: false },
        execute: async input => ({ content: readyReceipt(Schema.decodeUnknownSync(ready)(input, strict).key) }),
      })
      editor.add({
        name: "broski_continue",
        input: inputOf(continuation),
        description: "Register one already approved step for a tracked lead by exact link. Use the key agreed with the lead for its final broski_ready call. Pass step: null to withdraw the pending step. Never register based on idleness alone.",
        options: { codemode: false, permission: "broski_continue" },
        execute: (input, call) => scheduleStep(exe, ctx, call, Schema.decodeUnknownSync(continuation)(input, strict)),
      })
      editor.add({
        name: "broski_send",
        input: inputOf(outgoing),
        description: "Send a message to one of the user's conversations, on any connected device: answer one that wrote to you, or start with its link. It doesn't assign tracked work; use broski_handoff for that.",
        options: { codemode: false, permission: "broski_message" },
        execute: (input, call) => sendMessage(exe,ctx,call, Schema.decodeUnknownSync(outgoing)(input, strict)),
      })
      editor.add({
        name: "broski_handoff",
        input: inputOf(handoff),
        description: "Send the tracked assignment directly to its lead once. Use the conversation link from the snapshot, copied exactly, and check delivery evidence separately.",
        options: { codemode: false, permission: "broski_handoff" },
        execute: (input, call) => send(exe,ctx,call, Schema.decodeUnknownSync(handoff)(input, strict)),
      })
    })
    await ctx.tool.transform(editor => {
      editor.add({
        name: "broski_projects",
        input: inputOf(statusRequest),
        description: "Read fresh status for the adopted assistant's permitted tracked conversations: all of them, or the ones you name. In a long list, the most urgent get full details and `others` counts the rest by status; name those to see them. `fresh: false` means time ran out and some rows come from the last check. Read-only; only available in the adopted assistant conversation.",
        options: { codemode: false },
        execute: async (input, call) => {
          const { conversations } = Schema.decodeUnknownSync(statusRequest)(input ?? {}, strict)
          const result = await Effect.runPromise(Effect.gen(function*() {
            const raw = yield* run(exe, "--sources", call.sessionID).pipe(
              Effect.map(value => ({ value })),
              Effect.catch(error => Effect.succeed({ unavailable: storeFailureMessage(error) })),
            )
            if ("unavailable" in raw) return raw
            const decoded = yield* Schema.decodeUnknownEffect(sources)(raw.value).pipe(
              Effect.map(grants => ({ grants })),
              Effect.catch(error => Effect.succeed({ invalid: storeFailureMessage(error) })),
            )
            if ("invalid" in decoded) return { unavailable: decoded.invalid }
            if (!decoded.grants) return { unavailable: notAdopted }
            const grants = decoded.grants
            const named = conversations?.map(name => matchConversation(name, grants))
            if (named?.some(({ status }) => status !== "match"))
              return { unavailable: "A name matches none or several of the tracked conversations. Copy their links exactly." }
            const chosen = named && new Set(named.flatMap(found => found.status === "match" ? [found.match.grant.source] : []))
            const snapshot = yield* refreshSnapshot(exe, call.sessionID, chosen ? grants.filter(({ source }) => chosen.has(source)) : grants, !!chosen)
            if ("reason" in snapshot) return { unavailable: snapshot.reason }
            try {
              return projectStatuses(snapshot.brief, withObserved(snapshot.latestGrants ?? grants, snapshot.observations), Date.now(), snapshot.complete, chosen)
            } catch {
              return { unavailable: "Malformed conversation status snapshot." }
            }
          }).pipe(
            Effect.timeout("20 seconds"),
            Effect.catch(() => Effect.succeed({ unavailable: "Conversation status timed out." })),
          ))
          return { content: JSON.stringify(result) }
        },
      })
    })
    await ctx.tool.transform(editor => {
      editor.add({
        name: "broski_models",
        input: inputOf(models),
        description: "Show or change the saved models for workers and project leads. Without input it only shows them. Change one only when the user asks. Only available in the adopted assistant conversation.",
        options: { codemode: false, permission: "broski_models" },
        execute: async (input, call) => {
          const wanted = Schema.decodeUnknownSync(models)(input ?? {}, strict)
          const owned = async () => {
            const current = await load()
            if (current === undefined) throw Error("Broski: the saved models can't be read right now. Try again.")
            if (current?.id !== call.sessionID) throw Error("Broski: models are only available in the adopted assistant conversation.")
            return current
          }
          const changes = (["worker", "coordinator"] as const).flatMap(role => wanted[role] === undefined ? [] : [{ role, model: wanted[role] }])
          let current = await owned()
          if (changes.length) {
            if (current.active === false)
              throw Error(`Broski: nothing was saved, because coordinator mode is off. The user can turn it on with: broski coordinator ${current.id} on`)
            for (const { role, model } of changes) {
              const problem = model !== null && await modelProblem(ctx, model)
              if (problem) throw Error(`Broski: nothing was saved. ${model} can't be the ${role} model on this machine: ${problem}.`)
            }
            await ctx.permission.assert({
              sessionID: call.sessionID, agent: call.agent, action: "broski_models", resources: changes.map(({ role }) => role),
              source: { type: "tool", messageID: call.messageID, id: call.id },
            })
            // The answer can take a while, and another conversation may be adopted by then.
            current = await owned()
            await Effect.runPromise(run(exe, "model", call.sessionID, "", undefined, changes.flatMap(({ role, model }) => [role, model ?? "off"])).pipe(
              Effect.mapError(error => Error(`Broski: nothing was saved. ${storeFailureMessage(error)}`)),
            ))
            // A change made at the same time shows up here. If this read fails, the save still counts.
            const after = await load()
            if (after?.id === call.sessionID) current = after
            else for (const { role, model } of changes) current = { ...current, [role]: model }
          }
          return { content: JSON.stringify({
            worker: current.worker, coordinator: current.coordinator,
            ...changes.some(({ role, model }) => role === "worker" && model) ? { note: "Checked on this machine only. Other devices check the worker model when a worker starts there, and refuse if they don't have it." } : {},
          }) }
        },
      })
    })
    // A local lead going idle can leave evidence without waking its owner.
    await ctx.session.hook("experimental.idle", async event => {
      const observe = Effect.gen(function*() {
        const route = yield* lookup(exe,event.sessionID)
        if (!route) return
        const endpoint = yield* local()
        if (!endpoint || !(yield* root(endpoint,route.home))) return
        const grants = yield* Schema.decodeUnknownEffect(sources)(yield* run(exe,"--sources",route.home))
        const grant = grants?.find(g => g.revision === route.revision && !g.owner && g.source === event.sessionID)
        if (!grant) return
        const update = yield* inspect(endpoint,route.home,grant)
        if ("latest" in update && "deliveries" in update && !update.latest && !update.cancel) {
          const observed = update.action || update.deliveries.some(delivery => delivery.state === "observed" &&
            (grant.receipts ?? []).some(receipt => receipt.kind === "handoff" && receipt.id === delivery.id))
          if (observed) yield* run(exe,"--observe",route.home,JSON.stringify([update]))
        }
      })
      await Effect.runPromise(observe.pipe(Effect.timeout("2 seconds"),Effect.catch(() => Effect.void)))
    })
    await ctx.session.hook("experimental.step", async event => {
      const follow = Effect.gen(function*() {
        const grants = yield* Schema.decodeUnknownEffect(sources)(yield* run(exe, "--sources", event.sessionID))
        if (!grants?.some(g => g.follow)) return
        const endpoint = yield* local()
        if (!endpoint || !(yield* root(endpoint, event.sessionID))) return
        const fresh = yield* refresh(exe,event.sessionID,grants)
        if (!fresh || fresh === hold) return
        const notes = yield* run(exe,"--follow",event.sessionID)
        if (notes) event.messages.push({
          text: `Automated Broski follow-up for coordinator only. No owner alert or retry. Check the current snapshot: ${notes}`,
          metadata: { broski: { followUp: true } },
        })
      })
      await Effect.runPromise(follow.pipe(Effect.timeout("20 seconds"), Effect.catch(() => Effect.void)))
    })
    const snapshot = Effect.fnUntraced(function*(id: string) {
      const grants = yield* Schema.decodeUnknownEffect(sources)(yield* run(exe, "--sources", id))
      if (!grants) {
        if (lastMatch === id) lastMatch = undefined
        return
      }
      lastMatch = id
      return yield* refresh(exe, id, grants)
    })
    await ctx.session.hook("context", async event => {
      const caller = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
      const worker = !!caller?.parentID
      const text = worker ? undefined : await Effect.runPromise(snapshot(event.sessionID).pipe(
        Effect.timeout("20 seconds"),
        Effect.catch(() => Effect.succeed(lastMatch === event.sessionID ? hold : undefined)),
      ))
      if (worker || !text) delete event.tools.broski_projects
      if (worker || !text || text === hold) delete event.tools.broski_handoff
      if (worker || !text) delete event.tools.broski_send
      if (worker || !text) delete event.tools.broski_models
      if (text) delete event.tools.broski_message
      const current = await load()
      const policy = current === undefined ? known : current
      if (worker || !text || text === hold || !current?.active || current.id !== event.sessionID) delete event.tools.broski_continue
      if (worker || text || !caller || caller.fork || caller.time.archived !== undefined) delete event.tools.broski_ready
      const guidance = !worker && !text && await Effect.runPromise(
        lead(exe, event.sessionID).pipe(
          Effect.timeout("4 seconds"), Effect.catch(() => Effect.succeed(undefined)),
        ),
      )
      if (worker && policy && await managedWorker(ctx, policy, event.sessionID).catch(() => true)) {
        for (const name of Object.keys(event.tools)) if (sessionAdmin(name)) delete event.tools[name]
      }
      const instruction = text || guidance
      if (instruction) event.system.push({ type: "text", text: instruction })
      const taken = text && [...new Set(runtime.taken?.values())].join(", ")
      if (taken) event.system.push({ type: "text",
        text: `Broski: another assistant, on ${taken}, gets the messages from at least one device instead of you. Tell your owner once. If you should get them, they can run broski adopt ${event.sessionID} on this machine.` })
    })
    const dispose = await device(ctx, () => runtime.monitor?.collect?.(), async () => {
      const current = await load()
      const p = current === undefined ? known : current
      return p ? workersOf(p, [p.id, ...p.projects.map(({ source }) => source)]) : undefined
    })
    const stop = subscribe(exe, devices)
    const lifecycle = new AbortController()
    // Events only request a check. The service's current session record is authoritative.
    const watch = async (signal: AbortSignal) => {
      let retry = 0
      while (!signal.aborted) {
        try {
          const events = ctx.event.subscribe({
            types: ["session.archived", "session.unarchived", "session.moved",
              "session.idle", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"], signal,
          })
          // A lifecycle event may have been lost while the stream was down.
          if (retry) for (const project of (await load())?.projects ?? [])
            runtime.monitor?.localChange?.(project.source)
          for await (const event of events) {
            retry = 0
            runtime.monitor?.localChange?.(event.data.sessionID, event.type === "session.idle" || event.type.startsWith("session.execution."))
          }
        } catch { /* Reconnect unless the plugin was disposed. */ }
        await delay(Math.min(30000, 1000 * 2 ** retry++), undefined, { signal }).catch(() => {})
      }
    }
    if (ctx.event) void watch(lifecycle.signal)
    return async () => {
      lifecycle.abort()
      stop()
      await dispose()
    }
  },
})
