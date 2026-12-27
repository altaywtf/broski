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
  owner: Schema.Number, kind: Schema.String,
})))
const base = 1775313900

async function start(cwd: string) {
  const child = spawn(binary, ["--daemon-test", "local"], {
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
    async send(op: string, fields: Record<string, number | string>) {
      child.stdin.write(JSON.stringify({ v: 1, owner: ready.owner, op, ...fields }) + "\n")
      return (await read()).kind
    },
    async kill() {
      child.kill("SIGKILL")
      await exit
    },
  }
}

type Action = { op: "wake" | "edit" | "restart" | "jump" | "rollback" | "old" | "stop" | "old-stop"; revision: number; now: number }
type App = { root: string; db: Database; pipe: Awaited<ReturnType<typeof start>> }
const daemon = host<App, Action, string, string[]>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "broski-deadlines-"))
    const init = spawnSync(binary, ["--intake", "local"], { cwd: root, env: { HOME: root }, input: "", timeout: 3000 })
    if (init.status !== 0) throw init.error ?? new Error("intake failed")
    const db = new Database(join(root, "broski.db"), { readwrite: true })
    db.run("INSERT INTO grants VALUES('local','pipe','a','owner','private',1)")
    return { root, db, pipe: await start(root) }
  },
  async act(app, { op, revision, now }, ctx) {
    if (op === "restart") {
      await app.pipe.kill()
      app.pipe = await start(app.root)
    }
    if (op === "edit") return app.pipe.send("schedule", {
      id: 1, revision, local: base, period: 60, zone: "Etc/UTC", text: "inspect",
    })
    const clock = await app.pipe.send("clock", { now })
    if (clock !== "clock") throw new Error(clock)
    if (op === "stop" || op === "old-stop") {
      return app.pipe.send("schedule_stop", { id: 1, revision, attempt: 0, destination: "", text: "" })
    }
    if (op !== "wake" && op !== "old") return op
    const reply = await app.pipe.send("schedule_wake", { id: 1, revision, attempt: 0, destination: "", text: "" })
    if (reply === "queued" && ctx.bug === "lost-occurrence") app.db.run("DELETE FROM occurrences")
    return reply
  },
  observe({ db }) {
    return Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ item: Schema.String })))(
      db.query(`SELECT o.revision || ':' || o.intended AS item FROM occurrences o
        JOIN runs r USING(run) JOIN effects e USING(run) WHERE r.due=o.intended AND e.state='proposed'
        ORDER BY o.run`).all(),
    ).map(row => row.item)
  },
  async close(app) {
    try { await app.pipe.kill() }
    finally {
      app.db.close()
      rmSync(app.root, { recursive: true, force: true })
    }
  },
})

type History = { revision: number; now: number; due: number; items: string[]; event: string }
export default test<Action, History, { daemon: typeof daemon }>({
  id: "deadlines", bug: "lost-occurrence", maxSteps: 12, hosts: { daemon },
  cover: { queued: 0, stale: 0, idle: 0, restart: 0, rollback: 0, jump: 0, schedule_stopped: 0 },
  state: () => ({ revision: 0, now: base, due: base, items: [], event: "" }),
  choices({ state: { revision, now } }) {
    const actions: Action[] = [{ op: "edit", revision: revision + 1, now }]
    if (revision) actions.push(
      { op: "wake", revision, now }, { op: "restart", revision, now }, { op: "stop", revision, now },
      { op: "jump", revision, now: now + 610 }, { op: "rollback", revision, now: base - 1 },
    )
    if (revision > 1) actions.push({ op: "old", revision: revision - 1, now }, { op: "old-stop", revision: revision - 1, now })
    return actions.map(action => choice(action))
  },
  act(w, action) { w.hosts.daemon.send(action) },
  reply({ state }, { action: { op, now, revision } }, output) {
    state.now = now
    if (op === "edit") {
      state.revision = revision
      state.due = base
      expect(output, "revision").toEqual("scheduled")
    } else if (op === "old" || op === "old-stop") expect(output, "obsolete").toEqual("stale")
    else if (op === "stop") {
      expect(output, "stopped").toEqual("schedule_stopped")
      state.due = Number.MAX_SAFE_INTEGER
    } else if (op === "wake") {
      expect(output, "wake").toEqual(now >= state.due ? "queued" : "idle")
      if (now >= state.due) {
        while (state.due + 60 <= now) state.due += 60
        state.items.push(`${revision}:${state.due}`)
        state.due += 60
      }
    } else expect(output, "clock").toEqual(op)
    state.event = Schema.decodeUnknownSync(Schema.String)(output)
  },
  check(w) {
    if (w.state.event) w.collect(w.state.event)
    expect(w.snapshots.daemon, "occurrence-history").toEqual([...w.state.items])
  },
})
