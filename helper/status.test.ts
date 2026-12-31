import { describe, expect, test } from "bun:test"
import { projectStatuses } from "./status"

const T = 1_900_000_000_000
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

const sources = [{ source: "ses_local", revision: 1, identity: "[\"local\",\"host\",1,\"prj\",\"/work\"]" }]

describe("project status snapshot", () => {
  test("derives verified, stopped, waiting, running, idle, offline and unknown distinctly", () => {
    const result = projectStatuses(brief([
      row({ project: 1 }),
      row({ project: 2, background: 1, execution: "idle", state: "pending" }),
      row({ project: 3, state: "cancelled", outstanding: 0, evidence: "msg_cancel", action: null, missing: null }),
      row({ project: 4, state: "active", execution: "running", action: null, missing: null }),
      row({ project: 5, state: "active", verified_outcome: "msg_action", verified_ms: T - 20, outstanding: 0, missing: null }),
      row({ project: 6, state: "unavailable", execution: "unknown", reason: "OpenCode service unavailable or timed out." }),
      row({ project: 7, state: "unavailable", execution: "unknown", reason: "" }),
      row({ project: 8, state: "active", execution: "idle", active_children: 2, total_children: 3 }),
      row({ project: 9, state: "active", execution: "idle", active_children: "unknown", total_children: 2 }),
      row({ project: 10, state: "active", execution: "idle", active_children: 0, total_children: 2 }),
      row({ project: 11, state: "active", execution: "idle", active_children: 0, total_children: 0 }),
    ]), sources, T)
    expect(result.projects.map(project => project.status)).toEqual([
      "idle", "waiting", "stopped", "running", "verified", "offline", "unknown", "running", "idle", "idle", "idle",
    ])
    expect(result.projects[0]).toMatchObject({
      project_identity: sources[0]!.identity,
      expected: "verified outcome",
      background: false,
      latest_evidence: { kind: "action", id: "msg_action", age_ms: 40 },
      checked_age_ms: 50,
    })
    expect(result.projects[0]).toMatchObject({ lead_activity: "idle", active_children: 0, total_children: 0, worker_state: "never" })
    expect(result.projects[1]).toMatchObject({ background: true, execution: "idle", state: "pending" })
    expect(result.projects[7]).toMatchObject({ lead_activity: "idle", active_children: 2, total_children: 3, worker_state: "active" })
    expect(result.projects[8]).toMatchObject({ lead_activity: "idle", active_children: "unknown", total_children: 2, worker_state: "unknown" })
    expect(result.projects[9]).toMatchObject({ active_children: 0, total_children: 2, worker_state: "inactive" })
    expect(result.projects[10]).toMatchObject({ active_children: 0, total_children: 0, worker_state: "never" })
    expect(result.projects[2]).toMatchObject({ expected: null, latest_evidence: { kind: "evidence", id: "msg_cancel" } })
    expect(result.projects[4]).toMatchObject({
      expected: null, verified_outcome: "msg_action",
      latest_evidence: { kind: "verified_outcome", id: "msg_action", age_ms: 20 },
    })
    expect(result.projects[5]?.reason).toBe("OpenCode service unavailable or timed out.")
  })

  test("keeps external identities separated and omits disallowed raw fields", () => {
    const external = { source: "ses_external", revision: 2, identity: "[\"dev:ino\",\"host\",1,\"prj\",\"/remote\"]" }
    const result = projectStatuses(brief([
      row({ project: 2, service: "external", owner: "build-owner", source: null }),
    ]), [...sources, external], T)
    expect(result.projects[0]).toMatchObject({
      project_identity: external.identity,
      service: "external",
      owner: "build-owner",
      status: "idle",
      lead_activity: "idle",
      active_children: 0,
      total_children: 0,
      worker_state: "never",
    })
    expect(result.projects[0]).not.toHaveProperty("source")
    expect(JSON.stringify(result)).not.toContain("command")
    expect(JSON.stringify(result)).not.toContain("credential")
  })
})
