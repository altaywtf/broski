import { choice, expect, host, test } from "@anomaly/tear/mbt"
import { Database } from "bun:sqlite"
import { Effect, Schema } from "effect"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

const binary = Schema.decodeUnknownSync(Schema.String)(process.env.BROSKI)
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  v: Schema.Number, kind: Schema.String, id: Schema.Number, owner: Schema.Number,
  attempt: Schema.Number, revision: Schema.Number, text: Schema.String,
})))
const delivery = { source: "pipe", account: "a", case_id: 1, deadline: 42, text: "inspect" }

function intake(cwd: string, id: number) {
  const result = spawnSync(binary, ["--intake", "local"], {
    cwd, env: { HOME: cwd }, timeout: 3000, encoding: "utf8",
    input: id ? JSON.stringify({ ...delivery, id, expected: id - 1 }) + "\n" : "",
  })
  if (result.status !== 0) throw result.error ?? new Error(result.stderr)
  const receipt = Schema.fromJsonString(Schema.Struct({ kind: Schema.String }))
  if (id && Schema.decodeUnknownSync(receipt)(result.stdout).kind !== "queued") throw new Error(result.stdout)
}

async function start(cwd: string) {
  const child = spawn(binary, ["--daemon", "local"], {
    cwd, env: { HOME: cwd }, stdio: ["pipe", "pipe", "inherit"],
  })
  const exit = once(child, "exit")
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function read() {
    const line = await Effect.runPromise(Effect.promise(() => lines.next()).pipe(Effect.timeout("3 seconds")))
    if (line.done) throw new Error("unexpected EOF")
    return decode(line.value)
  }
  const ready = await read()
  if (ready.kind !== "ready") throw new Error(ready.kind)
  return {
    async send(op: string, attempt: number, revision = 1, sent = false) {
      const exact = op === "approve" || op === "send"
      child.stdin.write(JSON.stringify({
        v: 1, op, owner: ready.owner, id: revision, revision, attempt,
        destination: exact ? "private" : "",
        text: exact ? delivery.text : op === "claim" ? "" : op,
      }) + "\n")
      const result = await read()
      if (result.kind === "admitted") {
        const saved = await read()
        if (saved.kind !== "saved" || saved.id !== revision) throw new Error("missing saved stop")
        if (sent) {
          const interrupt = await read()
          if (interrupt.kind !== "interrupt" || interrupt.id !== 1 ||
              interrupt.revision !== 1 || !interrupt.attempt) throw new Error("missing interruption")
        }
      }
      return result
    },
    async kill() {
      child.kill("SIGKILL")
      if ((await exit)[1] !== "SIGKILL") throw new Error("daemon exited early")
    },
  }
}

type Action = { op: "restart" | "stop" | "stop-correction" | "correct" | "send" | "reply" }
type App = { root: string; db: Database; daemon: Awaited<ReturnType<typeof start>>; attempt: number; sent: boolean }
const daemon = host<App, Action, string, boolean>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "broski-recovery-"))
    intake(root, 0)
    const db = new Database(join(root, "broski.db"), { readwrite: true })
    db.run("INSERT INTO grants VALUES('local','pipe','a','owner','private',1)")
    intake(root, 1)
    const daemon = await start(root)
    const approval = await daemon.send("approve", 0)
    const claim = await daemon.send("claim", approval.attempt)
    if (claim.kind !== "claimed") throw new Error(claim.kind)
    return { root, db, daemon, attempt: approval.attempt, sent: false }
  },
  async act(app, { op }, ctx) {
    if (op === "restart") {
      await app.daemon.kill()
      app.daemon = await start(app.root)
      return op
    }
    if (op === "correct") {
      intake(app.root, 2)
      return op
    }
    const reply = op === "stop-correction" ? await app.daemon.send("stop", 0, 2, app.sent)
      : await app.daemon.send(op, op === "stop" ? 0 : app.attempt, 1, app.sent)
    if (reply.kind === "request") app.sent = true
    if (reply.kind === "request" && ctx.bug === "erase-uncertain") {
      app.db.run("UPDATE effects SET state='cancelled' WHERE state='uncertain'")
    }
    return reply.kind
  },
  observe({ db }) {
    return db.query("SELECT 1 FROM effects WHERE state='uncertain'").get() !== null
  },
  async close(app) {
    try { await app.daemon.kill() }
    finally {
      app.db.close()
      rmSync(app.root, { recursive: true, force: true })
    }
  },
})

type History = { stopped: boolean; corrected: boolean; restarted: boolean; sent: boolean; replied: boolean; event: string }
export default test<Action, History, { daemon: typeof daemon }>({
  id: "recovery", bug: "erase-uncertain", maxSteps: 8, hosts: { daemon },
  cover: { request: 0, stale: 0, restart: 0, admitted: 0, correct: 0 },
  state: () => ({ stopped: false, corrected: false, restarted: false, sent: false, replied: false, event: "" }),
  choices({ state }) {
    const actions: Action[] = [{ op: "send" }, { op: "reply" }, { op: "restart" }]
    if (!state.stopped) actions.push({ op: state.corrected ? "stop-correction" : "stop" })
    if (!state.corrected) actions.push({ op: "correct" })
    return actions.map(action => choice(action))
  },
  act(w, action) { w.hosts.daemon.send(action) },
  reply({ state }, { action: { op } }, output) {
    const blocked = state.stopped || state.corrected || state.restarted
    if (op === "stop" || op === "stop-correction") {
      expect(output, "admission").toEqual("admitted")
      state.stopped = true
    } else if (op === "correct") state.corrected = true
    else if (op === "restart") state.restarted = true
    else if (op === "send") {
      expect(output, "single-dispatch").toEqual(blocked || state.sent ? "stale" : "request")
      if (output === "request") state.sent = true
    } else {
      expect(output, "late-reply").toEqual(blocked || !state.sent || state.replied ? "stale" : "received")
      if (output === "received") state.replied = true
    }
    state.event = Schema.decodeUnknownSync(Schema.String)(output)
  },
  check(w) {
    if (w.state.event) w.collect(w.state.event)
    expect(w.snapshots.daemon, "unresolved-transport").toEqual(w.state.sent)
  },
})
