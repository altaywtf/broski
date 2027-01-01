import { strict as assert } from "node:assert"
import { renameSync, rmSync, writeFileSync } from "node:fs"
import { conversationLink, conversationMarkdown } from "../links"

const T = 1_700_000_000_000
const row = (overrides: Record<string, unknown> = {}) => ({
  source: "ses_local",
  project: 1,
  task: "check work",
  checked_ms: T - 50,
  owner: "local",
  service: "local",
  execution: "idle",
  observed_ms: T - 50,
  action: "msg_action",
  action_seen_ms: T - 40,
  verified_outcome: null,
  verified_ms: null,
  outstanding: 1,
  missing: "verified outcome",
  state: "active",
  evidence: null,
  reason: "",
  background: 0,
  active_children: 0,
  total_children: 0,
  reports: [],
  ...overrides,
})

const brief = (responsibilities: unknown[]) => JSON.stringify({
  identity: "Broski, personal assistant",
  responsibilities,
})

// Replay older CLI responses through OpenCode's installed broski_projects tool.
// Only --refresh is substituted; the adopted conversation and grants stay real.
export async function replayStatus(dir: string, local: number, external: number,
  identity: (revision: number) => string, read: () => Promise<{ checked_ms: number; projects: Record<string, unknown>[] }>,
  sourceOf: (revision: number) => string) {
  const bin = `${dir}/bin/broski`
  const expectedConversation = (revision: number, name: string) => {
    const parts = JSON.parse(identity(revision)) as [string, string, number, string, string]
    const link = conversationLink({ source: sourceOf(revision), created: parts[2], hostname: parts[1] })
    return conversationMarkdown(name, link)
  }
  const replay = async (rows: unknown[]) => {
    writeFileSync(`${dir}/snapshot.json`, brief(rows), { mode: 0o600 })
    return read()
  }
  renameSync(bin, `${bin}.real`)
  try {
    writeFileSync(bin, `#!/bin/sh
if [ "$1" = --refresh ]; then
  cat >/dev/null
  exec cat "$HOME/snapshot.json"
fi
exec "$0.real" "$@"
`, { mode: 0o700 })
    // One answer describes ten in full.
    const result = await replay([
      row({ project: local }),
      row({ project: 2, background: 1, execution: "idle", state: "pending" }),
      row({ project: 3, state: "cancelled", outstanding: 0, evidence: "msg_cancel", action: null, missing: null }),
      row({ project: 4, state: "active", execution: "running", action: null, missing: null }),
      row({ project: 5, state: "active", verified_outcome: "msg_action", verified_ms: T - 20, outstanding: 0, missing: null }),
      row({ project: 6, state: "unavailable", execution: "unknown", reason: "OpenCode service unavailable or timed out.", handoff_state: "reserved" }),
    ])
    const rest = await replay([
      row({ project: 7, state: "unavailable", execution: "unknown", reason: "" }),
      row({ project: 8, state: "active", execution: "idle", active_children: 2, total_children: 3 }),
      row({ project: 9, state: "active", execution: "idle", active_children: "unknown", total_children: 2 }),
      row({ project: 10, state: "active", execution: "idle", active_children: 0, total_children: 2 }),
      row({ project: 11, state: "active", execution: "idle", active_children: 0, total_children: 0 }),
      row({ project: 12, background: 0, execution: "idle", state: "pending" }),
    ])
    const projects = [...result.projects, ...rest.projects]
    assert.deepEqual(projects.map(project => project.status), [
      "idle", "waiting", "stopped", "running", "verified", "offline", "unknown", "running", "idle", "idle", "idle", "waiting",
    ])
    const [first, background, stopped, , verified, offline, , busy, unknown, idle, empty] = projects
    const elapsed = result.checked_ms - T
    assert(Number.isSafeInteger(elapsed) && elapsed >= 0)
    const check = (actual: Record<string, unknown>, expected: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, key)
    }
    check(first, {
      conversation: expectedConversation(local, "check work"),
      expected: "verified outcome",
      background: false,
      latest_evidence: { kind: "action", id: "msg_action", age_ms: elapsed + 40 },
      checked_age_ms: elapsed + 50,
      lead_activity: "idle", active_children: 0, total_children: 0, worker_state: "never",
    })
    check(background, { background: true, execution: "idle", state: "pending" })
    assert.match(String(background.reason), /background job/)
    assert.match(String(projects[11].reason), /inbox/)
    check(busy, { lead_activity: "idle", active_children: 2, total_children: 3, worker_state: "active" })
    check(unknown, { lead_activity: "idle", active_children: "unknown", total_children: 2, worker_state: "unknown" })
    check(idle, { active_children: 0, total_children: 2, worker_state: "inactive" })
    check(empty, { active_children: 0, total_children: 0, worker_state: "never" })
    check(stopped, { expected: null, latest_evidence: { kind: "evidence", id: "msg_cancel", age_ms: elapsed + 50 } })
    check(verified, {
      expected: null, verified_outcome: "msg_action",
      latest_evidence: { kind: "verified_outcome", id: "msg_action", age_ms: elapsed + 20 },
    })
    assert.equal(offline.reason, "OpenCode service unavailable or timed out.")
    assert.equal(offline.handoff_state, "reserved")
    assert.equal(first.handoff_state, null)
    const remote = await replay([
      row({ project: external, service: "external", owner: "build-owner", source: null, command: "fixture-hidden", credential: "fixture-hidden", handoff_state: "paused" }),
    ])
    check(remote.projects[0], {
      conversation: expectedConversation(external, "check work"),
      handoff_state: "paused",
      status: "idle",
      lead_activity: "idle",
      active_children: 0,
      total_children: 0,
      worker_state: "never",
    })
    for (const field of ["project", "owner", "service", "source", "project_identity"]) {
      assert(!(field in remote.projects[0]), `Unexpected ${field} field`)
      assert(!(field in first), `Unexpected ${field} field`)
    }
    assert(!/command|credential|fixture-hidden/.test(JSON.stringify(remote)), "Unexpected raw status field")

    const renamed = await replay([
      row({ project: local, conversation: "Renamed build", title: "Renamed build", task: "old task" }),
    ])
    check(renamed.projects[0], {
      conversation: expectedConversation(local, "Renamed build"),
    })
  } finally {
    renameSync(`${bin}.real`, bin)
    rmSync(`${dir}/snapshot.json`, { force: true })
  }
}
