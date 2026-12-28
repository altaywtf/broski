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
})))
const phrases = {
  like: "I liked the short reply.", correct: "I liked the detailed reply.",
  replay: "I liked the short reply.", reject: "Reject inferred short replies.",
  set: "Use detailed replies for this agent.", undo: "Undo my detailed setting.",
  inspect: "Why this reply length?",
}
type Action = { op: keyof typeof phrases; id: number; case_id: number; expected: number }
type App = { root: string; db: Database }
const initial: Action = { op: "like", id: 1, case_id: 1, expected: 0 }

function send(cwd: string, action?: Action) {
  const input = action ? JSON.stringify({
    id: action.id, case_id: action.case_id, expected: action.expected,
    origin: "owner", text: phrases[action.op],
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
    return { root, db }
  },
  act({ root, db }, action, ctx) {
    const reply = decode(send(root, action))
    if (action.op === "reject" && ctx.bug === "forget") db.run("DELETE FROM preference_events WHERE op='reject'")
    return `${reply.kind}:${reply.revision}`
  },
  observe({ root }) {
    const reply = decode(send(root, { op: "inspect", id: 0, case_id: 0, expected: 0 }))
    return `${reply.reason}:${reply.length}`
  },
  close({ root, db }) {
    db.close()
    rmSync(root, { recursive: true, force: true })
  },
})

type State = { id: number; first: number; second: number; detailed: boolean; rejected: boolean; explicit: boolean; event: string }
function effective(s: State) {
  if (s.explicit) return "explicit:detailed"
  if (s.rejected || !s.second) return "default:standard"
  return s.detailed ? "conflict:standard" : "inferred:short"
}

export default test<Action, State, { owner: typeof owner }>({
  id: "preferences", bug: "forget", maxSteps: 10, hosts: { owner },
  cover: { replay: 0, reject: 0, correct: 0, undo: 0, like: 0, set: 0 },
  state: () => ({ id: 10, first: 1, second: 0, detailed: false, rejected: false, explicit: false, event: "" }),
  choices({ state: s }) {
    const id = s.id
    const actions: Action[] = [
      { ...initial, op: "replay" },
      { id, op: "like", case_id: 2, expected: s.second },
      { id, op: s.detailed ? "like" : "correct", case_id: 1, expected: s.first },
      { id, op: s.explicit ? "undo" : "set", case_id: id, expected: 0 },
    ]
    if (effective(s) === "inferred:short") actions.push({ id, op: "reject", case_id: id, expected: 0 })
    return actions.map(a => choice(a))
  },
  act(w, action) { w.hosts.owner.send(action) },
  reply({ state: s }, { action: a }, result) {
    expect(result, "receipt").toEqual(a.op === "replay" ? "duplicate:1" : `preference:${a.expected + 1}`)
    s.id++
    if (a.op === "like" || a.op === "correct") {
      if (a.case_id === 1) {
        s.first++
        s.detailed = a.op === "correct"
      } else s.second++
    }
    if (a.op === "reject") s.rejected = true
    if (a.op === "set" || a.op === "undo") s.explicit = a.op === "set"
    s.event = a.op
  },
  check(w) {
    if (w.state.event) w.collect(w.state.event)
    expect(w.snapshots.owner, "owner-choice").toEqual(effective(w.state))
  },
})
