// Read-only view of the adopted assistant's existing structured snapshot.
// It exposes only permitted tracked projects and bounded evidence fields.
export type StatusSource = {
  source: string
  revision: number
  identity: string
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown) => typeof value === "string" && value ? value : null
const integer = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null
const age = (timestamp: number | null, now: number) =>
  timestamp === null ? null : Math.max(0, now - timestamp)

const serviceUnavailable = "OpenCode service unavailable or timed out."
const handoffStates = new Set(["paused", "reserved", "accepted", "queued", "observed"])

function projectStatus(state: string, execution: string, reason: string, verified: string | null, background: boolean, activeChildren: number | "unknown") {
  if (verified) return "verified"
  if (state === "cancelled") return "stopped"
  if (state === "unavailable") {
    if (reason === serviceUnavailable || reason.startsWith(`${serviceUnavailable.slice(0, -1)} (`)) return "offline"
    // Earlier installed versions persisted a confirmation hold on worktree moves.
    if (reason.includes("worktree") || reason.includes("confirmation")) return "waiting"
    return "unknown"
  }
  if (state === "pending" || state === "review" || background) return "waiting"
  if (execution === "running" || (typeof activeChildren === "number" && activeChildren > 0)) return "running"
  if (state === "active" && execution === "idle") return "idle"
  return "unknown"
}

export function projectStatuses(brief: string, sources: readonly StatusSource[], now = Date.now()) {
  let parsed: unknown
  try {
    parsed = JSON.parse(brief)
  } catch {
    throw Error("Malformed project snapshot")
  }
  if (!record(parsed) || !Array.isArray(parsed.responsibilities)) throw Error("Malformed project snapshot")
  const projects = parsed.responsibilities.map(raw => {
    if (!record(raw) || typeof raw.project !== "number" || typeof raw.task !== "string" ||
        typeof raw.state !== "string" || typeof raw.execution !== "string") {
      throw Error("Malformed project status")
    }
    const revision = raw.project
    const service = typeof raw.service === "string" ? raw.service : "local"
    const owner = typeof raw.owner === "string" ? raw.owner : service === "local" ? "local" : "external"
    const identity = sources.find(source => source.revision === revision)?.identity ?? ""
    const background = raw.background === true || raw.background === 1
    const reason = text(raw.reason) ?? (raw.state === "pending"
      ? background ? "A background job is running or awaiting collection." : "The project inbox has pending input."
      : "")
    const activeChildren = integer(raw.active_children) !== null && integer(raw.active_children)! >= 0
      ? integer(raw.active_children)! : "unknown"
    const totalChildren = integer(raw.total_children) !== null && integer(raw.total_children)! >= 0
      ? integer(raw.total_children)! : "unknown"
    const workerState = activeChildren === "unknown" || totalChildren === "unknown"
      ? "unknown"
      : activeChildren > 0 ? "active" : totalChildren > 0 ? "inactive" : "never"
    const action = text(raw.action)
    const verified = text(raw.verified_outcome)
    const evidence = text(raw.evidence)
    const missing = text(raw.missing)
    const checked = integer(raw.checked_ms)
    const observed = integer(raw.observed_ms)
    const actionSeen = integer(raw.action_seen_ms)
    const verifiedAt = integer(raw.verified_ms)
    const status = projectStatus(raw.state, raw.execution, reason, verified, background, activeChildren)
    const expected = verified || raw.state === "cancelled" ? null : missing ?? (action ? "verified outcome" : "action")
    const latest = verified
      ? { kind: "verified_outcome", id: verified, age_ms: age(verifiedAt, now) }
      : action
        ? { kind: "action", id: action, age_ms: age(actionSeen, now) }
        : evidence
          ? { kind: "evidence", id: evidence, age_ms: age(observed ?? checked, now) }
          : null
    return {
      project: revision,
      task: raw.task,
      service,
      owner,
      ...(typeof raw.source === "string" && raw.source ? { source: raw.source } : {}),
      project_identity: identity,
      status,
      state: raw.state,
      execution: raw.execution,
      lead_activity: raw.execution,
      active_children: activeChildren,
      total_children: totalChildren,
      worker_state: workerState,
      background,
      handoff_state: typeof raw.handoff_state === "string" && handoffStates.has(raw.handoff_state) ? raw.handoff_state : null,
      outstanding: raw.outstanding === true || raw.outstanding === 1,
      expected,
      missing,
      evidence,
      action,
      verified_outcome: verified,
      reason,
      latest_evidence: latest,
      checked_ms: checked,
      checked_age_ms: age(checked, now),
      observed_ms: observed,
      observed_age_ms: age(observed, now),
      action_age_ms: age(actionSeen, now),
      verified_age_ms: age(verifiedAt, now),
      reports: Array.isArray(raw.reports) ? raw.reports : [],
    }
  })
  return {
    identity: typeof parsed.identity === "string" ? parsed.identity : "Broski, personal assistant",
    fresh: true,
    checked_ms: now,
    projects,
  }
}
