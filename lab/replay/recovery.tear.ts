import { choice, expect, host, test } from "@anomaly/tear/mbt"
import { Database } from "bun:sqlite"
import { Schema } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { intake, start } from "./control"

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
