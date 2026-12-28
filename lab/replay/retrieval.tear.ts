import { choice, expect, host, test } from "@anomaly/tear/mbt"
import { Database } from "bun:sqlite"
import { Schema } from "effect"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { intake } from "./control"

type Action = { op: "correct" | "restore" | "expire" | "restart"; revision: number }
type App = { root: string; db: Database }
const binary = Schema.decodeUnknownSync(Schema.String)(process.env.BROSKI)
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  kind: Schema.Literal("results"), generation: Schema.Number,
  matches: Schema.Array(Schema.Struct({ revision: Schema.Number })),
})))

const reader = host<App, Action, null, number[]>({
  open() {
    const root = mkdtempSync(join(tmpdir(), "broski-retrieval-"))
    intake(root, 0)
    const db = new Database(join(root, "broski.db"), { readwrite: true })
    db.run("INSERT INTO grants VALUES('local','pipe','a','owner','private',1)")
    intake(root, 1)
    return { root, db }
  },
  act({ root, db }, { op, revision }, ctx) {
    if (op === "correct") intake(root, revision + 1)
    if (op === "expire") db.run("UPDATE provenance SET observed=1,expires=2")
    if (op === "restore") {
      db.exec("BEGIN; UPDATE grants SET enabled=0; UPDATE grants SET enabled=1; COMMIT")
      if (ctx.bug === "revive") db.run("UPDATE provenance SET generation=(SELECT generation FROM grant_versions)")
    }
    return null
  },
  observe({ root }) {
    const result = spawnSync(binary, ["--retrieve", "local"], {
      cwd: root, env: { HOME: root }, input: "inspect\n", encoding: "utf8", timeout: 3000,
    })
    if (result.status !== 0) throw result.error ?? new Error(result.stderr)
    const reply = decode(result.stdout)
    return [reply.generation, ...reply.matches.map(item => item.revision)]
  },
  close({ root, db }) {
    db.close()
    rmSync(root, { recursive: true, force: true })
  },
})

type State = { revision: number; generation: number; visible: boolean; event: string }
export default test<Action, State, { reader: typeof reader }>({
  id: "retrieval", bug: "revive", maxSteps: 8, hosts: { reader },
  cover: { correct: 0, restore: 0, expire: 0, restart: 0 },
  state: () => ({ revision: 1, generation: 1, visible: true, event: "" }),
  choices({ state: { revision } }) {
    const ops: Action["op"][] = ["correct", "restore", "expire", "restart"]
    return ops.map(op => choice({ op, revision }))
  },
  act(w, action) { w.hosts.reader.send(action) },
  reply({ state }, { action: { op } }) {
    if (op === "correct") state.revision++
    if (op === "restore") state.generation += 2
    if (op !== "restart") state.visible = op === "correct"
    state.event = op
  },
  check(w) {
    const { event, revision, generation, visible } = w.state
    if (event) w.collect(event)
    expect(w.snapshots.reader, "current-evidence").toEqual(visible ? [generation, revision] : [generation])
  },
})
