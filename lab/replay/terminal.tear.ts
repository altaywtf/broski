import { choice, expect, host, test } from "@anomaly/tear/mbt"
import { Database } from "bun:sqlite"
import { Effect, Schema } from "effect"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

const binary = Schema.decodeUnknownSync(Schema.String)(process.env.BROSKI)
const status = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  kind: Schema.Literal("status"), case_id: Schema.Number, saved: Schema.Number, state: Schema.String,
  superseded: Schema.Number, event: Schema.Number,
})))
const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ kind: Schema.String })))

function cli(cwd: string, ...args: string[]) {
  const result = spawnSync(binary, args, { cwd, env: {}, input: "fixture\n", encoding: "utf8", timeout: 4000 })
  if (result.status !== 0) throw result.error ?? new Error(`terminal ${args[0]} failed: ${result.signal ?? result.status}`)
  return result.stdout
}

// Tear includes host stderr in the failure it compares on replay.
function timing(phase: string, started: number) {
  const dir = process.env.BROSKI_TERMINAL_TIMINGS
  if (!dir) return
  try {
    writeFileSync(join(dir, phase), String(Math.round(performance.now() - started)))
  } catch {
    // A diagnostic must never mask the failure or interrupt a reap.
  }
}

function diagnostic(phase: string, started: number, reason: string, cause?: unknown) {
  timing(phase, started)
  const error = new Error(`terminal ${phase}: ${reason}`, { cause })
  error.stack = ""
  return error
}

async function priorExit(phase: string, kill: () => Promise<void>) {
  const started = performance.now()
  // Report a stalled reap before Tear's host deadline, but always wait for exit.
  const pending = setTimeout(() => timing(phase, started), 4000)
  try {
    await kill()
  } catch (cause) {
    throw diagnostic(phase, started, "failed", cause)
  } finally {
    clearTimeout(pending)
  }
}

class CleanupError extends AggregateError {
  constructor(cause: unknown, cleanup: unknown) {
    super([cleanup], "terminal setup cleanup failed", { cause })
    this.stack = ""
  }
}

type Trial = { root: string; exitUnconfirmed: boolean }

function removeRoot(trial: Trial) {
  if (!trial.exitUnconfirmed) rmSync(trial.root, { recursive: true, force: true })
}

async function launch(trial: Trial, phase: "initial daemon readiness" | "restart daemon readiness" | "stop receipt") {
  const stop = phase === "stop receipt"
  const child = spawn(binary, stop ? ["stop", "1", "1"] : ["daemon"], { cwd: trial.root, env: {}, stdio: "pipe" })
  const exit = once(child, "exit")
  const kill = async () => {
    child.kill("SIGKILL")
    await exit
  }
  const started = performance.now()
  try {
    const lines = createInterface({ input: stop ? child.stderr : child.stdout })[Symbol.asyncIterator]()
    const line = await Effect.runPromise(Effect.promise(() => lines.next()).pipe(
      Effect.timeout("4 seconds"),
      Effect.mapError(cause => diagnostic(phase, started, "timed out after 4 seconds", cause)),
    ))
    if (line.value !== (stop ? "Stopping. Waiting for storage." : "Ready.")) {
      throw diagnostic(phase, started, line.done ? "unexpected EOF" : "unexpected startup line")
    }
    return kill
  } catch (cause) {
    try {
      await kill()
    } catch (cleanup) {
      // The caller never received this child's kill handle, so close cannot confirm its exit.
      trial.exitUnconfirmed = true
      throw new CleanupError(cause, cleanup)
    }
    throw cause
  }
}

type Action = "admit" | "disconnect" | "other" | "release" | "restart" | "retry" | "correct"
type App = Trial & { db: Database; kill: () => Promise<void>; client?: () => Promise<void> }
type Seen = { a: number; b: number; saved: boolean; otherSaved: boolean; waiting: boolean; replacement: number }
const terminal = host<App, Action, string, Seen>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "broski-terminal-"))
    const trial = { root, exitUnconfirmed: false }
    let kill: App["kill"] | undefined
    try {
      cli(root, "init")
      kill = await launch(trial, "initial daemon readiness")
      for (const id of ["1", "2"]) {
        if (receipt(cli(root, "chat", id, id)).kind !== "queued") throw new Error("missing delivery")
      }
      return { ...trial, db: new Database(join(root, "broski.db"), { readwrite: true }), kill }
    } catch (cause) {
      try {
        await kill?.()
        removeRoot(trial)
      } catch (cleanup) {
        throw new CleanupError(cause, cleanup)
      }
      throw cause
    }
  },
  async act(app, op, ctx) {
    const { db, root } = app
    if (op === "admit") {
      db.exec("BEGIN IMMEDIATE")
      app.client = await launch(app, "stop receipt")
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
      await priorExit("prior daemon exit", app.kill)
      if (app.client) await priorExit("prior stop client exit", app.client)
      delete app.client
      if (db.inTransaction) db.exec("ROLLBACK")
      app.kill = await launch(app, "restart daemon readiness")
    } else if (op === "retry") {
      return receipt(cli(root, "chat", "1", "1")).kind
    } else if (op === "correct") {
      return receipt(cli(root, "correct", "1", "1", "3")).kind
    } else {
      const b = status(cli(root, "status", "2", "1"))
      if (b.case_id !== 2 || b.saved) throw new Error("unrelated receipt")
    }
    return op
  },
  observe({ root }) {
    const a = status(cli(root, "status", "1", "1"))
    const b = status(cli(root, "status", "2", "1"))
    const next = a.superseded ? status(cli(root, "status", "1", "2")) : undefined
    if (next && (next.saved || next.case_id !== 1)) throw new Error("correction crossed stop scope")
    return { a: a.case_id, b: b.case_id, saved: !!a.saved, otherSaved: !!b.saved,
      waiting: a.state === "waiting_for_storage", replacement: next?.event ?? 0 }
  },
  async close(app: App | undefined) {
    // Tear can close a host whose open failed.
    if (!app) return
    await app.client?.()
    await app.kill()
    app.db.close()
    removeRoot(app)
  },
})

type Model = { phase: "open" | "connected" | "detached" | "saved" | "corrected"; last: string }
export default test<Action, Model, { terminal: typeof terminal }>({
  id: "terminal", bug: "drop-stop", maxSteps: 8, hosts: { terminal },
  state: () => ({ phase: "open", last: "" }),
  cover: { admit: 0, disconnect: 0, other: 0, release: 0, restart: 0, retry: 0, correct: 0 },
  choices({ state: { phase } }) {
    const actions: Action[] = ["other", "restart"]
    if (phase === "open") actions.push("admit")
    if (phase === "connected") actions.push("disconnect")
    if (phase === "connected" || phase === "detached") actions.push("release")
    if (phase === "open" || phase === "saved" || phase === "corrected") actions.push("retry", "correct")
    return actions.map(a => choice(a))
  },
  act(w, action) { w.hosts.terminal.send(action) },
  reply({ state }, { action }, output) {
    if (action === "retry") expect(output, "original-receipt").toEqual("duplicate")
    if (action === "admit") state.phase = "connected"
    if (action === "disconnect") state.phase = "detached"
    if (action === "release") state.phase = "saved"
    if (action === "correct") {
      expect(output, "correction-receipt").toEqual(state.phase === "corrected" ? "duplicate" : "queued")
      state.phase = "corrected"
    }
    if (action === "restart" && (state.phase === "connected" || state.phase === "detached")) state.phase = "open"
    state.last = action
  },
  check(w) {
    if (w.state.last) w.collect(w.state.last)
    const phase = w.state.phase
    expect(w.snapshots.terminal, "scoped-stop").toEqual({
      a: 1, b: 2, saved: phase === "saved" || phase === "corrected", otherSaved: false,
      waiting: phase === "connected" || phase === "detached", replacement: phase === "corrected" ? 3 : 0,
    })
  },
})
