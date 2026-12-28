import { choice, expect, host, test } from "@anomaly/tear/mbt"
import { Database } from "bun:sqlite"
import { Effect, Schema } from "effect"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { intake } from "./control"

type Action = { op: "correct" | "restore" | "expire" | "restart"; revision: number }
type App = { root: string; db: Database; pipe: ReturnType<typeof start>; last: number[] }
const binary = Schema.decodeUnknownSync(Schema.String)(process.env.BROSKI)
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Union([
  Schema.Struct({ kind: Schema.Literal("denied") }),
  Schema.Struct({ kind: Schema.Literal("unavailable") }),
  Schema.Struct({ kind: Schema.Literal("results"), generation: Schema.Number,
    matches: Schema.Array(Schema.Struct({ revision: Schema.Number })) }),
])), { onExcessProperty: "ignore" })

function start(cwd: string) {
  const child = spawn(binary, ["--retrieve", "local"], { cwd, env: { HOME: cwd } })
  const exit = once(child, "exit")
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  return {
    async lookup() {
      child.stdin.write("inspect\n")
      const line = await Effect.runPromise(Effect.promise(() => lines.next()).pipe(Effect.timeout("3 seconds")))
      if (line.done) throw new Error("reader exited")
      const reply = decode(line.value)
      if (reply.kind === "denied") return [-1]
      if (reply.kind === "unavailable") return [-2]
      return [reply.generation, ...reply.matches.map(item => item.revision)]
    },
    async kill() {
      child.kill("SIGKILL")
      if ((await exit)[1] !== "SIGKILL") throw new Error("reader exited early")
    },
  }
}

const reader = host<App, Action, null, number[]>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "broski-retrieval-"))
    intake(root, 0)
    const db = new Database(join(root, "broski.db"), { readwrite: true })
    db.run("INSERT INTO grants VALUES('local','pipe','a','owner','private',1)")
    intake(root, 1)
    const pipe = start(root)
    return { root, db, pipe, last: await pipe.lookup() }
  },
  async act(app, { op, revision }, ctx) {
    const { root, db } = app
    if (op === "restart") {
      await app.pipe.kill()
      app.pipe = start(root)
    }
    if (op === "correct") intake(root, revision + 1)
    if (op === "expire") db.run("UPDATE provenance SET observed=1,expires=2")
    if (op === "restore") {
      db.exec("BEGIN; UPDATE grants SET enabled=0; UPDATE grants SET enabled=1; COMMIT")
      if (ctx.bug === "revive") db.run("UPDATE provenance SET generation=(SELECT generation FROM grant_versions)")
    }
    app.last = await app.pipe.lookup()
    return null
  },
  observe({ last }) { return last },
  async close({ root, db, pipe }) {
    await pipe.kill()
    db.close()
    rmSync(root, { recursive: true, force: true })
  },
})

type State = { revision: number; generation: number; pinned: number; event: string;
  evidence: "visible" | "expired" | "pending" | "revoked" }
export default test<Action, State, { reader: typeof reader }>({
  id: "retrieval", bug: "revive", maxSteps: 8, hosts: { reader },
  cover: { correct: 0, restore: 0, expire: 0, restart: 0 },
  state: () => ({ revision: 1, generation: 1, pinned: 1, evidence: "visible", event: "" }),
  choices({ state: { revision } }) {
    const ops: Action["op"][] = ["correct", "restore", "expire", "restart"]
    return ops.map(op => choice({ op, revision }))
  },
  act(w, action) { w.hosts.reader.send(action) },
  reply({ state }, { action: { op } }) {
    if (op === "correct") {
      state.revision++
      state.evidence = state.evidence === "expired" || state.evidence === "pending" ? "pending" : "visible"
    }
    if (op === "expire" && state.evidence === "visible") state.evidence = "expired"
    if (op === "restore") {
      state.generation += 2
      state.evidence = "revoked"
    }
    if (op === "restart") state.pinned = state.generation
    state.event = op
  },
  check(w) {
    const { event, revision, generation, pinned, evidence } = w.state
    if (event) w.collect(event)
    const expected = generation !== pinned ? [-1] : evidence === "pending" ? [-2]
      : evidence === "visible" ? [generation, revision] : [generation]
    expect(w.snapshots.reader, "current-evidence").toEqual(expected)
  },
})
