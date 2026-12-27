import { choice, expect, host, test } from "@anomaly/tear/mbt"
import { Effect, Schema } from "effect"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"

const frame = Schema.fromJsonString(Schema.Struct({
  kind: Schema.String, id: Schema.Number, text: Schema.String,
}))
const decode = Schema.decodeUnknownSync(frame, { onExcessProperty: "error" })
type Frame = ReturnType<typeof decode>
type Action = { op: "deliver" | "restart" | "complete" }
const message = { kind: "message", id: 1, text: "fast" }
const request = { ...message, kind: "request" }

function start(cwd: string) {
  const binary = Schema.decodeUnknownSync(Schema.String)(process.env.BROSKI)
  const child = spawn(binary, [], { cwd, env: { HOME: cwd }, stdio: ["pipe", "pipe", "inherit"] })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const exit = once(child, "exit")
  return {
    async send(input: object) {
      child.stdin.write(JSON.stringify(input) + "\n")
      const line = await Effect.runPromise(Effect.promise(() => lines.next()).pipe(Effect.timeout("3 seconds")))
      if (line.done) throw new Error("unexpected EOF")
      return decode(line.value)
    },
    async kill() {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
      const [, signal] = await exit
      if (signal !== "SIGKILL") throw new Error("unexpected process exit")
    },
  }
}

function callWorker(root: string, input: Frame) {
  const cwd = mkdtempSync(join(root, "worker-"))
  const python = Schema.decodeUnknownSync(Schema.String)(process.env.PYTHON)
  const script = Schema.decodeUnknownSync(Schema.String)(process.env.WORKER)
  const worker = spawnSync(python, ["-I", script, "fast"], {
    cwd, env: { HOME: cwd }, input: JSON.stringify(input) + "\n",
    encoding: "utf8", timeout: 3000,
  })
  if (worker.status !== 0) throw worker.error ?? new Error(worker.stderr)
  return decode(worker.stdout.trim().split("\n")[1])
}

type App = { root: string; process: ReturnType<typeof start>; completion?: Frame }
const broski = host<App, Action, Frame, Frame[]>({
  open() {
    const root = mkdtempSync(join(tmpdir(), "broski-trial-"))
    return { root, process: start(root) }
  },
  async act(app, action, ctx) {
    if (action.op === "restart") {
      await app.process.kill()
      if (ctx.bug === "drop-receipt") {
        const python = Schema.decodeUnknownSync(Schema.String)(process.env.PYTHON)
        const fault = spawnSync(python, ["-I", join(import.meta.dir, "drop.py")], {
          cwd: app.root, env: { HOME: app.root }, encoding: "utf8", timeout: 3000,
        })
        if (fault.status !== 0) throw fault.error ?? new Error(fault.stderr)
      }
      app.process = start(app.root)
      return app.process.send({ kind: "receipt", id: 0 })
    }
    const input = action.op === "deliver" ? message : app.completion
    if (!input) throw new Error("no recorded completion")
    const output = await app.process.send(input)
    if (output.kind === "request") app.completion = callWorker(app.root, output)
    return output
  },
  observe({ root }) {
    return readdirSync(root).filter(name => name.startsWith("worker-"))
      .map(name => decode(readFileSync(join(root, name, "requests"), "utf8")))
  },
  async close(app) {
    try { await app.process.kill() }
    finally { rmSync(app.root, { recursive: true, force: true }) }
  },
})

type History = { delivered: boolean; restarted: boolean; completed: boolean; event: string }
export default test<Action, History, { broski: typeof broski }>({
  id: "receipt", bug: "drop-receipt", maxSteps: 8, hosts: { broski },
  cover: { "restart": 0, "redelivery-after-restart": 0, "late-completion": 0 },
  state: () => ({ delivered: false, restarted: false, completed: false, event: "" }),
  choices({ state }) {
    const actions: Action[] = [{ op: "deliver" }]
    if (state.delivered) actions.push({ op: "restart" }, { op: "complete" })
    return actions.map(action => choice(action))
  },
  act(w, action) { w.hosts.broski.send(action) },
  reply({ state }, { action }, output) {
    state.event = action.op
    switch (action.op) {
      case "deliver":
        if (state.restarted) state.event = "redelivery-after-restart"
        expect(output, "client-receipt").toEqual(state.delivered
          ? { kind: "duplicate", id: 1, text: "" } : request)
        state.delivered = true
        break
      case "restart":
        expect(output, "reopened-receipt").toEqual({ kind: "receipt", id: 1, text: "" })
        state.restarted = true
        break
      case "complete":
        if (state.restarted) state.event = "late-completion"
        expect(output, "client-completion").toEqual(state.restarted || state.completed
          ? { kind: "stale", id: 1, text: "" } : { kind: "reply", id: 1, text: "ready" })
        state.completed = true
    }
  },
  check(w) {
    if (w.state.event) w.collect(w.state.event)
    expect(w.snapshots.broski, "fixture-calls").toEqual(w.state.delivered ? [request] : [])
  },
})
