import { choice, expect, host, test } from "@anomaly/tear/mbt"
import { Schema } from "effect"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { dirname } from "node:path"
import { createInterface } from "node:readline"

type Action = { op: "receive" | "during" | "after" | "lost" | "empty" | "restart" }
type History = { committed: number[], pending: number[], serial: number, next: number }
const reply = Schema.Struct({
  offset: Schema.Number, offered: Schema.Array(Schema.Number), work: Schema.Array(Schema.Tuple([Schema.Number])),
})
const parse = Schema.decodeUnknownSync(Schema.fromJsonString(reply))
const decode = Schema.decodeUnknownSync(reply)

async function open() {
  const lab = Schema.decodeUnknownSync(Schema.String)(process.env.LAB)
  const cwd = dirname(Schema.decodeUnknownSync(Schema.String)(process.env.BROSKI))
  const child = spawn(lab, ["poll-host"], { cwd, env: { PATH: process.env.PATH }, stdio: ["pipe", "pipe", "inherit"] })
  const exit = once(child, "close")
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  if ((await lines.next()).value !== "ready") {
    child.stdin.end()
    await exit
    throw new Error("poll fixture startup")
  }
  return { child, lines, exit, work: new Array<number>() }
}

const bot = host<Awaited<ReturnType<typeof open>>, Action, ReturnType<typeof decode>, number[]>({
  open,
  async act(lab, { op }, ctx) {
    lab.child.stdin.write(JSON.stringify({ op, drop: ctx.bug === "lose-work" }) + "\n")
    const result = parse((await lab.lines.next()).value)
    lab.work = result.work.map(([id]) => id)
    return result
  },
  observe: lab => lab.work,
  async close(lab) {
    lab.child.stdin.end()
    if ((await lab.exit)[0] !== 0) throw new Error("poll fixture exit")
  },
})

export default test<Action, History, { bot: typeof bot }>({
  id: "poll", bug: "lose-work", maxSteps: 10, hosts: { bot },
  state: () => ({ committed: [], pending: [], serial: 0, next: 0 }),
  choices() {
    const ops: Action["op"][] = ["receive", "during", "after", "lost", "empty", "restart"]
    return ops.map(op => choice<Action>({ op }))
  },
  act(w, a) { w.hosts.bot.send(a) },
  reply({ state }, { action: { op } }, raw) {
    const result = decode(raw)
    const offset = op === "restart" ? 0 : state.next
    expect(result.offset, "fresh-offset").toEqual(offset)
    state.next = 0
    if (op === "restart") return
    if (op !== "empty") state.pending.push(++state.serial, ++state.serial)
    state.pending = state.pending.filter(id => id >= offset)
    const prefix = op === "lost" ? [] : state.pending.slice(0, 3)
    expect([...result.offered], "pending-prefix").toEqual(prefix)
    if (op === "during" || !prefix.length) return
    state.committed = Array.from(new Set([...state.committed, ...prefix]))
    if (op !== "after") state.next = Math.max(...prefix) + 1
  },
  check(w) { expect(w.snapshots.bot, "durable-private-work").toEqual([...w.state.committed]) },
})
