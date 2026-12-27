import { choice, expect, host, test } from "@anomaly/tear/mbt"
import { Database } from "bun:sqlite"
import { Schema } from "effect"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  kind: Schema.String, id: Schema.Number, revision: Schema.Number,
})), { onExcessProperty: "error" })
type Reply = ReturnType<typeof decode>
type Action = { op: "deliver"; id: number } | { op: "toggle" }
type Instance = { root: string; db: Database }

function run(cwd: string, input: string) {
  const binary = Schema.decodeUnknownSync(Schema.String)(process.env.BROSKI)
  const result = spawnSync(binary, ["--intake", "local"], {
    cwd, env: { HOME: cwd }, input, encoding: "utf8", timeout: 3000,
  })
  if (result.status !== 0) throw result.error ?? new Error(result.stderr)
  return result.stdout
}

const writer = host<Instance, Action, Reply | null, number[]>({
  open() {
    const root = mkdtempSync(join(tmpdir(), "broski-intake-"))
    run(root, "")
    const db = new Database(join(root, "broski.db"), { readwrite: true })
    db.run("INSERT INTO grants VALUES('local','pipe','a','owner','private',1)")
    return { root, db }
  },
  act({ root, db }, action, ctx) {
    if (action.op === "toggle") {
      db.run("UPDATE grants SET enabled=1-enabled")
      return null
    }
    const { id } = action
    const input = { source: "pipe", account: "a", id, case_id: id, expected: 0, deadline: 42, text: "same" }
    const receipt = decode(run(root, JSON.stringify(input) + "\n"))
    if (ctx.bug === "lose-effect") db.run("DELETE FROM effects")
    return receipt
  },
  observe({ db }) {
    return db.query("SELECT event FROM deliveries JOIN runs USING(run) JOIN effects USING(run) ORDER BY event")
      .all().map(row => Schema.decodeUnknownSync(Schema.Struct({ event: Schema.Number }))(row).event)
  },
  close({ root, db }) {
    db.close()
    rmSync(root, { recursive: true, force: true })
  },
})

type History = { ids: number[]; enabled: boolean; outcome: string }
export default test<Action, History, { writer: typeof writer }>({
  id: "intake", bug: "lose-effect", maxSteps: 10, hosts: { writer },
  cover: { denied: 0, duplicate: 0, queued: 0 },
  state: () => ({ ids: [], enabled: true, outcome: "" }),
  choices() {
    const actions: Action[] = [{ op: "deliver", id: 1 }, { op: "deliver", id: 2 }, { op: "toggle" }]
    return actions.map(a => choice(a))
  },
  act(w, action) { w.hosts.writer.send(action) },
  reply({ state }, { action }, output) {
    if (action.op === "toggle") {
      state.enabled = !state.enabled
      state.outcome = ""
      return
    }
    const { id } = action
    const kind = !state.enabled ? "denied" : state.ids.includes(id) ? "duplicate" : "queued"
    expect(output, "authenticated-receipt").toEqual({ id, kind, revision: state.enabled ? 1 : 0 })
    if (kind === "queued") state.ids.push(id)
    state.outcome = kind
  },
  check(w) {
    if (w.state.outcome) w.collect(w.state.outcome)
    expect(w.snapshots.writer, "committed-effects").toEqual([...w.state.ids].sort())
  },
})
