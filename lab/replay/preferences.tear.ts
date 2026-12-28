import { choice, expect, host, test } from "@anomaly/tear/mbt"
import { Database } from "bun:sqlite"
import { Schema } from "effect"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const binary = Schema.decodeUnknownSync(Schema.String)(process.env.BROSKI)
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  kind: Schema.String, length: Schema.String, reason: Schema.String, revision: Schema.Number,
  reference: Schema.String,
})))
const stale = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ kind: Schema.Literal("stale") })))
const phrases = {
  like: "I liked the short reply.", correct: "I liked the detailed reply.",
  replay: "I liked the short reply.", reject: "Reject inferred short replies.",
  set: "Use detailed replies for this agent.", undo: "Undo my detailed setting.",
  brief: "Use short replies for this agent.", undoBrief: "Undo my short setting.",
  mixed: "I liked the short reply.", promote: "Use short replies for this agent.", late: "Undo my detailed setting.",
  lateBrief: "Undo my short setting.", lateReject: "Reject inferred short replies.",
  inspect: "Why this reply length?",
}
type Action = { op: keyof typeof phrases; id: number; case_id: number; expected: number; observed?: number }
type App = { root: string; db: Database; refs: Map<number, string> }
const initial: Action = { op: "like", id: 1, case_id: 1, expected: 0 }
const inspect: Action = { op: "inspect", id: 0, case_id: 0, expected: 0 }

function send(cwd: string, action?: Action, reference = "") {
  const input = action ? JSON.stringify({
    id: action.id, case_id: action.case_id, expected: action.expected,
    origin: "owner", original: "desk", reference, text: phrases[action.op],
  }) + "\n" : ""
  const result = spawnSync(binary, ["--preferences", "desk"], {
    cwd, env: { HOME: cwd }, input, encoding: "utf8", timeout: 3000,
  })
  if (result.status !== 0) throw result.error ?? new Error(result.stderr)
  return result.stdout
}

const owner = host<App, Action, string, string>({
  open() {
    const root = mkdtempSync(join(tmpdir(), "broski-preferences-"))
    send(root)
    const db = new Database(join(root, "broski.db"), { readwrite: true })
    db.run("INSERT INTO grants VALUES('desk','local','a','owner','private',1)")
    db.run("INSERT INTO preference_clients VALUES('desk',1,'owner','private')")
    decode(send(root, initial))
    const second = decode(send(root, { ...initial, id: 2, case_id: 2 }))
    return { root, db, refs: new Map([[2, second.reference]]) }
  },
  act({ root, db, refs }, action, ctx) {
    const reference = action.observed === undefined ? "" : refs.get(action.observed)
    if (action.observed !== undefined && !reference) throw new Error("missing observation")
    const result = send(root, action, reference)
    if (action.op === "mixed" || action.op === "promote" || action.op.startsWith("late")) return stale(result).kind
    const reply = decode(result)
    if (reply.reference && action.op !== "replay") refs.set(action.id, reply.reference)
    if (action.op === "reject" && ctx.bug === "forget") db.run("DELETE FROM preference_events WHERE op='reject'")
    return `${reply.kind}:${reply.revision}`
  },
  observe({ root }) {
    const reply = decode(send(root, inspect))
    return `${reply.reason}:${reply.length}`
  },
  close({ root, db }) {
    db.close()
    rmSync(root, { recursive: true, force: true })
  },
})

type State = { id: number; first: number; second: number; detailed: boolean; rejected: boolean;
  stack: readonly { id: number; brief: boolean }[]; inference: number; previous: number; event: string }
function effective(s: State) {
  const top = s.stack.at(-1)
  if (top) return top.brief ? "explicit:short" : "explicit:detailed"
  if (s.rejected) return "default:standard"
  return s.detailed ? "conflict:standard" : "inferred:short"
}

export default test<Action, State, { owner: typeof owner }>({
  id: "preferences", bug: "forget", maxSteps: 14, hosts: { owner },
  cover: { replay: 0, reject: 0, correct: 0, undo: 0, like: 0, set: 0, mixed: 0, late: 0 },
  state: () => ({ id: 10, first: 1, second: 1, detailed: false, rejected: false,
    stack: [], inference: 2, previous: 0, event: "" }),
  choices({ state: s }) {
    const id = s.id
    const actions: Action[] = [
      { ...initial, op: "replay" },
      { id, op: "like", case_id: 2, expected: s.second },
      { id, op: s.detailed ? "like" : "correct", case_id: 1, expected: s.first },
      { id, op: "set", case_id: id, expected: 0 },
      { id, op: "brief", case_id: id, expected: 0 },
      { id, op: "promote", case_id: 1, expected: s.first },
    ]
    const top = s.stack.at(-1)
    if (top) {
      actions.push({ id, op: "mixed", case_id: top.id, expected: 1 })
      actions.push({ id, op: top.brief ? "undoBrief" : "undo", case_id: id, expected: 0, observed: top.id })
      const old = s.stack.slice(0, -1).find(setting => setting.brief === top.brief)
      if (old) actions.push({ id, op: old.brief ? "lateBrief" : "late", case_id: id, expected: 0, observed: old.id })
    }
    if (effective(s) === "inferred:short") {
      actions.push({ id, op: "reject", case_id: id, expected: 0, observed: s.inference })
      if (s.previous) actions.push({ id, op: "lateReject", case_id: id, expected: 0, observed: s.previous })
    }
    return actions.map(a => choice(a))
  },
  act(w, action) { w.hosts.owner.send(action) },
  reply({ state: s }, { action: a }, result) {
    if (a.op === "mixed" || a.op.startsWith("late") || a.op === "promote") {
      expect(result, "stale").toEqual("stale")
      s.event = a.op === "lateBrief" ? "late" : a.op
      return
    }
    expect(result, "receipt").toEqual(a.op === "replay" ? "duplicate:1" : `preference:${a.expected + 1}`)
    s.id++
    if (a.op === "like" || a.op === "correct") {
      if (s.inference) s.previous = s.inference
      s.inference = 0
      if (a.case_id === 1) {
        s.first++
        s.detailed = a.op === "correct"
      } else s.second++
    }
    if (a.op === "reject") s.rejected = true
    if (a.op === "set" || a.op === "brief") s.stack = [...s.stack, { id: a.id, brief: a.op === "brief" }]
    if (a.op === "undo" || a.op === "undoBrief") s.stack = s.stack.slice(0, -1)
    if (effective(s) === "inferred:short" && !s.inference) s.inference = a.id
    s.event = a.op
  },
  check(w) {
    if (w.state.event) w.collect(w.state.event)
    expect(w.snapshots.owner, "owner-choice").toEqual(effective(w.state))
  },
})
