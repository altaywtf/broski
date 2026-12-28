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
const status = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  kind: Schema.Literal("status"), case_id: Schema.Number, saved: Schema.Number, state: Schema.String,
})))
const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ kind: Schema.String })))

function cli(cwd: string, ...args: string[]) {
  const result = spawnSync(binary, args, { cwd, env: {}, input: "fixture\n", encoding: "utf8", timeout: 4000 })
  if (result.status !== 0) throw result.error ?? new Error(result.stdout + result.stderr)
  return result.stdout
}

async function launch(cwd: string, stop = false) {
  const child = spawn(binary, stop ? ["stop", "1", "1"] : ["daemon"], { cwd, env: {}, stdio: "pipe" })
  const exit = once(child, "exit")
  const lines = createInterface({ input: stop ? child.stderr : child.stdout })[Symbol.asyncIterator]()
  const kill = async () => {
    child.kill("SIGKILL")
    await exit
  }
  try {
    const line = await Effect.runPromise(Effect.promise(() => lines.next()).pipe(Effect.timeout("4 seconds")))
    if (line.value !== (stop ? "Stopping. Waiting for storage." : "Ready.")) throw new Error("unexpected startup")
    return kill
  } catch (error) {
    await kill()
    throw error
  }
}

type Action = "admit" | "disconnect" | "other" | "release" | "restart" | "retry"
type App = { root: string; db: Database; kill: () => Promise<void>; client?: () => Promise<void> }
type Seen = { a: number; b: number; saved: boolean; otherSaved: boolean; waiting: boolean }
const terminal = host<App, Action, string, Seen>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "broski-terminal-"))
    cli(root, "init")
    const kill = await launch(root)
    for (const id of ["1", "2"]) {
      if (receipt(cli(root, "chat", id, id)).kind !== "queued") throw new Error("missing delivery")
    }
    return { root, db: new Database(join(root, "broski.db"), { readwrite: true }), kill }
  },
  async act(app, op, ctx) {
    const { db, root } = app
    if (op === "admit") {
      db.exec("BEGIN IMMEDIATE")
      app.client = await launch(root, true)
    } else if (op === "disconnect") {
      await app.client?.()
      delete app.client
    } else if (op === "release") {
      db.exec("ROLLBACK")
      await Effect.runPromise(Effect.gen(function* () {
        while (!db.query("SELECT 1 FROM stops").get()) yield* Effect.sleep("5 millis")
      }).pipe(Effect.timeout("3 seconds")))
      await app.client?.()
      delete app.client
      if (ctx.bug === "drop-stop") db.exec("DELETE FROM stops")
    } else if (op === "restart") {
      await app.kill()
      await app.client?.()
      delete app.client
      if (db.inTransaction) db.exec("ROLLBACK")
      app.kill = await launch(root)
    } else if (op === "retry") {
      return receipt(cli(root, "chat", "1", "1")).kind
    } else {
      const b = status(cli(root, "status", "2", "1"))
      if (b.case_id !== 2 || b.saved) throw new Error("unrelated receipt")
    }
    return op
  },
  observe({ root }) {
    const a = status(cli(root, "status", "1", "1"))
    const b = status(cli(root, "status", "2", "1"))
    return { a: a.case_id, b: b.case_id, saved: !!a.saved, otherSaved: !!b.saved, waiting: a.state === "waiting_for_storage" }
  },
  async close(app) {
    await app.client?.()
    await app.kill()
    app.db.close()
    rmSync(app.root, { recursive: true, force: true })
  },
})

type Model = { phase: "open" | "connected" | "detached" | "saved"; last: string }
export default test<Action, Model, { terminal: typeof terminal }>({
  id: "terminal", bug: "drop-stop", maxSteps: 8, hosts: { terminal },
  state: () => ({ phase: "open", last: "" }),
  cover: { admit: 0, disconnect: 0, other: 0, release: 0, restart: 0, retry: 0 },
  choices({ state: { phase } }) {
    const actions: Action[] = ["other", "restart"]
    if (phase === "open") actions.push("admit", "retry")
    if (phase === "connected") actions.push("disconnect")
    if (phase === "connected" || phase === "detached") actions.push("release")
    if (phase === "saved") actions.push("retry")
    return actions.map(a => choice(a))
  },
  act(w, action) { w.hosts.terminal.send(action) },
  reply({ state }, { action }, output) {
    if (action === "retry") expect(output, "original-receipt").toEqual("duplicate")
    if (action === "admit") state.phase = "connected"
    if (action === "disconnect") state.phase = "detached"
    if (action === "release") state.phase = "saved"
    if (action === "restart" && state.phase !== "saved") state.phase = "open"
    state.last = action
  },
  check(w) {
    if (w.state.last) w.collect(w.state.last)
    const phase = w.state.phase
    expect(w.snapshots.terminal, "scoped-stop").toEqual({
      a: 1, b: 2, saved: phase === "saved", otherSaved: false, waiting: phase === "connected" || phase === "detached",
    })
  },
})
