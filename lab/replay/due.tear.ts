import { choice, expect, host, test } from "@anomaly/tear/mbt"
import { Database } from "bun:sqlite"
import { Effect, Schema } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { intake, start } from "./control"

type Action = { op: "correct" | "restore" | "stop" | "wake" | "authorize"; revision: number }
type App = { root: string; db: Database; marker: number }
const rows = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ event: Schema.Number })))

const daemon = host<App, Action, string, number[]>({
  async open() {
    const root = mkdtempSync(join(tmpdir(), "broski-due-"))
    intake(root, 0)
    const db = new Database(join(root, "broski.db"), { readwrite: true })
    db.run("INSERT INTO grants VALUES('local','pipe','a','owner','private',1)")
    intake(root, 1)
    const pipe = await start(root, true)
    try {
      const reply = await pipe.send("authorize_refresh", 0)
      if (reply.kind !== "authorized") throw new Error(reply.kind)
    } finally { await pipe.kill() }
    return { root, db, marker: 100 }
  },
  async act(app, { op, revision }, ctx) {
    const { root, db } = app
    if (op === "correct") {
      intake(root, revision + 1)
      return op
    }
    if (op === "restore") {
      db.exec("BEGIN IMMEDIATE; UPDATE grants SET enabled=0; UPDATE grants SET enabled=1; COMMIT")
      return op
    }
    const pipe = await start(root, true)
    try {
      if (op === "stop") return (await pipe.send("stop", 0, revision)).kind
      if (op === "authorize") return (await pipe.send("authorize_refresh", 0, revision)).kind
      const id = ++app.marker
      intake(root, id, id, 0)
      const reply = await pipe.send("authorize_refresh", 0, 1, false, id)
      if (reply.kind !== "authorized") throw new Error(reply.kind)
    } finally { await pipe.kill() }
    const live = await start(root)
    try {
      const marker = db.query("SELECT 1 FROM refreshes JOIN deliveries USING(run) WHERE event=? AND result IS NOT NULL")
      await Effect.runPromise(Effect.gen(function* () {
        while (!marker.get(app.marker)) yield* Effect.sleep("5 millis")
      }).pipe(Effect.timeout("3 seconds")))
    } finally { await live.kill() }
    if (ctx.bug === "lose-refresh") {
      db.run("UPDATE refreshes SET result=NULL WHERE run IN (SELECT run FROM deliveries WHERE case_id=1)")
    }
    return op
  },
  observe({ db }) {
    return rows(db.query(`SELECT d.event FROM refreshes q JOIN deliveries d USING(run)
      JOIN effects e USING(run) JOIN runs r USING(run) WHERE d.case_id=1 AND e.action='refresh'
      AND e.state='completed' AND (r.state='completed' OR (r.state='stopping' AND EXISTS(
        SELECT 1 FROM stops WHERE run=r.run))) AND q.result->>'event'=d.event
      AND q.result->>'revision'=d.revision AND q.result->>'commitment'=d.body
      AND q.result->>'due'=r.due AND q.result->>'next'='operator' ORDER BY d.event`).all()).map(r => r.event)
  },
  close({ root, db }) {
    db.close()
    rmSync(root, { recursive: true, force: true })
  },
})

type History = { revision: number; phase: "new" | "authorized" | "closed"; results: number[]; event: string }
export default test<Action, History, { daemon: typeof daemon }>({
  id: "due", bug: "lose-refresh", maxSteps: 8, hosts: { daemon },
  cover: { correct: 0, restore: 0, admitted: 0, wake: 0, authorized: 0 },
  state: () => ({ revision: 1, phase: "authorized", results: [], event: "" }),
  choices({ state: { revision, phase } }) {
    const actions: Action[] = [{ op: "wake", revision }, { op: "correct", revision }]
    if (phase === "new") actions.push({ op: "authorize", revision })
    if (phase === "authorized") actions.push({ op: "stop", revision }, { op: "restore", revision })
    return actions.map(a => choice(a))
  },
  act(w, action) { w.hosts.daemon.send(action) },
  reply({ state }, { action: { op } }, output) {
    if (op === "correct") {
      state.revision++
      state.phase = "new"
    } else if (op === "authorize") {
      expect(output, "authorized-revision").toEqual("authorized")
      state.phase = "authorized"
    } else if (op === "stop" || op === "restore") {
      if (op === "stop") expect(output, "admission").toEqual("admitted")
      state.phase = "closed"
    } else if (state.phase === "authorized") {
      state.results.push(state.revision)
      state.phase = "closed"
    }
    state.event = Schema.decodeUnknownSync(Schema.String)(output)
  },
  check(w) {
    if (w.state.event) w.collect(w.state.event)
    expect(w.snapshots.daemon, "authorized-results").toEqual([...w.state.results])
  },
})
