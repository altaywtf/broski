import { choice, expect, host, test } from "@anomaly/tear/mbt"
import { Effect, Schema } from "effect"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { dirname } from "node:path"
import { createInterface } from "node:readline"

const report = Schema.Struct({
  requests: Schema.Number, accepted: Schema.Number, pending: Schema.Number, confirmed: Schema.Boolean,
})
const parse = Schema.decodeUnknownSync(Schema.fromJsonString(report))
type Report = typeof report.Type
type Action = "send" | "restart" | "correct" | "confirm" | "lost"
type History = { sent: boolean; connected: boolean; corrected: boolean; accepted: boolean; confirmed: boolean; last: string }

async function open() {
  const path = Schema.decodeUnknownSync(Schema.String)
  const child = spawn(path(process.env.LAB), ["reply-host"], {
    cwd: dirname(path(process.env.BROSKI)), env: {}, stdio: ["pipe", "pipe", "inherit"],
  })
  const exit = once(child, "close")
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const read = () => Effect.runPromise(Effect.promise(() => lines.next()).pipe(Effect.timeout("5 seconds")))
  if ((await read()).value !== "ready") throw new Error("reply fixture startup")
  return { child, exit, read, seen: { requests: 0, accepted: 0, pending: 0, confirmed: false } }
}

const receiver = host<Awaited<ReturnType<typeof open>>, Action, null, Report>({
  open,
  async act(app, op, ctx) {
    app.child.stdin.write((op === "restart" && ctx.bug === "retry-held" ? "unsafe" : op) + "\n")
    app.seen = parse((await app.read()).value)
    return null
  },
  observe: app => app.seen,
  async close(app) {
    app.child.stdin.end()
    if ((await app.exit)[0] !== 0) throw new Error("reply fixture exit")
  },
})

export default test<Action, History, { receiver: typeof receiver }>({
  id: "replies", bug: "retry-held", maxSteps: 10, hosts: { receiver },
  state: () => ({ sent: false, connected: false, corrected: false, accepted: false, confirmed: false, last: "" }),
  cover: { restart: 0, correct: 0, lost: 0, confirm: 0 },
  choices({ state }) {
    const actions: Action[] = ["send", "send", "restart"]
    if (!state.corrected) actions.push("correct")
    if (state.sent && !state.accepted) actions.push("confirm", "lost")
    return actions.map(a => choice(a))
  },
  act({ state, hosts }, op) {
    if (op === "send" && !state.sent && !state.corrected) state.sent = state.connected = true
    if (op === "correct") state.corrected = true
    if (op === "restart") state.connected = false
    if (op === "lost" || op === "confirm") {
      state.accepted = true
      state.confirmed = op === "confirm" && state.connected
    }
    state.last = op
    hosts.receiver.send(op)
  },
  check(w) {
    const { sent, accepted, confirmed, last } = w.state
    if (last) w.collect(last)
    expect(w.snapshots.receiver, "one-complete-reply").toEqual({
      requests: Number(sent), pending: Number(sent && !accepted), accepted: Number(accepted), confirmed,
    })
  },
})
