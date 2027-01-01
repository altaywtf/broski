// The part of Broski that every device runs. It imports nothing but Node, so
// OpenCode can load it straight from the repository, without the CLI or store.

import type { Plugin } from "@opencode/plugin"
import { hostname } from "node:os"
import { setTimeout as delay } from "node:timers/promises"

type Owner = { adopted: number, host: string }
/** The model for new workers, if one is set, and the conversations whose workers get it. */
export type Workers = { model?: string, leads: readonly string[] }

const text = { type: "string" } as const
/** The text of a message, in either direction. */
export const body = { type: "string", minLength: 1, maxLength: 32768 } as const
/** What the assistant's machine calls on each device. */
export const mailbox = {
  id: "broski",
  methods: {
    collect: {
      input: { type: "object", properties: {
        assistant: text, adopted: { type: "number" }, host: text,
        workers: { type: "object", properties: { model: text, leads: { type: "array", items: text } }, required: ["leads"] },
      }, required: ["assistant"] },
      // `taken` names the machine whose assistant owns this device and gets the messages instead.
      output: { type: "object", properties: { messages: { type: "array" }, taken: text }, required: ["messages"] },
    },
    delivered: {
      input: { type: "object", properties: { keys: { type: "array", items: text } }, required: ["keys"] },
      output: { type: "object" },
    },
    /** Keeps a note for a conversation here until it next works. Starting a turn would make it write something. */
    note: {
      input: { type: "object", properties: { session: text, id: text, text }, required: ["session", "id", "text"] },
      output: { type: "object" },
    },
  },
  events: { message: { schema: { type: "object" } } },
} as const

const input = {
  type: "object", additionalProperties: false, required: ["message", "wake"],
  properties: {
    message: body,
    wake: { type: "boolean", description: "True if the assistant must answer or act. False if it's only good to know: it then reads this the next time it works." },
    urgent: { type: "boolean", description: "Interrupt what the assistant is doing. Only when waiting would cause harm." },
  },
} as const
const describe = (name: string) => `Send a message to ${name}, the user's personal assistant (also called Broski). ${name} works in its own conversation, possibly on another machine. It follows the user's other conversations and machines, can pass work on, and can answer you here.

Use this when:
- the user asks you to tell or ask ${name} or Broski something
- you need something that another conversation or machine owns

Don't use it for progress updates or thanks. Don't ask it about the user either: when you need to know what they want, like or decide, ask them here.

Write in your own words and include the details: ${name} may not have read this conversation.`

/** Which of `leads` a conversation is, or works for at any depth. */
export const leadOf = async (ctx: Plugin.Context, id: string, leads: readonly string[]) => {
  for (let depth = 0; depth < 32; depth++) {
    if (leads.includes(id)) return id
    const session = await ctx.session.get({ sessionID: id })
    if (!session.parentID || session.fork || session.time.archived !== undefined) return
    id = session.parentID
  }
  throw Error("Broski: cannot establish worker ancestry.")
}

/** Why this machine can't run a model, or nothing if it can. */
export const modelProblem = async (ctx: Plugin.Context, model: string) => {
  const [, provider, id, variant] = /^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/.exec(model) ?? []
  if (!provider) return "it isn't written as provider/model or provider/model#variant"
  const found = (await ctx.model.list()).data.find(info => info.providerID === provider && info.id === id)
  if (!found) return "no connected provider offers it"
  if (variant && !found.variants.some(known => known.id === variant))
    return `it has no variant "${variant}", only ${found.variants.map(known => known.id).join(", ") || "the default"}`
}

/** `sent` is called whenever the event is. `own` reads this machine's store, where there is one. */
export async function device(ctx: Plugin.Context, sent = () => {}, own = async (): Promise<Workers | undefined> => undefined) {
  const rpc = await ctx.rpc.register(mailbox, {
    async collect(request) {
      // v0.4.0 sends neither time nor host, so any later adoption wins over it.
      const { assistant, adopted = 0, host = "", workers = { leads: [] } } = request as { assistant: string, workers?: Workers } & Partial<Owner>
      const owner = await ctx.storage.get("owner") as Owner | undefined
      // The same time on another host is a copied store. The machine that was here first keeps the device.
      const copied = owner?.adopted === adopted && owner.host && host && owner.host !== host
      if (owner && (owner.adopted > adopted || copied)) return { messages: [], taken: owner.host }
      if (owner?.adopted !== adopted || (host && owner.host !== host)) await ctx.storage.set("owner", { adopted, host })
      // An assistant that has collected here can be written to from now on.
      if (await ctx.storage.get("assistant") !== assistant) await ctx.storage.set("assistant", assistant)
      // Kept for when that machine can't be reached.
      if (JSON.stringify(await ctx.storage.get("workers")) !== JSON.stringify(workers)) await ctx.storage.set("workers", workers)
      const { entries } = await ctx.storage.scan({ prefix: "outbox/", limit: 20 })
      return { messages: entries.map(({ key, value }) => ({ ...value as object, key })) }
    },
    async delivered(request) {
      const { keys } = request as { keys: string[] }
      for (const key of keys) if (key.startsWith("outbox/")) await ctx.storage.remove(key)
      return {}
    },
    async note(request) {
      const { session, id, text } = request as { session: string, id: string, text: string }
      // One that was already read can come again after a lost response.
      const known = await Promise.all(["note", "noted"].map(kind => ctx.storage.get(`${kind}/${session}/${id}`)))
      if (known.every(value => value === undefined)) await ctx.storage.set(`note/${session}/${id}`, { text, at: Date.now() })
      return {}
    },
  })
  // Right after an update, a device with an assistant can't tell a lead from any other conversation until it is told.
  const told = async () => {
    const saved = () => ctx.storage.get("workers") as Promise<Workers | undefined>
    if (await saved() || !await ctx.storage.get("assistant")) return saved()
    sent()
    await rpc.events.emit("message", {})
    for (let i = 0; i < 12; i++) {
      await delay(250)
      const workers = await saved()
      if (workers) return workers
    }
    throw Error("Broski: this device doesn't know yet which model new workers use, because the assistant's machine hasn't connected since the last update. No worker was started. Tell the user to check that machine, then try again. A model that the user named still works.")
  }
  await ctx.tool.hook("execute.before", async event => {
    if (event.tool !== "subagent" || typeof event.input !== "object" || !event.input) return
    const input = event.input as { model?: unknown, sessionID?: unknown }
    // A named model wins, and a follow-up keeps the worker's own.
    if (input.model || input.sessionID) return
    const here = await own()
    for (const workers of [here, here ? await ctx.storage.get("workers") as Workers | undefined : await told()]) {
      if (!workers?.model || !await leadOf(ctx, event.sessionID, workers.leads)) continue
      const { model } = workers
      // OpenCode would refuse it too, but the caller never named this model and might just pick another.
      if (await modelProblem(ctx, model))
        throw Error(`Broski: new workers use ${model}, which isn't available on ${hostname().split(".")[0]}. No worker was started, and don't choose another model yourself. Tell the user to connect its provider in OpenCode there, or to set another one on the assistant's machine with: broski model SESSION worker PROVIDER/MODEL`)
      event.input = { ...input, model }
      return
    }
  })
  const assistant = async () => {
    const name = await ctx.storage.get("assistant")
    return typeof name === "string" ? name : undefined
  }
  await ctx.tool.transform(editor => editor.add({
    name: "broski_message", input, description: describe("the assistant"),
    options: { codemode: false, permission: "broski_message" },
    async execute(request, call) {
      const { message, urgent = false, wake } = request as { message: string, urgent?: boolean, wake?: boolean }
      // A question that wakes nobody would never be answered, so there is no default.
      if (wake === undefined) throw Error("Broski: set wake to true if the assistant must answer or act, or to false if it's only good to know. Nothing was sent.")
      const session = await ctx.session.get({ sessionID: call.sessionID })
      if (session.parentID) throw Error("Broski: a subagent can't message the assistant. Return this to your parent conversation.")
      const name = await assistant()
      if (!name) throw Error("Broski: no assistant has connected to this device. Nothing was sent.")
      await ctx.permission.assert({
        sessionID: call.sessionID, agent: call.agent, action: "broski_message", resources: ["assistant"],
        source: { type: "tool", messageID: call.messageID, id: call.id },
      })
      // The ID stays with the message, so OpenCode accepts it once however often it is delivered.
      const key = `outbox/${Date.now()}-${call.messageID}-${call.id}`
      await ctx.storage.set(key, {
        id: `${call.messageID}_${call.id.replace(/[^A-Za-z0-9]/g, "")}`, text: message, urgent, wake: wake || urgent,
        session: session.id, title: session.title ?? "", created: session.time.created, host: hostname(),
      })
      sent()
      await rpc.events.emit("message", {})
      for (let i = 0; i < 20 && !call.signal.aborted; i++) {
        if (await ctx.storage.get(key) === undefined) return { content: wake || urgent
          ? `Delivered to ${await assistant()}. Any answer arrives here as a message.`
          : `Delivered to ${await assistant()}, to read the next time it works.` }
        await delay(250)
      }
      return { content: `Saved for ${name}, whose machine hasn't picked it up yet. It is delivered when that machine is reachable. Don't send it again. Any answer arrives here as a message.` }
    },
  }))
  await ctx.session.hook("context", async event => {
    const tool = event.tools.broski_message
    if (!tool) return
    const name = await assistant().catch(() => undefined)
    const session = name && await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
    if (!name || !session || session.parentID) delete event.tools.broski_message
    else tool.description = describe(name)
  })
  await ctx.session.hook("experimental.step", async event => {
    const saved = async (kind: string) => (await ctx.storage.scan({ prefix: `${kind}/${event.sessionID}/`, limit: 50 })).entries
    try {
      const notes = (await saved("note")).map(({ key, value }) => ({ key, ...value as { text: string, at: number } }))
      for (const { key, text } of notes.sort((a, b) => a.at - b.at)) {
        await ctx.storage.set(key.replace("note/", "noted/"), Date.now())
        await ctx.storage.remove(key)
        event.messages.push({ text, metadata: { broski: { note: true } } })
      }
      if (notes.length) for (const { key, value } of await saved("noted"))
        if (Date.now() - Number(value) > 86_400_000) await ctx.storage.remove(key)
    } catch { /* The rest waits for the next step. */ }
  })
  // Lets a connected assistant introduce itself as soon as the plugin is installed.
  await rpc.events.emit("message", {})
  sent()
  return () => rpc.dispose()
}

export default { id: "broski", setup: (ctx: Plugin.Context) => device(ctx) }
