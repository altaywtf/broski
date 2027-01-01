import type { Plugin } from "@opencode/plugin"
import { Effect, Schema } from "effect"
import { projectStatuses } from "./status"
import { withObserved } from "./links"
import { device } from "./device"
import { type Policy, run, policy, sources, local, runtime } from "./access"
import { outgoing, sendMessage } from "./messages"
import { deviceOptions, subscribe } from "./monitor"
import { handoff, lead, send } from "./handoff"
import { executionAt, hold, inspect, refresh, refreshSnapshot } from "./refresh"
import { lookup, notAdopted, resolveOwner, root, storeFailureMessage } from "./tracked"

const routing = (p?: Policy | null) => p && p.active !== false && (p.worker || p.coordinator) ? p : undefined
const managed = (p: Policy, id: string) => p.projects.find(project => project.source === id)
const isOwner = async (p: Policy, id: string) => Effect.runPromise(Effect.gen(function*() {
  const endpoint = yield* local()
  if (!endpoint || !(yield* root(endpoint, p.id))) return false
  const project = managed(p,id)
  return p.id === id || !!(project && (yield* resolveOwner(endpoint, project)))
}).pipe(Effect.timeout("2 seconds"), Effect.catch(() => Effect.succeed(false))))

const callerRoot = async (ctx: Plugin.Context, p: Policy, id: string) => {
  for (let depth = 0; depth < 32; depth++) {
    if (id === p.id || managed(p,id)) return id
    const session = await ctx.session.get({ sessionID: id })
    if (!session.parentID || session.fork || session.time.archived !== undefined) return
    id = session.parentID
  }
  throw Error("Broski: cannot establish worker ancestry.")
}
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
      if (tool === "broski_handoff" || tool === "broski_send") {
        const caller = await ctx.session.get({ sessionID }).catch(() => undefined)
        if (!caller || caller.parentID || caller.fork || caller.time.archived !== undefined)
          throw Error("Broski: management tools are unavailable to worker, forked or archived sessions. Use the adopted assistant.")
      }
      const current = await load()
      const policy = current === undefined ? known : current
      if (policy && sessionAdmin(tool) && await managedWorker(ctx, policy, sessionID).catch(() => true))
        throw Error("Broski: management and cross-session tools are unavailable to worker descendants. Return the result to your parent session; do not prompt other sessions.")
      const p = routing(policy)
      if (p && tool === "subagent") {
        const parent = await callerRoot(ctx,p,sessionID)
        if (parent === p.id) {
          if (!current || !await isOwner(p,parent) || event.info?.name !== tool || !event.input || typeof event.input !== "object")
            throw Error("Broski: worker route unavailable.")
          const input = event.input
          const explicit = "model" in input && input.model
          const resume = "sessionID" in input && typeof input.sessionID === "string" && input.sessionID
          // A follow-up keeps the existing worker's saved model unless the caller explicitly requests one.
          const model = explicit || (resume ? undefined : p.worker)
          if (model !== undefined && (typeof model !== "string" || !modelRef(model)))
            throw Error("Broski: configure a worker model before delegating.")
          if (resume) {
            const child = await ctx.session.get({ sessionID: resume })
            if (child.id !== resume || child.parentID !== sessionID || child.fork !== undefined || child.time.archived !== undefined)
              throw Error("Broski: cannot switch a running or mismatched worker. Leave the existing turn alone.")
            if (model !== undefined) {
              const ref = modelRef(model)!
              const switching = child.model?.providerID !== ref.providerID || child.model.id !== ref.id || child.model.variant !== ref.variant
              if (switching) {
                const endpoint = await Effect.runPromise(local())
                if (!endpoint || await Effect.runPromise(executionAt(endpoint, child.id)) !== "idle")
                  throw Error("Broski: cannot switch a running or mismatched worker. Leave the existing turn alone.")
              }
            }
          }
          event.input = model === undefined ? input : { ...input, model }
        }
      }
    })
    // A previous match may route a generic warning, never authorize a read.
    let lastMatch: string | undefined
    await ctx.tool.transform(editor => {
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
        input: { type: "object", properties: {}, additionalProperties: false },
        description: "Read fresh status for the adopted assistant's permitted tracked conversations. Read-only; only available in the adopted assistant conversation.",
        options: { codemode: false },
        execute: async (_input, call) => {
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
            const snapshot = yield* refreshSnapshot(exe, call.sessionID, decoded.grants)
            if ("reason" in snapshot) return { unavailable: snapshot.reason }
            try {
              return projectStatuses(snapshot.brief, withObserved(snapshot.latestGrants ?? decoded.grants, snapshot.observations), Date.now())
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
        if ("latest" in update && "deliveries" in update && update.latest === (grant.acknowledged ?? "") && !update.cancel) {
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
        if (notes) event.messages.push({text:`Automated Broski follow-up for coordinator only. No owner alert or retry. Check the current snapshot: ${notes}`})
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
      if (text) delete event.tools.broski_message
      const current = await load()
      const policy = current === undefined ? known : current
      const guidance = !worker && !text && await Effect.runPromise(
        lead(exe, event.sessionID, event.tools.subagent ? policy?.worker ?? undefined : undefined).pipe(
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
    const dispose = await device(ctx, () => runtime.monitor?.collect?.())
    const stop = subscribe(exe, devices)
    return async () => {
      stop()
      await dispose()
    }
  },
})
