import { Effect, Schema } from "effect"
import { messageID, read, type Target } from "./access"

export const readinessKey = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/))
export const readyReceipt = (key: string) => `Ready for ${key}. This signal grants no permission.`

const history = Schema.Struct({
  cursor: Schema.optional(Schema.Struct({ next: Schema.optional(Schema.NullOr(Schema.String)) })),
  data: Schema.Array(Schema.Struct({
  id: messageID, type: Schema.String, outcome: Schema.optional(Schema.String),
  finish: Schema.optional(Schema.String), error: Schema.optional(Schema.Unknown),
  time: Schema.Struct({ created: Schema.Int, completed: Schema.optional(Schema.Int) }),
  content: Schema.optional(Schema.Array(Schema.Struct({
    type: Schema.String, name: Schema.optional(Schema.String), state: Schema.optional(Schema.Unknown),
  }))),
})) })
const marker = Schema.Struct({
  status: Schema.Literal("completed"), input: Schema.Struct({ key: readinessKey }),
  content: Schema.Tuple([Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })]),
})

// Inspect only the current uninterrupted turn. Never search past a newer input
// or an idle boundary for an older successful tool call.
export function readyReply(raw: unknown, key: string, prior?: { anchor: string, advance: boolean }) {
  const { data } = Schema.decodeUnknownSync(history)(raw)
  if (prior?.advance && !prior.anchor) {
    const latest = data[0]
    if (latest?.type === "assistant" && !latest.error && latest.finish !== "stop") return latest.id
    return
  }
  const idle = data[0]?.type === "idle"
  if (idle && (data[0].outcome !== "succeeded" || data[0].error !== undefined)) return
  const reply = data[idle ? 1 : 0]
  if (reply?.type !== "assistant" || reply.finish !== "stop" || !reply.time.completed || reply.error !== undefined) return
  if (prior && !prior.advance && prior.anchor !== reply.id) return
  let found = false
  for (const message of data.slice(idle ? 1 : 0)) {
    if (message.type !== "assistant" || message.error !== undefined || !message.time.completed ||
        !message.content || (message !== reply && message.finish !== "tool-calls")) return
    if (!found) {
      const tools = message.content.filter(part => part.type === "tool")
      if (tools.length) {
        const tool = tools[0]
        if (tools.length !== 1 || tool.name !== "broski_ready" || !Schema.is(marker)(tool.state) ||
            tool.state.input.key !== key || tool.state.content[0].text !== readyReceipt(key)) return
        found = true
      }
    }
    // Registration can catch the final reply while it is streaming. Its
    // readiness tool is in the preceding assistant message of the same turn.
    if (found && (!prior?.advance || prior.anchor === reply.id || message.id === prior.anchor)) return reply.id
    if (prior?.advance && message.id === prior.anchor && message !== reply) return
  }
}

export async function readiness(endpoint: Target, source: string, key: string,
  prior?: { anchor: string, advance: boolean }, signal?: AbortSignal) {
  const data: (typeof history.Type.data[number])[] = []
  let query = "order=desc"
  for (let index = 0; index < 20; index++) {
    const raw = await Effect.runPromise(read(endpoint, `session/${source}/message?${query}&limit=50`), { signal })
    const page = Schema.decodeUnknownSync(history)(raw)
    data.push(...page.data)
    const next = page.cursor?.next
    if (!prior?.advance || !prior.anchor || !next || !page.data.length ||
        page.data.some((m, i) => m.id === prior.anchor || (m.type !== "assistant" && (index || i || m.type !== "idle"))))
      return readyReply({ data }, key, prior)
    if (next.length > 4096) return
    query = `cursor=${encodeURIComponent(next)}`
  }
}
