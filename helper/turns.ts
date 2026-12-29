import { type OpenCode, Session, SessionMessage } from "@opencode/sdk/effect"
import { Database } from "bun:sqlite"
import { Deferred, Effect, Schema } from "effect"
import { writeSync } from "node:fs"
import type { Frame } from "./host"
import { matches, pin, select } from "./synthetic"
import type { Extensions } from "./registry"

type Control = Exclude<Frame, { op: "create" | "resume" }>
type Dispatch = Extract<Control, { op: "dispatch" | "steer" }>
const phase = Schema.Literals(["prepared", "running", "stopping", "idle", "completed", "unknown"])
const row = Schema.Struct({
  session: Schema.String, binding: Schema.String, prompt: Schema.String, phase,
  pin: Schema.NullOr(Schema.String),
  answered_input: Schema.NullOr(Schema.String),
  call: Schema.NullOr(Schema.String), receipt: Schema.NullOr(Schema.String), answer: Schema.NullOr(Schema.String),
})
const decode = Schema.decodeUnknownSync(row)
type Running = {
  frame: Dispatch
  intent: string
  pending: Set<Deferred.Deferred<void>>
  transport: AbortController
  titleSent?: boolean
  failed: boolean
  failure?: "quota" | "unavailable"
}
type Journal = {
  skills: Extensions["skills"]
  db: Database
  live: Map<string, Running>
  directory: string
}

export function send(frame: Frame, data: object) {
  const base = "prompt" in frame ? {
    instance: frame.instance, case: frame.case, attempt: frame.attempt, revision: frame.revision,
    audience: frame.audience, evidence: frame.evidence, session: frame.session, prompt: frame.prompt,
    provider: frame.provider, model: frame.model,
  } : {}
  const bytes = Buffer.from(JSON.stringify({ v: 1, request: frame.request, ...base, ...data }) + "\n")
  if (bytes.length > 4096 || writeSync(1, bytes) !== bytes.length) throw Error()
}

export function openJournal(path: string, directory: string, skills: Extensions["skills"]) {
  return Effect.acquireRelease(Effect.sync(() => {
    const db = new Database(path, { create: true, strict: true })
    db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS turns(
        session TEXT PRIMARY KEY, binding TEXT UNIQUE NOT NULL, prompt TEXT UNIQUE NOT NULL,
        case_id TEXT NOT NULL, revision INTEGER NOT NULL, attempt TEXT NOT NULL,
        phase TEXT NOT NULL, call TEXT, receipt TEXT, answer TEXT, pin TEXT, UNIQUE(case_id,revision,attempt)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS active_case ON turns(case_id)
        WHERE phase NOT IN ('idle','completed') OR (call IS NOT NULL AND receipt IS NULL);
      CREATE TABLE IF NOT EXISTS inputs(
        session TEXT NOT NULL, id TEXT PRIMARY KEY, submitted INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      UPDATE turns SET phase='unknown' WHERE phase IN ('running','stopping');
    `)
    if (!db.query("SELECT 1 FROM pragma_table_info('turns') WHERE name='answer'").get()) {
      db.exec("ALTER TABLE turns ADD COLUMN answer TEXT")
    }
    if (!db.query("SELECT 1 FROM pragma_table_info('turns') WHERE name='pin'").get()) {
      db.exec("ALTER TABLE turns ADD COLUMN pin TEXT")
    }
    if (!db.query("SELECT 1 FROM pragma_table_info('turns') WHERE name='answered_input'").get()) {
      db.exec("ALTER TABLE turns ADD COLUMN answered_input TEXT")
    }
    return { db, directory, skills, live: new Map<string, Running>() }
  }), journal => Effect.sync(() => journal.db.close()))
}

function read(db: Database, session: string) {
  const record = db.query("SELECT * FROM turns WHERE session=?").get(session)
  return record ? decode(record) : undefined
}

export function current(journal: Journal, session: string) {
  const active = journal.live.get(session)
  const turn = read(journal.db, session)
  if (!active || active.failure || turn?.phase !== "running" || turn.pin !== pin(active.frame)) return
  return select(active.frame)
}

function transition(db: Database, session: string, next: typeof phase.Type) {
  db.run("UPDATE turns SET phase=? WHERE session=?", [next, session])
}

export function propose(journal: Journal, session: string, call: string, extension?: string) {
  return Effect.sync(() => {
    const active = journal.live.get(session)
    if (!active || !current(journal, session) || !/^[A-Za-z0-9_-]{1,128}$/.test(call)) throw Error()
    const changed = journal.db.run(
      "UPDATE turns SET call=? WHERE session=? AND phase='running' AND call IS NULL", [call, session],
    )
    if (!changed.changes) throw Error()
    if (extension) send(active.frame, { event: "proposal", tool: extension, call })
    else { send(active.frame, { event: "proposal", tool: "record", call }) }
    return "Proposal received. External outcome unknown."
  })
}

function submit(
  host: OpenCode.Interface, journal: Journal, frame: Dispatch,
  active: Running, done: Deferred.Deferred<void>,
) {
  return Effect.gen(function* () {
    const sessionID = Session.ID.make(frame.session)
    const steering = frame.op === "steer"
    const id = SessionMessage.ID.make(steering ? frame.input : frame.prompt)
    yield* Effect.gen(function* () {
      const entry = yield* host.sessions.prompt({
        skills: journal.skills.map(({ id }) => ({ id })),
        sessionID, id, text: frame.text, resume: false, delivery: steering ? "steer" : "queue",
        metadata: { steering },
      })
      if (entry.id !== id) throw Error()
      if (!steering && current(journal, sessionID)) {
        yield* host.sessions.inbox.update({ sessionID, inboxID: id, delivery: "steer" })
      }
    }).pipe(
      Effect.onError(() => Effect.sync(() => { active.failed = true })),
      Effect.ensuring(Effect.sync(() => active.pending.delete(done)).pipe(
        Effect.andThen(Deferred.succeed(done, undefined)),
      )),
    )
    if (read(journal.db, sessionID)?.phase !== "running") return
    send(frame, { event: "accepted", input: id })
    if (steering || active.failed) return
    yield* host.experimental.session.wait({ sessionID })
    const messages = yield* host.message.list({ sessionID, limit: 8, order: "desc" })
    const inbox = yield* host.sessions.inbox.list({ sessionID })
    const last = messages.data.find(message => message.type === "assistant")
    const turn = read(journal.db, sessionID)
    if (turn?.phase !== "running") return
    if (!last || last.finish !== "stop" || active.pending.size || turn.call || inbox.length || active.failure) throw Error()
    const text = last.content.map(part => part.type === "text" ? part.text : "").join("")
    if (!text || Buffer.byteLength(JSON.stringify(text)) > 2048) throw Error()
    const input = messages.data.find(message => message.type === "user")
    if (!input || messages.data.indexOf(input) < messages.data.indexOf(last)) throw Error()
    journal.db.run("UPDATE turns SET phase='completed',answer=?,answered_input=? WHERE session=?", [text, input.id, sessionID])
    active.transport.abort()
    journal.live.delete(sessionID)
    send(frame, { event: "answer", text, input: input.id })
  })
}

function stop(host: OpenCode.Interface, journal: Journal, frame: Extract<Control, { prompt: string }>, active?: Running) {
  const sessionID = Session.ID.make(frame.session)
  const clear = Effect.gen(function* () {
    const inbox = yield* host.sessions.inbox.list({ sessionID })
    for (const item of inbox) {
      const owned = journal.db.query("SELECT 1 FROM inputs WHERE session=? AND id=? AND submitted=1")
        .get(sessionID, item.id)
      if (item.id !== read(journal.db, sessionID)?.prompt && !owned) continue
      yield* host.sessions.inbox.cancel({ sessionID, inboxID: item.id })
      send(frame, { event: "cancelled", input: item.id })
    }
  })
  return Effect.gen(function* () {
    const interrupt = host.sessions.interrupt({ sessionID, resume: false })
    const first = yield* interrupt
    send(frame, { event: "interrupt", interrupted: first.interrupted })
    yield* clear
    if (active) {
      for (const pending of [...active.pending]) yield* Deferred.await(pending)
    }
    yield* interrupt
    yield* clear
    yield* host.experimental.session.wait({ sessionID })
    const inbox = yield* host.sessions.inbox.list({ sessionID })
    const running = yield* host.sessions.active()
    if (inbox.length || running[sessionID] || active?.failed || active?.pending.size) throw Error()
    journal.live.delete(sessionID)
    transition(journal.db, sessionID, "idle")
    send(frame, { event: "idle", inbox: 0, remote: "unknown" })
  }).pipe(Effect.timeout("10 seconds"))
}

export function control(host: OpenCode.Interface, journal: Journal, frame: Control, binding: string) {
  return Effect.gen(function* () {
    const { db, live } = journal
    const { session } = frame
    const reject = () => send(frame, { event: "rejected" })
    if (!session) return reject()
    if (frame.op === "prepare") {
      const existing = read(db, session)
      if (existing?.phase === "prepared" && existing.binding === binding && existing.pin === pin(frame)) {
        return send(frame, { event: "prepared", session, prompt: existing.prompt })
      }
      const prompt = SessionMessage.ID.create()
      const result = db.run(`
        INSERT OR IGNORE INTO turns(session,binding,prompt,case_id,revision,attempt,pin,phase)
        SELECT ?,?,?,?,?,?,?,'prepared'
        WHERE NOT EXISTS(SELECT 1 FROM turns WHERE case_id=? AND revision>?)
      `, [session, binding, prompt, frame.case, frame.revision, frame.attempt, pin(frame), frame.case, frame.revision])
      if (!result.changes) return reject()
      return send(frame, { event: "prepared", session, prompt })
    }
    const turn = read(db, session)
    if (!turn || turn.binding !== binding || turn.prompt !== frame.prompt) return reject()
    const recovery = turn.pin === null && pin(frame) === "synthetic/fixture" &&
      (frame.op === "status" || frame.op === "stop" || frame.op === "reconcile")
    if (!recovery && turn.pin !== pin(frame)) return reject()
    const active = live.get(session)
    if (!active) {
      const stored = yield* host.sessions.get({ sessionID: Session.ID.make(session) }).pipe(
        Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)),
      )
      if (!stored || stored.location.directory !== journal.directory ||
          stored.metadata?.binding !== binding || stored.metadata.synthetic !== true ||
          stored.parentID || !matches(stored.model, frame) ||
          stored.metadata.pin !== (recovery ? undefined : pin(frame))) return reject()
    }
    if (frame.op === "status") {
      const superseded = db.query(`
        SELECT 1 FROM turns WHERE case_id=? AND rowid > (SELECT rowid FROM turns WHERE session=?)
      `).get(frame.case, session)
      return send(frame, {
        event: "status", phase: turn.phase, call: turn.call, receipt: turn.receipt, pending: active?.pending.size ?? 0,
        ...(turn.phase === "completed" && turn.answer !== null && turn.answered_input !== null && !superseded
          ? { text: turn.answer, input: turn.answered_input } : {}),
      })
    }
    if (frame.op === "reconcile") {
      if (turn.phase !== "idle" || turn.call !== frame.call || turn.receipt) return reject()
      db.run("UPDATE turns SET receipt=? WHERE session=?", [frame.receipt, session])
      return send(frame, { event: "reconciled", call: frame.call, receipt: frame.receipt })
    }
    const unknown = () => Effect.sync(() => {
      if (read(db, session)?.phase !== (frame.op === "stop" ? "stopping" : "running")) return
      transition(db, session, "unknown")
      live.get(session)?.transport.abort()
      send(frame, { event: "unknown", reason: live.get(session)?.failure })
    })
    if (frame.op === "stop") {
      if (!["prepared", "running", "unknown"].includes(turn.phase)) return reject()
      transition(db, session, "stopping")
      active?.transport.abort()
      if (active) active.failed = false
      send(frame, { event: "stopping" })
      yield* stop(host, journal, frame, active).pipe(Effect.catchCause(unknown), Effect.forkScoped)
      return
    }
    const start = (input: Dispatch, running: Running) => Effect.gen(function* () {
      const done = yield* Deferred.make<void>()
      running.pending.add(done)
      yield* submit(host, journal, input, running, done).pipe(
        Effect.catchCause(unknown), Effect.forkScoped({ startImmediately: true }),
      )
    })
    if (frame.op === "dispatch") {
      if (turn.phase !== "prepared") return reject()
      const running: Running = { frame, intent: frame.prompt, pending: new Set(), failed: false, transport: new AbortController() }
      live.set(session, running)
      transition(db, session, "running")
      return yield* start(frame, running)
    }
    if (turn.phase !== "running" || !active || active.pending.size) return reject()
    if (frame.op === "reserve") {
      const input = SessionMessage.ID.create()
      db.run("INSERT INTO inputs(session,id) VALUES(?,?)", [session, input])
      return send(frame, { event: "reserved", input })
    }
    if (frame.op === "steer") {
      const claimed = db.run("UPDATE inputs SET submitted=1 WHERE session=? AND id=? AND submitted=0", [session, frame.input])
      if (!claimed.changes) return reject()
      active.intent = frame.input
      yield* start(frame, active)
    }
  })
}
