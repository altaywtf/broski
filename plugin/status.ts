import { conversationMarkdown, conversationName, grantLink } from "./links"

// Read-only view of the adopted assistant's existing structured snapshot.
// It exposes only permitted tracked conversations and bounded evidence fields.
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
export const movedReason = "Conversation moved to another project or directory. Confirm its location before tracking it again."
const handoffStates = new Set(["paused", "reserved", "accepted", "queued", "observed"])

function projectStatus(state: string, execution: string, reason: string, verified: string | null, background: boolean, activeChildren: number | "unknown") {
  if (state === "unavailable" && reason === movedReason) return "moved"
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

/** How many conversations one answer describes in full. OpenCode cuts off a tool's answer at 50 KB, and a turn pays for each. */
export const detailLimit = 10
/** The rows to describe in full: what needs attention first, finished work last, and the newest first among equals. */
export const inFull = (rows: readonly Record<string, unknown>[]) => {
  const urgency = (row: Record<string, unknown>) =>
    row.state === "cancelled" ? 4
    : row.state === "review" || row.state === "pending" || row.execution === "running" || Number(row.active_children) > 0 ? 0
    : row.verified_outcome ? 4
    : row.state === "unavailable" ? 1
    : row.missing === "admission" || row.missing === "delivery" ? 2 : 3
  return new Set(rows.map((row, index) => ({ row, index, rank: urgency(row) }))
    .sort((a, b) => a.rank - b.rank || b.index - a.index).slice(0, detailLimit).map(({ row }) => row))
}

export function projectStatuses(brief: string, sources: readonly StatusSource[], now = Date.now(), fresh = true,
  only?: ReadonlySet<string>) {
  let parsed: unknown
  try {
    parsed = JSON.parse(brief)
  } catch {
    throw Error("Malformed project snapshot")
  }
  if (!record(parsed) || !Array.isArray(parsed.responsibilities)) throw Error("Malformed project snapshot")
  const rows = parsed.responsibilities.filter(raw => !record(raw) || (raw.state !== "archived" &&
    (!only || (typeof raw.session === "string" && only.has(raw.session)))))
  const full = inFull(rows.filter(record))
  const others: Record<string, number> = {}
  const projects = rows.flatMap(raw => {
    if (!record(raw) || typeof raw.project !== "number" || typeof raw.task !== "string" ||
        typeof raw.state !== "string" || typeof raw.execution !== "string") {
      throw Error("Malformed project status")
    }
    const revision = raw.project
    const source = sources.find(item => item.revision === revision)
    const name = conversationName(text(raw.title), raw.task)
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
    if (!full.has(raw)) {
      others[status] = (others[status] ?? 0) + 1
      return []
    }
    return {
      conversation: conversationMarkdown(name, source && grantLink(source)),
      task: raw.task,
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
    fresh,
    checked_ms: now,
    projects,
    // Each of them has a line in the turn's own list.
    ...Object.keys(others).length ? { others } : {},
  }
}
