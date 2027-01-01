// @ts-check
// The part of Broski that every device runs. It imports nothing but Node, so
// OpenCode can load it straight from the repository, without the CLI or store.

import { hostname } from "node:os"
import { setTimeout as delay } from "node:timers/promises"

/** @typedef {import("@opencode/plugin").Plugin.Context} Context */

const text = /** @type {const} */ ({ type: "string" })
/** What the assistant's machine calls on each device. */
export const mailbox = /** @type {const} */ ({
  id: "broski",
  methods: {
    collect: {
      input: { type: "object", properties: { assistant: text }, required: ["assistant"] },
      output: { type: "object", properties: { messages: { type: "array" } }, required: ["messages"] },
    },
    delivered: {
      input: { type: "object", properties: { keys: { type: "array", items: text } }, required: ["keys"] },
      output: { type: "object" },
    },
  },
  events: { message: { schema: { type: "object" } } },
})

const input = /** @type {const} */ ({
  type: "object", additionalProperties: false, required: ["message"],
  properties: {
    message: { type: "string", minLength: 1, maxLength: 32768 },
    urgent: { type: "boolean", description: "Interrupt what the assistant is doing. Only when waiting would cause harm." },
  },
})
/** @param {string} name */
const describe = name => `Send a message to ${name}, the user's personal assistant (also called Broski). ${name} works in its own conversation, possibly on another machine. It follows the user's other conversations and machines, can pass work on, and can answer you here.

Use this when:
- the user asks you to tell or ask ${name} or Broski something
- you need something that another conversation or machine owns

Don't use it for progress updates or thanks. Don't ask it about the user either: when you need to know what they want, like or decide, ask them here.

Write in your own words and include the details: ${name} may not have read this conversation.`

/**
 * @param {Context} ctx
 * @param {() => void} [sent] Called for each new message, besides the event.
 */
export async function device(ctx, sent = () => {}) {
  const rpc = await ctx.rpc.register(mailbox, {
    async collect(request) {
      const { assistant } = /** @type {{ assistant: string }} */ (request)
      // An assistant that has collected here can be written to from now on.
      if (await ctx.storage.get("assistant") !== assistant) await ctx.storage.set("assistant", assistant)
      const { entries } = await ctx.storage.scan({ prefix: "outbox/", limit: 20 })
      return { messages: entries.map(({ key, value }) => ({ .../** @type {object} */ (value), key })) }
    },
    async delivered(request) {
      const { keys } = /** @type {{ keys: string[] }} */ (request)
      for (const key of keys) if (key.startsWith("outbox/")) await ctx.storage.remove(key)
      return {}
    },
  })
  const assistant = async () => {
    const name = await ctx.storage.get("assistant")
    return typeof name === "string" ? name : undefined
  }
  await ctx.tool.transform(editor => editor.add({
    name: "broski_message", input, description: describe("the assistant"),
    options: { codemode: false, permission: "broski_message" },
    async execute(request, call) {
      const { message, urgent = false } = /** @type {{ message: string, urgent?: boolean }} */ (request)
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
        id: `${call.messageID}_${call.id.replace(/[^A-Za-z0-9]/g, "")}`, text: message, urgent,
        session: session.id, title: session.title ?? "", created: session.time.created, host: hostname(),
      })
      sent()
      await rpc.events.emit("message", {})
      for (let i = 0; i < 20 && !call.signal.aborted; i++) {
        if (await ctx.storage.get(key) === undefined) return { content: `Delivered to ${await assistant()}. Any answer arrives here as a message.` }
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
  // Lets a connected assistant introduce itself as soon as the plugin is installed.
  await rpc.events.emit("message", {})
  return () => rpc.dispose()
}

export default { id: "broski", setup: (/** @type {Context} */ ctx) => device(ctx) }
