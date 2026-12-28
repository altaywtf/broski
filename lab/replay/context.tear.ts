import { choice, expect, host, test } from "@anomaly/tear/mbt"
import { Database } from "bun:sqlite"
import { Schema } from "effect"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { intake, start } from "./control"

const binary = Schema.decodeUnknownSync(Schema.String)(process.env.BROSKI)
const sources = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(process.env.BROSKI_SOURCES)
const sql = sources.map(path => readFileSync(join(import.meta.dirname, "../..", path), "utf8"))
  .flatMap(body => body.split('r#"').slice(1).map(s => s.split('"#')[0]))
function statement(prefix: string) {
  const matches = sql.filter(s => s.startsWith(prefix))
  if (matches.length !== 1) throw new Error(prefix)
  return matches[0]
}
const save = statement("UPDATE input_context AS c SET")
const reuse = save.replace("deps IS NOT NULL AND", "0 AND")
const next = statement("SELECT coalesce((SELECT CASE WHEN c.steering")
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  token: Schema.optional(Schema.String), text: Schema.optional(Schema.String),
})))
type Action = { op: "rule" | "private" | "hit" | "miss" | "restore" | "correct" | "expire" | "restart" }
type App = { root: string; db: Database; event: number; revision: number }

function snapshot(root: string) {
  const result = spawnSync(binary, ["--context", "local"], {
    cwd: root, env: { HOME: root }, input: "1\n-1\n", encoding: "utf8", timeout: 3000,
  })
  if (result.status !== 0) throw result.error ?? new Error(result.stderr)
  const rows = result.stdout.trim().split("\n")
  if (rows.length !== 2) throw new Error(result.stdout)
  return rows
}

function deliver(root: string, id: number, text: string, account = "a", case_id = id, expected = 0) {
  const result = spawnSync(binary, ["--intake", account === "a" ? "local" : "other"], {
    cwd: root, env: { HOME: root }, encoding: "utf8", timeout: 3000,
    input: JSON.stringify({ source: "pipe", account, id, case_id, expected, deadline: 42, text }) + "\n",
  })
  if (result.status !== 0) throw result.error ?? new Error(result.stderr)
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ kind: Schema.Literal("queued") })))(result.stdout)
}

const reader = host<App, Action, null, { fresh: number[]; visible: boolean }>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "broski-context-"))
    intake(root, 0)
    const db = new Database(join(root, "broski.db"), { readwrite: true })
    db.run("INSERT INTO grants VALUES('local','pipe','a','owner','private',1),('other','pipe','b','owner','room',1)")
    intake(root, 1)
    deliver(root, 2, "inspect draft")
    const daemon = await start(root, true)
    try {
      const approval = await daemon.send("approve", 0)
      if (approval.attempt !== 1 || (await daemon.send("claim", 1)).kind !== "claimed") throw new Error("claim")
    } finally {
      await daemon.kill()
    }
    for (const prefix of ["CREATE TABLE IF NOT EXISTS private_consent(", "CREATE TABLE IF NOT EXISTS turns(", "CREATE TABLE IF NOT EXISTS context_versions(",
      "CREATE TABLE IF NOT EXISTS input_context(", "CREATE TEMP VIEW authorized_grants ", "CREATE TEMP VIEW schedule_owners ",
      "CREATE TEMP VIEW context_authority ", "CREATE TEMP VIEW fresh_context ", "CREATE TEMP VIEW pending_context ",
      "CREATE TEMP TABLE admissions(", "CREATE TEMP TABLE pair_principal ", "CREATE TEMP VIEW pair_grants ", "CREATE TEMP VIEW pair_headers ", "CREATE TEMP VIEW pair_context ",
      "CREATE TEMP VIEW pair_frames ", "CREATE TEMP VIEW active_pair ", "CREATE TEMP VIEW visible_turns ",
      "CREATE TEMP TRIGGER attach_context ", "CREATE TEMP TRIGGER IF NOT EXISTS stop_turn ",
      "CREATE TEMP TRIGGER retire_context ", "CREATE TEMP TRIGGER receipt_turn "]) db.exec(statement(prefix))
    for (const trigger of sql.filter(s => s.startsWith("CREATE TRIGGER IF NOT EXISTS context_"))) db.exec(trigger)
    db.exec(`INSERT INTO turns(attempt,scope,stage,prompt,generation,updated)
      VALUES(1,1,'prepare_sent','prompt',1,0);
      UPDATE turns SET stage='dispatch'`)
    if (db.query(next).values(0, 0)[0][0] !== 1) throw new Error("initial job")
    const [prompt] = snapshot(root)
    db.run(save, ["1", prompt])
    const frame = db.query<{ text: string }, []>("SELECT frame->>'text' AS text FROM pair_frames")
    if (!frame.get()?.text.includes("inspect draft")) throw new Error("dispatch")
    const reserve = db.query(statement("UPDATE turns SET stage='reserve',correction="))
    db.exec("UPDATE turns SET stage='running'; INSERT INTO admissions VALUES(1,1,'session','prompt','prompt',1,'route',NULL)")
    if (reserve.values(1, "report").length !== 0) throw new Error("steering overtook a pending request")
    db.exec("DELETE FROM admissions")
    if (reserve.values(1, "report")[0][0] !== 1) throw new Error("steering retry")
    db.exec("UPDATE turns SET stage='steer',correction='report',input='steer'")
    if (db.query(next).values(0, 0)[0][0] !== -1) throw new Error("steering job")
    const [, steer] = snapshot(root)
    db.run(save, ["-1", steer])
    if (frame.get()?.text !== "report") throw new Error("steer")
    db.exec("SAVEPOINT churn; UPDATE input_context SET epoch=-1")
    const jobs = db.query(next)
    if (jobs.values(1, 0)[0][0] !== -1 || jobs.values(-1, 1)[0][0] !== 1) throw new Error("context rotation")
    db.exec("UPDATE turns SET stage='answered'")
    const history = db.query(statement("SELECT ifnull((SELECT CASE WHEN c.steering"))
    if (history.values(0, 0)[0][0] !== 1 || history.values(1, 0)[0][0] !== -1 ||
        history.values(-1, 1)[0][0] !== 0) throw new Error("historical rotation")
    db.exec("ROLLBACK TO churn; RELEASE churn")
    db.exec(`SAVEPOINT cancellation; UPDATE turns SET stage='stop_sent';
      INSERT INTO stops(run,saved,reason) SELECT run,unixepoch(),'cancel' FROM attempts WHERE attempt=1`)
    if (!db.query("SELECT 1 FROM turns WHERE stage='stop_sent'").get()) throw new Error("duplicate stop lost pending acknowledgement")
    db.exec("UPDATE turns SET call='tool'; UPDATE attempts SET sent=1,resolved=2 WHERE attempt=1")
    if (!db.query("SELECT 1 FROM turns WHERE stage='stop_sent'").get()) throw new Error("receipt lost pending acknowledgement")
    db.exec(`ROLLBACK TO cancellation; RELEASE cancellation;
      SAVEPOINT receipt; UPDATE turns SET stage='proposed',call='tool';
      UPDATE attempts SET sent=1,reply='summary',resolved=2 WHERE attempt=1;
      UPDATE turns SET stage='reconciled'`)
    if (!db.query("SELECT 1 FROM pair_context WHERE fresh").get()) throw new Error("lost current summary")
    db.exec("UPDATE input_context SET epoch=-1")
    if (history.values(0, 0)[0][0] !== 1) throw new Error("summary never rechecked")
    db.exec("ROLLBACK TO receipt; RELEASE receipt")
    db.exec("UPDATE turns SET stage='answered',answered_input='steer',answer='summary'")
    return { root, db, event: 2, revision: 1 }
  },
  act(app, { op }, ctx) {
    const { root, db } = app
    const id = ++app.event
    if (op === "restore") db.exec("BEGIN; UPDATE grants SET enabled=0; UPDATE grants SET enabled=1; COMMIT")
    if (op === "rule" || op === "private") {
      deliver(root, id, op === "rule" ? "ask first" : "private-marker", op === "rule" ? "a" : "b")
      db.run("UPDATE provenance SET mandatory=1 WHERE run=(SELECT run FROM deliveries WHERE event=?)", [id])
    }
    if (op === "hit" || op === "miss") deliver(root, id, op === "hit" ? "report weekly" : "other")
    if (op === "correct") deliver(root, id, "inspect replacement", "a", 2, app.revision++)
    if (op === "expire") db.run("UPDATE provenance SET observed=1,expires=2 WHERE run IN (SELECT run FROM deliveries WHERE case_id=2)")
    const rows = snapshot(root)
    for (const [i, row] of rows.entries()) {
      if (decode(row).text?.includes("private-marker")) throw new Error("private evidence")
      if (decode(row).token) db.run(ctx.bug === "reuse" ? reuse : save, [i ? "-1" : "1", row])
    }
    return null
  },
  observe({ db }) {
    const fresh = db.query<{ steering: number }, []>("SELECT steering FROM fresh_context ORDER BY steering")
      .all().map(row => row.steering)
    const visible = db.query("SELECT visible_answer FROM visible_turns").values()[0][0] === "summary"
    return { fresh, visible }
  },
  close({ db, root }) {
    db.close()
    rmSync(root, { recursive: true, force: true })
  },
})

type State = { prompt: boolean; steer: boolean; event: string; expired: boolean }
export default test<Action, State, { reader: typeof reader }>({
  id: "context", bug: "reuse", maxSteps: 8, hosts: { reader },
  state: () => ({ prompt: true, steer: true, event: "", expired: false }),
  cover: { rule: 0, hit: 0, miss: 0, private: 0, restore: 0, correct: 0, expire: 0, restart: 0 },
  choices() {
    const ops: Action["op"][] = ["rule", "private", "hit", "miss", "restore", "correct", "expire", "restart"]
    return ops.map(op => choice({ op }))
  },
  act(w, action) { w.hosts.reader.send(action) },
  reply({ state }, { action: { op } }) {
    if (op === "restore" || op === "rule" || (op === "correct" && state.expired)) state.prompt = state.steer = false
    if (op === "correct" || op === "expire") state.prompt = false
    if (op === "expire") state.expired = true
    if (op === "hit") state.steer = false
    state.event = op
  },
  check(w) {
    if (w.state.event) w.collect(w.state.event)
    expect(w.snapshots.reader, "input-dependencies").toEqual({
      fresh: [...(w.state.prompt ? [0] : []), ...(w.state.steer ? [1] : [])],
      visible: w.state.prompt && w.state.steer,
    })
  },
})
