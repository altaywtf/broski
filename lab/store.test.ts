import { Database } from "bun:sqlite"
import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = "ses_home"
let root: string

function runCli(args: string[], input?: unknown, status = 0) {
  const result = spawnSync("./broski", args, {
    env: { HOME: root, TMPDIR: root, XDG_DATA_HOME: `${root}/data`, XDG_CONFIG_HOME: `${root}/config` },
    encoding: "utf8",
    input: JSON.stringify(input),
  })
  if (result.error) throw result.error
  expect(result.status, `${args[0]}: ${result.stderr}${result.stdout}`).toBe(status)
  return result
}

function cli(args: string[], input?: unknown, status = 0) {
  return runCli(args, input, status).stdout.trim()
}

const reasonOf = (result: ReturnType<typeof runCli>) =>
  /^broski-reason: ([a-z-]+)$/m.exec(result.stderr)?.[1]

// Bun has no flock API. A tiny child process opens the lock path and calls
// libc flock through bun:ffi, which works on macOS (libSystem) and Linux (libc).
const lockScript = `
import { openSync } from "node:fs"
import { dlopen, FFIType } from "bun:ffi"
const [path, hold] = process.argv.slice(1)
const names = process.platform === "darwin"
  ? ["libSystem.B.dylib", "libc.dylib", "libSystem"]
  : ["libc.so.6", "libc.so"]
let lib
for (const name of names) {
  try {
    lib = dlopen(name, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } })
    break
  } catch {}
}
if (!lib) { process.stderr.write("No libc for flock\\n"); process.exit(1) }
const fd = openSync(path, "r")
if (lib.symbols.flock(fd, 2 | 4) !== 0) { process.stderr.write("flock failed\\n"); process.exit(1) }
process.stdout.write("locked\\n")
await Bun.sleep(Number(hold))
`
async function holdLock(path: string, ms: number) {
  const child = Bun.spawn([process.execPath, "-e", lockScript, path, String(ms)], {
    stdout: "pipe", stderr: "pipe",
  })
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (!text.includes("\n")) {
    const { value, done } = await reader.read()
    if (done) throw Error(`Lock helper exited early: ${await new Response(child.stderr).text()}`)
    text += decoder.decode(value)
  }
  reader.releaseLock()
  return child
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "broski-store-")))
  // The standalone verify binary initializes the store before looking for the packaged plugin.
  expect(cli(["setup"], undefined, 2)).toStartWith("Store ready.")
  cli(["adopt", home])
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

const sources = () => JSON.parse(cli(["--sources", home]))
const brief = () => {
  const output = cli(["brief"])
  return output.slice(output.indexOf("\n") + 1)
}
const rows = () => JSON.parse(brief()).responsibilities

test("local reservation retains its message and delivery progress through an offline hold", () => {
  const source = "ses_local"
  const route = () => JSON.parse(cli(["--route", source]))
  const row = () => rows().find((r: { session: string }) => r.session === source)
  cli(["track", source, "Review"])
  cli(["track", "ses_other", "Independent"])
  const { revision, generation } = route()
  const notice = { revision, kind: "handoff", topic: "general", message: "msg_original" }
  const receipt = "msg_received"
  expect(row().handoff_state).toBeNull()
  cli(["--notice", source], notice)
  cli(["--notice", source], { ...notice, message: "msg_duplicate" }, 2)
  expect(sources().find((r: { source: string }) => r.source === source).attempt).toBe(notice.message)
  expect(route()).toMatchObject({ attempt: notice.message, receipt: null })
  expect(row().handoff_state).toBe("reserved")

  const offline = { source, revision, generation, coverage: "unavailable", reason: "offline" }
  cli(["--sync", home], [offline])
  expect(row()).toMatchObject({ state: "unavailable", reports: null, handoff_state: "reserved" })
  cli(["--admitted", source], { ...notice, receipt })
  expect(route().receipt).toBe(receipt)
  expect(row().handoff_state).toBe("accepted")
  for (const state of ["queued", "observed"]) {
    cli(["--sync", home], [{ ...offline, generation: route().generation, deliveries: [{ id: receipt, state }] }])
    expect(row()).toMatchObject({ state: "unavailable", reports: null, handoff_state: state })
  }
  expect(rows().find((r: { session: string }) => r.session === "ses_other").handoff_state).toBeNull()
})

test("remote pause is idempotent and resume permits one attempt on the matching revision", () => {
  const source = "ses_remote"
  const assignment = "Check build"
  cli(["track", source, assignment, "https://fixture.invalid", "fixture", "1", "/project", "remote", "fixture"])
  const [{ revision, generation, owner }] = sources()
  const identity = "fixture"
  const update = { source, revision, generation, identity, coverage: "current" }
  cli(["--sync", home], [update])
  const attempt = { revision, owner, identity, assignment, home, message: "msg_first" }
  const reserve = ["--handoff-remote", source]
  for (let i = 0; i < 2; i++) {
    cli(["handoff-remote", source, "off"])
    expect(sources()[0].remote_handoff).toBe("paused")
    expect(rows()[0].handoff_state).toBe("paused")
    cli(reserve, attempt, 2)
  }
  cli(["--sync", home], [{ ...update, generation: generation + 1, coverage: "unavailable" }])
  expect(rows()[0]).toMatchObject({ state: "unavailable", handoff_state: "paused" })
  cli(["--sync", home], [{ ...update, generation: generation + 2 }])
  cli(["handoff-remote", source, "on"])
  expect(sources()[0].remote_handoff).toBe("authorized")
  cli(reserve, { ...attempt, revision: revision + 1 }, 2)
  expect(JSON.parse(cli(reserve, attempt))).toMatchObject({ revision, assignment })
  cli(reserve, { ...attempt, message: "msg_second" }, 2)
  expect(sources()[0]).toMatchObject({ remote_handoff: "attempted", attempt: attempt.message })
  expect(rows()[0].handoff_state).toBe("reserved")
})

test("notice refusals report their machine reason without writing", () => {
  const find = (source: string) => sources().find((r: { source: string }) => r.source === source)!
  const handoff = "ses_notice_handoff"
  cli(["track", handoff, "Handoff"])
  const revision = find(handoff).revision
  const notice = { revision, kind: "handoff", topic: "general", message: "msg_original" }
  cli(["--notice", handoff], notice)
  let before = { sources: sources(), rows: rows() }
  let result = runCli(["--notice", handoff], { ...notice, message: "msg_duplicate" }, 2)
  expect(reasonOf(result)).toBe("reserved")
  expect({ sources: sources(), rows: rows() }).toEqual(before)
  cli(["--admitted", handoff], { ...notice, receipt: "msg_received" })
  before = { sources: sources(), rows: rows() }
  result = runCli(["--notice", handoff], { ...notice, message: "msg_after" }, 2)
  expect(reasonOf(result)).toBe("admitted")
  expect({ sources: sources(), rows: rows() }).toEqual(before)

  const review = "ses_notice_review"
  cli(["track", review, "Review"])
  cli(["--sync", home], [{
    source: review, revision: find(review).revision, generation: find(review).generation,
    coverage: "current", latest: "msg_review",
  }])
  expect(find(review).hold).toBe("review")
  expect(cli(["--route", review])).toBe("null")
  const reviewNotice = { revision: find(review).revision, kind: "handoff", topic: "general", message: "msg_handoff" }
  before = { sources: sources(), rows: rows() }
  result = runCli(["--notice", review], reviewNotice, 2)
  expect(reasonOf(result)).toBe("review")
  expect({ sources: sources(), rows: rows() }).toEqual(before)

  const cancelled = "ses_notice_cancelled"
  cli(["track", cancelled, "Cancel"])
  const cancelRevision = find(cancelled).revision
  cli(["--sync", home], [{
    source: cancelled, revision: cancelRevision, generation: find(cancelled).generation,
    coverage: "current", latest: "msg_stop", cancel: "msg_stop",
  }])
  before = { sources: sources(), rows: rows() }
  result = runCli(["--notice", cancelled], { revision: cancelRevision, kind: "handoff", topic: "general", message: "msg_handoff" }, 2)
  expect(reasonOf(result)).toBe("cancelled")
  expect({ sources: sources(), rows: rows() }).toEqual(before)

  const completed = "ses_notice_completed"
  cli(["track", completed, "Done"])
  const doneRevision = find(completed).revision
  cli(["--sync", home], [{
    source: completed, revision: doneRevision, generation: find(completed).generation,
    coverage: "current", action: "msg_action",
  }])
  cli(["verify-outcome", completed, "msg_action"])
  expect(find(completed).hold).toBe("completed")
  expect(cli(["--route", completed])).toBe("null")
  before = { sources: sources(), rows: rows() }
  result = runCli(["--notice", completed], { revision: doneRevision, kind: "handoff", topic: "general", message: "msg_handoff" }, 2)
  expect(reasonOf(result)).toBe("completed")
  expect({ sources: sources(), rows: rows() }).toEqual(before)

  const changed = "ses_notice_changed"
  cli(["track", changed, "Changed"])
  const changedRevision = find(changed).revision
  before = { sources: sources(), rows: rows() }
  result = runCli(["--notice", changed], { revision: changedRevision + 1, kind: "handoff", topic: "general", message: "msg_handoff" }, 2)
  expect(reasonOf(result)).toBe("changed")
  expect({ sources: sources(), rows: rows() }).toEqual(before)
})

test("remote handoff refusals report their machine reason without writing", () => {
  const find = (source: string) => sources().find((r: { source: string }) => r.source === source)!
  const setup = (source: string) => {
    cli(["track", source, "Check build", "https://fixture.invalid", "fixture", "1", "/project", "remote", "fixture"])
    const row = find(source)
    const project = { source, revision: row.revision, owner: row.owner, identity: "fixture", assignment: "Check build" }
    cli(["--sync", home], [{
      source, revision: project.revision, generation: row.generation, identity: project.identity, coverage: "current",
    }])
    return project
  }
  const sync = (source: string, extra: Record<string, unknown> = {}) => {
    const row = find(source)
    cli(["--sync", home], [{
      source, revision: row.revision, generation: row.generation, identity: "fixture", coverage: "current", ...extra,
    }])
  }
  const attempt = (project: ReturnType<typeof setup>, extra: Record<string, unknown> = {}) =>
    runCli(["--handoff-remote", project.source], {
      revision: project.revision, owner: project.owner, identity: project.identity,
      assignment: project.assignment, home, message: "msg_first", ...extra,
    }, 2)

  const paused = setup("ses_remote_paused")
  cli(["handoff-remote", paused.source, "off"])
  let before = { sources: sources(), rows: rows() }
  let result = attempt(paused)
  expect(reasonOf(result)).toBe("paused")
  expect({ sources: sources(), rows: rows() }).toEqual(before)

  const used = setup("ses_remote_used")
  expect(JSON.parse(cli(["--handoff-remote", used.source], {
    revision: used.revision, owner: used.owner, identity: used.identity,
    assignment: used.assignment, home, message: "msg_first",
  }))).toMatchObject({ revision: used.revision })
  before = { sources: sources(), rows: rows() }
  result = attempt(used, { message: "msg_second" })
  expect(reasonOf(result)).toBe("reserved")
  expect({ sources: sources(), rows: rows() }).toEqual(before)
  cli(["--admitted", used.source], {
    revision: used.revision, message: "msg_first", kind: "handoff", topic: "general", receipt: "msg_receipt",
  })
  before = { sources: sources(), rows: rows() }
  result = attempt(used, { message: "msg_third" })
  expect(reasonOf(result)).toBe("admitted")
  expect({ sources: sources(), rows: rows() }).toEqual(before)

  const review = setup("ses_remote_review")
  sync(review.source, { latest: "msg_review" })
  before = { sources: sources(), rows: rows() }
  result = attempt(review)
  expect(reasonOf(result)).toBe("review")
  expect({ sources: sources(), rows: rows() }).toEqual(before)

  const cancelled = setup("ses_remote_cancelled")
  sync(cancelled.source, { latest: "msg_stop", cancel: "msg_stop" })
  before = { sources: sources(), rows: rows() }
  result = attempt(cancelled)
  expect(reasonOf(result)).toBe("cancelled")
  expect({ sources: sources(), rows: rows() }).toEqual(before)

  const completed = setup("ses_remote_completed")
  sync(completed.source, { action: "msg_action" })
  cli(["verify-outcome", completed.source, "msg_action"])
  before = { sources: sources(), rows: rows() }
  result = attempt(completed)
  expect(reasonOf(result)).toBe("completed")
  expect({ sources: sources(), rows: rows() }).toEqual(before)

  const changed = setup("ses_remote_changed")
  before = { sources: sources(), rows: rows() }
  result = attempt(changed, { identity: "other" })
  expect(reasonOf(result)).toBe("changed")
  expect({ sources: sources(), rows: rows() }).toEqual(before)
})

test("a stale second update rolls back the first project's cancellation and identity", () => {
  cli(["track", "ses_first", "First"])
  cli(["track", "ses_second", "Second"])
  const before = sources()
  const snapshot = rows()
  const [first, second] = before
  const update = { coverage: "current", identity: "fixture" }
  const result = runCli(["--refresh", home], [
    { ...update, source: first.source, revision: first.revision, generation: first.generation, latest: "msg_stop", cancel: "msg_stop" },
    { ...update, source: second.source, revision: second.revision, generation: second.generation + 1 },
  ], 2)
  expect(reasonOf(result)).toBe("project-changed")
  expect(result.stdout.trim()).toBe("A tracked conversation changed during the check. Try again.")
  expect(sources()).toEqual(before)
  expect(rows()).toEqual(snapshot)
})

test("a project list change returns its reason without writing", () => {
  cli(["track", "ses_first", "First"])
  cli(["track", "ses_second", "Second"])
  const updates = sources().map(grant => ({
    source: grant.source, revision: grant.revision, generation: grant.generation, coverage: "current", title: "Should not save",
  }))
  cli(["untrack", "ses_second"])
  const before = sources()
  const snapshot = rows()
  const result = runCli(["--refresh", home], updates, 2)
  expect(reasonOf(result)).toBe("project-list-changed")
  expect(result.stdout.trim()).toBe("The list of tracked conversations changed during the check. Try again.")
  expect(sources()).toEqual(before)
  expect(rows()).toEqual(snapshot)
})

test("invalid project updates return their reason without writing", () => {
  cli(["track", "ses_invalid", "Invalid"])
  const before = sources()
  const snapshot = rows()
  const result = runCli(["--refresh", home], [
    { source: "ses_invalid", revision: 0, generation: 0, coverage: "current" },
  ], 2)
  expect(reasonOf(result)).toBe("invalid-data")
  expect(result.stdout.trim()).toBe("The request or private Broski store contains invalid data.")
  expect(sources()).toEqual(before)
  expect(rows()).toEqual(snapshot)
})

test("a brief writer lock wait lets a write succeed", async () => {
  cli(["track", "ses_wait", "Wait for lock"])
  const [{ revision, generation }] = sources()
  const helper = await holdLock(`${root}/data/broski/broski.writer`, 300)
  try {
    const started = Date.now()
    cli(["--refresh", home], [{
      source: "ses_wait", revision, generation, coverage: "current", title: "After wait",
    }])
    expect(Date.now() - started).toBeGreaterThanOrEqual(150)
  } finally {
    helper.kill()
    await helper.exited
  }
  expect(sources()[0].title).toBe("After wait")
})

test("a held writer lock returns busy without writing", async () => {
  cli(["track", "ses_busy", "Busy"])
  const before = sources()
  const snapshot = rows()
  const [{ revision, generation }] = before
  const helper = await holdLock(`${root}/data/broski/broski.writer`, 1500)
  try {
    const result = runCli(["--refresh", home], [{
      source: "ses_busy", revision, generation, coverage: "current", title: "Should not save",
    }], 2)
    expect(reasonOf(result)).toBe("busy")
    expect(result.stdout.trim()).toBe("Another Broski process is using the store. Try again.")
  } finally {
    helper.kill()
    await helper.exited
  }
  expect(sources()).toEqual(before)
  expect(rows()).toEqual(snapshot)
})

test("a directory lock waits briefly and reports busy when held", async () => {
  cli(["track", "ses_directory", "Directory lock"])
  const directory = `${root}/data/broski`
  const [{ revision, generation }] = sources()
  let helper = await holdLock(directory, 300)
  try {
    const started = Date.now()
    cli(["--refresh", home], [{
      source: "ses_directory", revision, generation, coverage: "current", title: "After directory wait",
    }])
    expect(Date.now() - started).toBeGreaterThanOrEqual(150)
  } finally {
    helper.kill()
    await helper.exited
  }
  expect(sources()[0].title).toBe("After directory wait")
  const before = sources()
  const snapshot = rows()
  const [grant] = before
  helper = await holdLock(directory, 1500)
  try {
    const result = runCli(["--refresh", home], [{
      source: grant.source, revision: grant.revision, generation: grant.generation,
      coverage: "current", title: "Should not save",
    }], 2)
    expect(reasonOf(result)).toBe("busy")
    expect(result.stdout.trim()).toBe("Another Broski process is using the store. Try again.")
  } finally {
    helper.kill()
    await helper.exited
  }
  expect(sources()).toEqual(before)
  expect(rows()).toEqual(snapshot)
})

test("a missing or corrupt store returns its reason without waiting for locks", async () => {
  // Waiting for either held lock would report busy instead.
  const db = `${root}/data/broski/broski.db`
  const writer = `${root}/data/broski/broski.writer`
  let helper = await holdLock(writer, 1500)
  try {
    rmSync(db, { force: true })
    rmSync(`${db}-wal`, { force: true })
    rmSync(`${db}-shm`, { force: true })
    const missing = runCli(["track", "ses_missing", "Missing"], undefined, 2)
    expect(reasonOf(missing)).toBe("store-unreadable")
    expect(missing.stdout.trim()).toBe("The private Broski store cannot be opened or read. Run broski setup.")
  } finally {
    helper.kill()
    await helper.exited
  }
  writeFileSync(db, "not a sqlite database", { mode: 0o600 })
  helper = await holdLock(`${root}/data/broski`, 1500)
  try {
    const corrupt = runCli(["track", "ses_corrupt", "Corrupt"], undefined, 2)
    expect(reasonOf(corrupt)).toBe("store-unreadable")
    expect(corrupt.stdout.trim()).toBe("The private Broski store cannot be opened or read. Run broski setup.")
  } finally {
    helper.kill()
    await helper.exited
  }
})

test("a hold ends when a check finds no unanswered message, and never rearms a spent handoff", () => {
  const source = "ses_review"
  cli(["track", source, "Finish the build"])
  const [{ revision }] = sources()
  const notice = { revision, kind: "handoff", topic: "general", message: "msg_original" }
  cli(["--notice", source], notice)
  cli(["--admitted", source], { ...notice, receipt: "msg_received" })
  const update = (latest: string, cancel = "", coverage = "current") => ({
    source, revision, generation: sources()[0].generation, coverage, latest, cancel,
  })
  const refresh = (...input: Parameters<typeof update>) => cli(["--sync", home], [update(...input)])
  refresh("msg_first")
  const stale = update("")
  refresh("msg_new")
  expect(rows()[0]).toMatchObject({ state: "review", evidence: "msg_new" })
  // An older check can't end the hold, and neither can one that couldn't read the history.
  cli(["--sync", home], [stale], 2)
  for (const coverage of ["pending", "unavailable"]) {
    refresh("", "", coverage)
    expect(rows()[0].state).toBe(coverage)
    expect(sources()[0].hold).toBe("review")
  }
  refresh("")
  expect(rows()[0]).toMatchObject({ state: "active", evidence: null, session: source, handoff_state: "accepted" })
  expect(rows()[0].reports[0].receipt).toBe("msg_received")
  cli(["--notice", source], { ...notice, message: "msg_duplicate" }, 2)
  refresh("msg_last", "msg_cancel")
  expect(rows()[0].state).toBe("cancelled")
})

test("a hold saved by an earlier version ends the same way", () => {
  const source = "ses_earlier"
  cli(["track", source, "Earlier hold"])
  const db = new Database(`${root}/data/broski/broski.db`, { readwrite: true })
  try {
    db.run("ALTER TABLE projects ADD COLUMN acknowledged TEXT")
    db.run("UPDATE projects SET coverage='current',latest='msg_steer',acknowledged='msg_steer' WHERE source=?", [source])
  } finally {
    db.close()
  }
  expect(rows()[0].state).toBe("review")
  const [{ revision, generation }] = sources()
  cli(["--sync", home], [{ source, revision, generation, coverage: "current" }])
  expect(rows()[0].state).toBe("active")
})

test("a lost handoff receipt is accepted while the user waits for an answer, without rearming the handoff", () => {
  const source = "ses_lost_receipt"
  cli(["track", source, "Recover lost receipt"])
  const notice = { revision: JSON.parse(cli(["--route", source])).revision, kind: "handoff", topic: "general", message: "msg_original" }
  const receipt = "msg_original_handoff_1"
  const update = (latest: string, cancel = "") => ({
    source, revision: notice.revision, generation: sources()[0].generation, coverage: "current", latest, cancel,
  })
  cli(["--notice", source], notice)
  expect(sources()[0].attempt).toBe(notice.message)
  cli(["--sync", home], [update("msg_steer")])
  const before = { sources: sources(), rows: rows() }
  expect(rows()[0]).toMatchObject({ state: "review", evidence: "msg_steer", handoff_state: "reserved" })
  cli(["--admitted", source], { ...notice, revision: notice.revision + 1, receipt }, 2)
  expect(sources()).toEqual(before.sources)
  expect(rows()).toEqual(before.rows)
  cli(["--admitted", source], { ...notice, receipt })
  expect(rows()[0].handoff_state).toBe("accepted")
  const after = { sources: sources(), rows: rows() }
  cli(["--admitted", source], { ...notice, receipt }, 2)
  expect(sources()).toEqual(after.sources)
  expect(rows()).toEqual(after.rows)
  cli(["--admitted", source], { ...notice, receipt: "msg_other" }, 2)
  expect(sources()).toEqual(after.sources)
  expect(rows()).toEqual(after.rows)
  cli(["--sync", home], [update("")])
  expect(rows()[0]).toMatchObject({ state: "active", handoff_state: "accepted" })
  expect(JSON.parse(cli(["--route", source]))).toMatchObject({ attempt: notice.message, receipt })
  expect(rows()[0].reports).toContainEqual(expect.objectContaining({ kind: "handoff", receipt }))
  cli(["--notice", source], { ...notice, message: "msg_duplicate" }, 2)
  expect(sources()[0]).toMatchObject({ attempt: null })
  expect(sources()[0].receipts.map((row: { id: string }) => row.id)).toEqual([receipt])
})

test("handoff admission refuses cancelled and unreserved conversations without changes", () => {
  const source = "ses_refuse_receipt"
  cli(["track", source, "Refuse stale receipt"])
  const notice = { revision: JSON.parse(cli(["--route", source])).revision, kind: "handoff", topic: "general", message: "msg_original" }
  cli(["--notice", source], notice)
  const update = (latest: string, cancel = "") => ({
    source, revision: notice.revision, generation: sources()[0].generation, coverage: "current", latest, cancel,
  })
  const unchanged = (attempt: () => void) => {
    const before = { sources: sources(), rows: rows() }
    attempt()
    expect(sources()).toEqual(before.sources)
    expect(rows()).toEqual(before.rows)
  }
  cli(["--sync", home], [update("msg_cancel", "msg_cancel")])
  unchanged(() => cli(["--admitted", source], { ...notice, receipt: "msg_received" }, 2))
  expect(rows()[0].state).toBe("cancelled")
  const other = "ses_unreserved"
  cli(["track", other, "No reservation"])
  const otherNotice = { revision: JSON.parse(cli(["--route", other])).revision, kind: "handoff", topic: "general", message: "msg_other_original" }
  unchanged(() => cli(["--admitted", other], { ...otherNotice, receipt: "msg_other_receipt" }, 2))
  cli(["untrack", other])
  cli(["--admitted", other], { ...otherNotice, receipt: "msg_other_receipt" }, 2)
})

test("refresh and saved brief retain all projects and reports beyond 64 KiB", () => {
  const task = 'Review "'.padEnd(512, '"')
  const title = "🧱".repeat(200)
  const db = new Database(`${root}/data/broski/broski.db`, { readwrite: true })
  try {
    const project = db.prepare("INSERT INTO projects(revision,slot,source,task,title,since,coverage,cancelled) VALUES (?,1,?,?,?,1,'current',?)")
    const notice = db.prepare("INSERT INTO project_notices(revision,kind,topic,message,pending) VALUES (?,?,?,?,?)")
    const admit = db.prepare("INSERT INTO admissions(revision,kind,topic,receipt,accepted) VALUES (?,?,?,?,1)")
    db.transaction(() => {
      for (let id = 1; id <= 24; id++) {
        project.run(id, `ses_${id}`, task, title, id <= 16 ? `msg_stop${id}` : null)
        if (id <= 16) continue
        // Earlier versions also stored reports here. They no longer show.
        for (const kind of ["milestone", "handoff"]) {
          notice.run(id, kind, "general", `msg_${id}_${kind}`, Number(kind === "milestone"))
          if (kind === "handoff") admit.run(id, kind, "general", `msg_received_${id}`)
        }
      }
    })()
  } finally {
    db.close()
  }

  const updates = Array.from({ length: 8 }, (_, i) => ({
    source: `ses_${17 + i}`, revision: 17 + i, generation: 0, coverage: "current",
  }))
  const refreshed = cli(["--refresh", home], updates)
  expect(Buffer.byteLength(refreshed)).toBeGreaterThan(64 * 1024)
  const internal = JSON.parse(refreshed)
  const saved = JSON.parse(brief())
  expect(saved.identity).toBe(internal.identity)
  expect(saved.responsibilities).toEqual(internal.responsibilities.map((row: Record<string, unknown>) => {
    const publicRow = { ...row }
    for (const key of ["project", "owner", "service", "source", "identity", "title"]) delete publicRow[key]
    return publicRow
  }))
  expect(saved.responsibilities).toHaveLength(24)
  for (const row of saved.responsibilities) {
    expect(row).not.toHaveProperty("project")
    expect(row).not.toHaveProperty("owner")
    expect(row).not.toHaveProperty("service")
    expect(row.session).toMatch(/^ses_/)
    expect(row.conversation).toBe(title)
  }
  for (const [i, row] of internal.responsibilities.entries()) {
    expect(row).toMatchObject({ project: i + 1, task, state: i < 16 ? "cancelled" : "active" })
    if (i < 16) continue
    expect(row.handoff_state).toBe("accepted")
    expect(row.reports).toEqual([expect.objectContaining({ kind: "handoff", receipt: `msg_received_${i + 1}` })])
  }
})

test("two hundred projects with long tasks and names are tracked, checked and shown", () => {
  const count = 200
  const task = 'Review "'.padEnd(512, '"')
  const title = "🧱".repeat(200)
  for (let id = 1; id <= count; id++) expect(cli(["track", `ses_${id}`, task])).toStartWith("Tracking.")
  const tracked = sources() as { source: string, revision: number, generation: number }[]
  expect(tracked).toHaveLength(count)
  const updates = tracked.map(({ source, revision, generation }) => ({
    source, revision, generation, coverage: "unavailable", reason: '"'.repeat(512), title,
  }))
  const refreshed = JSON.parse(cli(["--refresh", home], updates)).responsibilities
  const saved = JSON.parse(brief()).responsibilities
  for (const rows of [refreshed, saved]) {
    expect(rows).toHaveLength(count)
    expect(new Set(rows.map((row: { session: string }) => row.session)).size).toBe(count)
    expect(rows.every((row: Record<string, unknown>) => row.task === task && row.conversation === title)).toBe(true)
  }
  expect(sources()).toHaveLength(count)
}, 60_000)

test("track says which rule refused, and saves nothing", () => {
  cli(["track", "ses_taken", "First task"])
  for (const [session, task, why] of [
    [home, "Check it", "adopted conversation itself"],
    ["ses_new", " ", "not blank"],
    ["ses_new", "x".repeat(513), "513 bytes long. The limit is 512"],
    ["ses_taken", "Second task", "already has a task. Run broski untrack ses_taken"],
  ]) expect(cli(["track", session, task], undefined, 2)).toContain(why)
  expect(sources().map((row: { source: string, task: string }) => [row.source, row.task])).toEqual([["ses_taken", "First task"]])
  cli(["detach"])
  expect(cli(["track", "ses_new", "Check it"], undefined, 2)).toContain("No conversation adopted")
})

test("titles persist through refresh and survive empty or missing updates", () => {
  const source = "ses_titled"
  const task = "T".repeat(120)
  cli(["track", source, task])
  const update = (extra: Record<string, unknown> = {}) => {
    const grant = sources().find((row: { source: string }) => row.source === source)
    return { source, revision: grant.revision, generation: grant.generation, coverage: "current", ...extra }
  }
  expect(sources()[0].title).toBeNull()
  expect(JSON.parse(cli(["--route", source])).title).toBeNull()
  expect(rows()[0].conversation).toBe(task.slice(0, 80))

  cli(["--refresh", home], [update({ title: "Nightly build" })])
  expect(sources()[0].title).toBe("Nightly build")
  expect(JSON.parse(cli(["--route", source])).title).toBe("Nightly build")
  expect(rows()[0].conversation).toBe("Nightly build")

  cli(["--refresh", home], [update({ title: "" })])
  expect(sources()[0].title).toBe("Nightly build")
  expect(rows()[0].conversation).toBe("Nightly build")

  cli(["--refresh", home], [update()])
  expect(sources()[0].title).toBe("Nightly build")

  cli(["--refresh", home], [update({ title: "Renamed build" })])
  expect(sources()[0].title).toBe("Renamed build")
  expect(rows()[0].conversation).toBe("Renamed build")
  expect(rows()[0]).not.toHaveProperty("project")
  expect(rows()[0]).not.toHaveProperty("owner")
  expect(rows()[0]).not.toHaveProperty("service")
})

test("an untitled task with leading blank space still has a name", () => {
  cli(["track", "ses_blank", `${" \n\t".repeat(30)}real work`])
  expect(rows()[0].conversation).toBe("real work")
})

test("follow-up notes identify the session without its private number or task text", () => {
  const source = "ses_followed"
  cli(["track", source, "Check the nightly build"])
  const { revision, generation } = JSON.parse(cli(["--route", source]))
  cli(["--refresh", home], [{
    source, revision, generation, coverage: "current", title: "Nightly build", identity: "fixture", execution: "idle", action: "msg_action",
  }])
  expect(JSON.parse(cli(["--follow", home]))).toEqual([{
    session: source, missing: "verified outcome", receipt: null, action: "msg_action",
  }])
})

test("archived history neither competes with nor inherits the cancellation limit", () => {
  using db = new Database(`${root}/data/broski/broski.db`, { readwrite: true })
  const insert = db.prepare("INSERT INTO projects(slot,source,task,since,coverage,cancelled) VALUES (1,?,'Test',1,?,?)")
  for (let i = 0; i < 17; i++) {
    insert.run(`ses_stop${i}`, "current", `msg_stop${i}`)
    insert.run(`ses_archived${i}`, "archived", "archived")
  }
  const history = rows()
  expect(history.filter((row: { state: string }) => row.state === "archived")).toHaveLength(17)
  expect(history.filter((row: { state: string }) => row.state === "cancelled")).toHaveLength(16)
  expect(JSON.parse(cli(["--refresh", home], [])).responsibilities).toHaveLength(16)
})

test("archived retirement preserves evidence, history and status and leaves no grant or route", () => {
  const source = "ses_archive_active"
  const reviewSource = "ses_archive_review"
  cli(["track", source, "Archive the build"])
  cli(["track", reviewSource, "Archive the review"])
  const find = (grantSource: string) => sources().find((row: { source: string }) => row.source === grantSource)!
  const sourceGrant = find(source)
  const reviewGrant = find(reviewSource)

  const notice = { revision: sourceGrant.revision, kind: "handoff", topic: "general", message: "msg_original" }
  cli(["--notice", source], notice)
  cli(["--admitted", source], { ...notice, receipt: "msg_received" })
  cli(["--sync", home], [{
    source, revision: sourceGrant.revision, generation: sourceGrant.generation,
    identity: "fixture", coverage: "current", title: "Archive build", execution: "idle",
    action: "msg_action", deliveries: [{ id: "msg_received", state: "observed", action: "msg_action" }],
    active_children: 0, total_children: 1,
  }])
  cli(["--sync", home], [{
    source: reviewSource, revision: reviewGrant.revision, generation: reviewGrant.generation,
    identity: "fixture", coverage: "current", title: "Archive review", latest: "msg_wait",
  }])
  expect(rows().find((row: { session: string }) => row.session === source)).toMatchObject({
    state: "active", action: "msg_action", handoff_state: "observed",
    reports: [expect.objectContaining({ receipt: "msg_received", action: "msg_action" })],
  })

  const active = find(source)
  const review = find(reviewSource)
  cli(["--sync", home], [
    { source, revision: active.revision, generation: active.generation, coverage: "archived", identity: "fixture" },
    { source: reviewSource, revision: review.revision, generation: review.generation, coverage: "archived", identity: "fixture" },
  ])
  expect(sources()).toEqual([])
  expect(JSON.parse(cli(["--route", source]))).toBeNull()
  expect(JSON.parse(cli(["--route", reviewSource]))).toBeNull()
  expect(JSON.parse(cli(["--coordinator"])).projects).toEqual([])
  expect(JSON.parse(cli(["--refresh", home], [])).responsibilities).toEqual([])
  const archived = rows()
  expect(archived.find((row: { session: string }) => row.session === source)).toMatchObject({
    state: "archived", outstanding: 0, conversation: "Archive build", execution: "idle",
    action: "msg_action", handoff_state: "observed", evidence: null,
    active_children: 0, total_children: 1,
    reports: [expect.objectContaining({ receipt: "msg_received", action: "msg_action" })],
  })
  expect(archived.find((row: { session: string }) => row.session === reviewSource)).toMatchObject({
    state: "archived", outstanding: 0, conversation: "Archive review", evidence: "msg_wait",
  })
  expect(archived.find((row: { session: string }) => row.session === source).observed_ms)
    .not.toBeNull()

  const unchanged = { sources: sources(), rows: rows() }
  let result = runCli(["--notice", source], { ...notice, message: "msg_after" }, 2)
  expect(reasonOf(result)).toBe("cancelled")
  expect({ sources: sources(), rows: rows() }).toEqual(unchanged)

  const archivedAt = active.generation + 1
  result = runCli(["--sync", home], [{
    source, revision: active.revision, generation: archivedAt, coverage: "current", identity: "fixture",
  }], 2)
  expect(reasonOf(result)).toBe("project-list-changed")
  result = runCli(["--sync", home], [{
    source, revision: active.revision, generation: active.generation, coverage: "current", identity: "fixture",
  }], 2)
  expect(reasonOf(result)).toBe("project-changed")
  expect({ sources: sources(), rows: rows() }).toEqual(unchanged)

  cli(["track", source, "Fresh task"], undefined, 2)
  cli(["untrack", source])
  cli(["track", source, "Fresh task"])
  const fresh = find(source)
  expect(fresh.task).toBe("Fresh task")
  expect(fresh.revision).toBeGreaterThan(active.revision)
  expect(fresh.generation).toBe(0)
  expect(rows().find((row: { session: string }) => row.session === source)).toMatchObject({
    state: "unchecked", handoff_state: null, reports: null,
  })
  expect(rows().find((row: { session: string }) => row.session === reviewSource).state).toBe("archived")
  cli(["--sync", home], [{
    source, revision: fresh.revision, generation: fresh.generation, coverage: "current", identity: "fixture",
  }])
  expect(rows().find((row: { session: string }) => row.session === source).state).toBe("active")
  cli(["untrack", reviewSource])
  cli(["track", reviewSource, "Deliberate task"])
  expect(find(reviewSource).task).toBe("Deliberate task")
  expect(rows().some((row: { session: string }) => row.state === "archived")).toBe(false)
})

test("archived updates require the exact existing pin and current revision and generation", () => {
  const source = "ses_archive_guard"
  cli(["track", source, "Guard the archive"])
  const [grant] = sources()
  const unchanged = { sources: sources(), rows: rows() }
  let result = runCli(["--sync", home], [{
    source, revision: grant.revision, generation: grant.generation,
    coverage: "archived", identity: "fixture",
  }], 2)
  expect(reasonOf(result)).toBe("project-changed")
  expect({ sources: sources(), rows: rows() }).toEqual(unchanged)

  cli(["--sync", home], [{
    source, revision: grant.revision, generation: grant.generation, coverage: "current", identity: "fixture",
  }])
  const pinned = sources()[0]
  const archive = (extra: Record<string, unknown> = {}) => ({
    source, revision: pinned.revision, generation: pinned.generation,
    coverage: "archived", identity: "fixture", ...extra,
  })
  const refused = (update: Record<string, unknown>, reason: string) => {
    const before = { sources: sources(), rows: rows() }
    const failed = runCli(["--sync", home], [update], 2)
    expect(reasonOf(failed)).toBe(reason)
    expect({ sources: sources(), rows: rows() }).toEqual(before)
  }
  refused(archive({ identity: "" }), "invalid-data")
  refused(archive({ identity: "other" }), "project-changed")
  refused(archive({ generation: pinned.generation - 1 }), "project-changed")
  refused(archive({ revision: pinned.revision + 1 }), "project-list-changed")
  for (const extra of [
    { latest: "msg_latest" }, { cancel: "msg_stop" }, { reason: "moved" },
    { action: "msg_action" }, { title: "Title" }, { execution: "idle" },
    { background: true }, { active_children: 1 }, { deliveries: [{ id: "msg_receipt", state: "observed" }] },
  ]) refused(archive(extra), "invalid-data")
  refused(archive({ coverage: "moved" }), "invalid-data")

  cli(["--sync", home], [archive()])
  expect(sources()).toEqual([])
  expect(rows()[0]).toMatchObject({ state: "archived" })

  const cancelled = "ses_archive_cancelled"
  cli(["track", cancelled, "Already stopped"])
  const cancelledGrant = sources().find((row: { source: string }) => row.source === cancelled)!
  cli(["--sync", home], [{
    source: cancelled, revision: cancelledGrant.revision, generation: cancelledGrant.generation,
    coverage: "current", identity: "fixture", latest: "msg_stop", cancel: "msg_stop",
  }])
  const before = { sources: sources(), rows: rows() }
  result = runCli(["--sync", home], [{
    source: cancelled, revision: cancelledGrant.revision, generation: cancelledGrant.generation + 1,
    coverage: "archived", identity: "fixture",
  }], 2)
  expect(reasonOf(result)).toBe("project-list-changed")
  expect({ sources: sources(), rows: rows() }).toEqual(before)
})

test("moved projects stay unavailable with the plugin's reason", () => {
  const source = "ses_moved"
  cli(["track", source, "Follow the move"])
  const [grant] = sources()
  const reason = "The tracked conversation moved to another directory. Re-track it after confirming the new location."
  cli(["--sync", home], [{
    source, revision: grant.revision, generation: grant.generation, coverage: "current", identity: "fixture",
  }])
  const current = sources()[0]
  cli(["--sync", home], [{
    source, revision: current.revision, generation: current.generation,
    coverage: "unavailable", reason, identity: "fixture",
  }])
  expect(rows()[0]).toMatchObject({ state: "unavailable", reason, outstanding: 1 })
  expect(sources()[0].source).toBe(source)
  const moved = sources()[0]
  cli(["--sync", home], [{
    source, revision: moved.revision, generation: moved.generation, coverage: "current", identity: "fixture",
  }])
  expect(rows()[0]).toMatchObject({ state: "active", reason: "" })
})

test("a stale second archive update rolls back the first project's archive", () => {
  cli(["track", "ses_archive_first", "First"])
  cli(["track", "ses_archive_second", "Second"])
  const initial = sources()
  cli(["--refresh", home], initial.map((grant: {
    source: string, revision: number, generation: number,
  }) => ({
    source: grant.source, revision: grant.revision, generation: grant.generation,
    coverage: "current", identity: "fixture",
  })))
  const before = { sources: sources(), rows: rows() }
  const [first, second] = before.sources
  const result = runCli(["--refresh", home], [
    { source: first.source, revision: first.revision, generation: first.generation, coverage: "archived", identity: "fixture" },
    { source: second.source, revision: second.revision, generation: second.generation + 1, coverage: "archived", identity: "fixture" },
  ], 2)
  expect(reasonOf(result)).toBe("project-changed")
  expect({ sources: sources(), rows: rows() }).toEqual(before)
})

test("coordinator mode takes no directory and keeps one saved by an older version", () => {
  expect(cli(["coordinator", home, "on", root], undefined, 2)).toContain("Usage: broski")
  cli(["coordinator", home, "on"])
  expect(JSON.parse(cli(["--coordinator"]))).toMatchObject({ active: true, memory: "" })
  {
    using db = new Database(`${root}/data/broski/broski.db`, { readwrite: true })
    db.run("UPDATE coordinator SET memory='/synthetic/memory'")
  }
  cli(["coordinator", home, "on"])
  expect(JSON.parse(cli(["--coordinator"]))).toMatchObject({ active: true, memory: "/synthetic/memory" })
})

test("adopting again is newer, keeps tracked tasks and leaves a refused adoption alone", () => {
  const adopted = () => JSON.parse(cli(["--coordinator"])).adopted as number
  const first = adopted()
  expect(first).toBeGreaterThan(1_700_000_000)
  cli(["track", "ses_project", "keep this task"])
  cli(["adopt", home])
  expect(adopted()).toBeGreaterThan(first)
  expect(rows()).toHaveLength(1)
  const second = adopted()
  cli(["adopt", "ses_other"], undefined, 2)
  expect(adopted()).toBe(second)
})

const sourceRow = (source: string) => sources().find((row: { source: string }) => row.source === source)!
const syncSource = (source: string, extra: Record<string, unknown> = {}) => {
  const grant = sourceRow(source)
  cli(["--sync", home], [{
    source, revision: grant.revision, generation: grant.generation,
    identity: "fixture", coverage: "current", execution: "idle",
    active_children: 0, total_children: 0, ...extra,
  }])
  return sourceRow(source)
}
const trackIdle = (source: string, extra: Record<string, unknown> = {}) => {
  cli(["track", source, "Keep work moving"])
  const grant = sourceRow(source)
  cli(["--sync", home], [{
    source, revision: grant.revision, generation: grant.generation,
    identity: "fixture", coverage: "current", execution: "idle",
    active_children: 0, total_children: 0, ...extra,
  }])
  return sourceRow(source)
}
const readyInput = (source: string, extra: Record<string, unknown> = {}) => {
  const grant = sourceRow(source)
  return {
    source, revision: grant.revision, generation: grant.generation,
    identity: grant.identity || "fixture", step: "Run the focused check next",
    anchor: "msg_anchor", request: "msg_request", key: "lead_done_key", advance: false,
    ...extra,
  }
}

test("explicit continuation arms once on idle, stays private and claims only once", () => {
  const source = "ses_continue_idle"
  const step = "Run the focused check next"
  cli(["coordinator", home, "on"])
  trackIdle(source)
  expect(sourceRow(source).ready).toBeNull()
  expect(rows()[0]).not.toHaveProperty("ready")
  const ready = readyInput(source)
  expect(cli(["--ready", home], ready)).toBe("saved")
  expect(sourceRow(source).ready).toEqual({
    step, anchor: ready.anchor, request: ready.request, key: ready.key, advance: false,
  })
  expect(brief()).not.toContain(step)
  expect(brief()).not.toContain(ready.request)
  expect(brief()).toContain('"continuation":"armed"')
  expect(brief()).not.toContain(ready.key)
  expect(JSON.stringify(rows())).not.toContain(step)
  expect(cli(["--route", source])).not.toContain(step)
  expect(cli(["--coordinator"])).not.toContain(step)

  const fresh = syncSource(source)
  expect(fresh.generation).toBeGreaterThan(ready.generation)
  expect(fresh.ready).not.toBeNull()
  let result = runCli(["--claim-ready", home], ready, 2)
  expect(reasonOf(result)).toBe("changed")
  expect(sourceRow(source).ready).not.toBeNull()
  result = runCli(["--ready", home], { ...ready, generation: fresh.generation, anchor: "msg_other_anchor", request: "msg_other_request" }, 2)
  expect(reasonOf(result)).toBe("reserved")
  expect(sourceRow(source).ready.request).toBe(ready.request)

  const current = { ...ready, generation: fresh.generation }
  expect(cli(["--claim-ready", home], current)).toBe("saved")
  expect(brief()).toContain('"continuation":"claimed"')
  expect(sourceRow(source).ready).toBeNull()
  result = runCli(["--claim-ready", home], current, 2)
  expect(reasonOf(result)).toBe("reserved")
  result = runCli(["--ready", home], { ...current, anchor: "msg_third_anchor" }, 2)
  expect(reasonOf(result)).toBe("reserved")
  result = runCli(["--ready", home], { ...current, request: "msg_third_request" }, 2)
  expect(reasonOf(result)).toBe("reserved")
})

test("one assistant message can register independent steps for different leads", () => {
  cli(["coordinator", home, "on"])
  for (const source of ["ses_first", "ses_second"]) {
    trackIdle(source)
    expect(cli(["--ready", home], readyInput(source))).toBe("saved")
  }
  for (const source of ["ses_first", "ses_second"]) {
    const ready = readyInput(source)
    expect(cli(["--claim-ready", home], ready)).toBe("saved")
    expect(reasonOf(runCli(["--ready", home], { ...ready, anchor: "msg_later", key: "different" }, 2))).toBe("reserved")
  }
})

test("running continuation registration advances once through idle", () => {
  const source = "ses_continue_running"
  const step = "Finish the running task, then continue"
  cli(["coordinator", home, "on"])
  cli(["track", source, "Continue running work"])
  let grant = sourceRow(source)
  cli(["--sync", home], [{
    source, revision: grant.revision, generation: grant.generation, identity: "fixture",
    coverage: "current", execution: "running", active_children: 0, total_children: 0,
  }])
  grant = sourceRow(source)
  const ready = readyInput(source, { step, key: "done-after-run", advance: true })
  expect(cli(["--ready", home], ready)).toBe("saved")
  expect(sourceRow(source).ready).toMatchObject({ key: "done-after-run", advance: true })
  let result = runCli(["--claim-ready", home], ready, 2)
  expect(reasonOf(result)).toBe("changed")
  expect(sourceRow(source).ready).not.toBeNull()

  const idle = syncSource(source)
  expect(idle.ready).toMatchObject({ step, key: "done-after-run", advance: true })
  const current = { ...ready, generation: idle.generation }
  expect(cli(["--claim-ready", home], current)).toBe("saved")
  expect(sourceRow(source).ready).toBeNull()
})

test("advance must match the assignment execution at registration", () => {
  cli(["coordinator", home, "on"])
  const source = "ses_continue_advance"
  cli(["track", source, "Match execution"])
  const grant = sourceRow(source)
  cli(["--sync", home], [{
    source, revision: grant.revision, generation: grant.generation, identity: "fixture",
    coverage: "current", execution: "running", active_children: 0, total_children: 0,
  }])
  let result = runCli(["--ready", home], readyInput(source, { advance: false }), 2)
  expect(reasonOf(result)).toBe("changed")
  expect(sourceRow(source).ready).toBeNull()
  syncSource(source)
  result = runCli(["--ready", home], readyInput(source, { advance: true }), 2)
  expect(reasonOf(result)).toBe("changed")
  expect(sourceRow(source).ready).toBeNull()
})

test("only a withdrawn busy step can be replaced at the same anchor with a fresh request and key", () => {
  const source = "ses_replace"
  cli(["coordinator", home, "on"])
  trackIdle(source, { execution: "running" })
  const first = readyInput(source, { advance: true })
  expect(cli(["--ready", home], first)).toBe("saved")
  expect(cli(["--withdraw", home], { source, revision: first.revision, request: first.request })).toBe("saved")
  const next = { ...first, request: "msg_new", key: "new" }
  for (const invalid of [{ ...next, key: first.key }, { ...next, request: first.request }])
    expect(reasonOf(runCli(["--ready", home], invalid, 2))).toBe("reserved")
  expect(cli(["--ready", home], next)).toBe("saved")
  expect(runCli(["--withdraw", home], { source, revision: first.revision, request: first.request }, 2).status).toBe(2)
  expect(sourceRow(source).ready.request).toBe(next.request)
})

test("withdrawal matches an optional request and keeps request and anchor history", () => {
  const source = "ses_continue_withdraw"
  cli(["coordinator", home, "on"])
  trackIdle(source)
  const ready = readyInput(source)
  expect(cli(["--ready", home], ready)).toBe("saved")
  let result = runCli(["--withdraw", home], { source, revision: ready.revision, request: "msg_other_request" }, 2)
  expect(reasonOf(result)).toBe("changed")
  expect(sourceRow(source).ready).toMatchObject({ request: ready.request })
  expect(cli(["--withdraw", home], { source, revision: ready.revision, request: ready.request })).toBe("saved")
  expect(sourceRow(source).ready).toBeNull()
  expect(cli(["--withdraw", home], { source, revision: ready.revision, request: ready.request })).toBe("saved")
  result = runCli(["--claim-ready", home], ready, 2)
  expect(reasonOf(result)).toBe("reserved")

  result = runCli(["--ready", home], { ...ready, anchor: "msg_withdraw_anchor" }, 2)
  expect(reasonOf(result)).toBe("reserved")
  result = runCli(["--ready", home], { ...ready, request: "msg_withdraw_request" }, 2)
  expect(reasonOf(result)).toBe("reserved")

  const second = { ...ready, key: "next", anchor: "msg_withdraw_anchor_2", request: "msg_withdraw_request_2" }
  expect(cli(["--ready", home], second)).toBe("saved")
  expect(cli(["--withdraw", home], { source, revision: second.revision })).toBe("saved")
  expect(sourceRow(source).ready).toBeNull()
})

test("holds, cancellation, archive and completion invalidate armed continuations", () => {
  cli(["coordinator", home, "on"])
  const source = "ses_continue_hold"
  trackIdle(source)
  const ready = readyInput(source)
  expect(cli(["--ready", home], ready)).toBe("saved")
  const held = syncSource(source, { latest: "msg_user_wait" })
  expect(sourceRow(source).ready).toBeNull()
  let result = runCli(["--claim-ready", home], { ...ready, generation: held.generation }, 2)
  expect(reasonOf(result)).toBe("review")
  const cleared = syncSource(source, { latest: "" })
  expect(cleared.ready).toBeNull()
  result = runCli(["--claim-ready", home], { ...ready, generation: cleared.generation }, 2)
  expect(result.status).toBe(2)

  const cancelled = "ses_continue_cancelled"
  trackIdle(cancelled)
  const cancelReady = readyInput(cancelled, { anchor: "msg_cancel_anchor", request: "msg_cancel_request" })
  expect(cli(["--ready", home], cancelReady)).toBe("saved")
  syncSource(cancelled, { latest: "msg_stop", cancel: "msg_stop" })
  expect(sourceRow(cancelled)).toBeUndefined()
  result = runCli(["--claim-ready", home], cancelReady, 2)
  expect(reasonOf(result)).toBe("cancelled")

  const archived = "ses_continue_archived"
  trackIdle(archived)
  const archiveReady = readyInput(archived, { anchor: "msg_archive_anchor", request: "msg_archive_request" })
  expect(cli(["--ready", home], archiveReady)).toBe("saved")
  const beforeArchive = sourceRow(archived)
  cli(["--sync", home], [{
    source: archived, revision: beforeArchive.revision, generation: beforeArchive.generation,
    identity: "fixture", coverage: "archived",
  }])
  expect(sourceRow(archived)).toBeUndefined()
  result = runCli(["--claim-ready", home], archiveReady, 2)
  expect(reasonOf(result)).toBe("cancelled")

  const downgraded = "ses_continue_downgrade"
  trackIdle(downgraded)
  const downReady = readyInput(downgraded, { anchor: "msg_down_anchor", request: "msg_down_request", key: "down_key" })
  expect(cli(["--ready", home], downReady)).toBe("saved")
  syncSource(downgraded, { coverage: "unavailable", reason: "offline" })
  expect(sourceRow(downgraded).ready).toBeNull()
  syncSource(downgraded)
  expect(sourceRow(downgraded).ready).toBeNull()
  expect(runCli(["--claim-ready", home], { ...downReady, generation: sourceRow(downgraded).generation }, 2).status).toBe(2)

  const completed = "ses_continue_completed"
  trackIdle(completed)
  const doneReady = readyInput(completed, { anchor: "msg_done_anchor", request: "msg_done_request" })
  expect(cli(["--ready", home], doneReady)).toBe("saved")
  const acted = syncSource(completed, { action: "msg_action" })
  cli(["verify-outcome", completed, "msg_action"])
  expect(sourceRow(completed).ready).toBeNull()
  result = runCli(["--claim-ready", home], { ...doneReady, generation: acted.generation }, 2)
  expect(reasonOf(result)).toBe("completed")
})

test("pause, coordinator off, detach and untrack invalidate armed continuations without resurrection", () => {
  cli(["coordinator", home, "on"])
  const source = "ses_continue_coordinator"
  trackIdle(source)
  const ready = readyInput(source)
  expect(cli(["--ready", home], ready)).toBe("saved")
  cli(["coordinator", home, "off"])
  expect(sourceRow(source).ready).toBeNull()
  cli(["coordinator", home, "on"])
  expect(sourceRow(source).ready).toBeNull()
  expect(runCli(["--claim-ready", home], ready, 2).status).toBe(2)

  const remote = "ses_continue_paused"
  cli(["track", remote, "Check build", "https://fixture.invalid", "fixture", "1", "/project", "remote", "fixture"])
  const remoteGrant = sourceRow(remote)
  cli(["--sync", home], [{
    source: remote, revision: remoteGrant.revision, generation: remoteGrant.generation,
    identity: "fixture", coverage: "current", execution: "idle",
    active_children: 0, total_children: 0,
  }])
  const remoteReady = readyInput(remote, { anchor: "msg_remote_anchor", request: "msg_remote_request" })
  expect(cli(["--ready", home], remoteReady)).toBe("saved")
  cli(["handoff-remote", remote, "off"])
  expect(sourceRow(remote)).toMatchObject({ remote_handoff: "paused", ready: null })
  expect(reasonOf(runCli(["--claim-ready", home], remoteReady, 2))).toBe("paused")

  const untracked = "ses_continue_untracked"
  trackIdle(untracked)
  const untrackReady = readyInput(untracked, { anchor: "msg_untrack_anchor", request: "msg_untrack_request" })
  expect(cli(["--ready", home], untrackReady)).toBe("saved")
  cli(["untrack", untracked])
  expect(sources().some((row: { source: string }) => row.source === untracked)).toBe(false)
  cli(["track", untracked, "Fresh task"])
  const fresh = sourceRow(untracked)
  cli(["--sync", home], [{
    source: untracked, revision: fresh.revision, generation: fresh.generation,
    identity: "fixture", coverage: "current", execution: "idle",
    active_children: 0, total_children: 0,
  }])
  expect(reasonOf(runCli(["--ready", home], {
    ...untrackReady, revision: fresh.revision, generation: sourceRow(untracked).generation,
  }, 2))).toBe("reserved")

  const detached = "ses_continue_detached"
  trackIdle(detached)
  const detachReady = readyInput(detached, { anchor: "msg_detach_anchor", request: "msg_detach_request" })
  expect(cli(["--ready", home], detachReady)).toBe("saved")
  cli(["detach"])
  expect(sources()).toBeNull()
})

test("continuation refuses active children, unknown children, stale pins and pending handoffs", () => {
  cli(["coordinator", home, "on"])
  const source = "ses_continue_guards"
  trackIdle(source)
  let result = runCli(["--ready", home], readyInput(source, { identity: "other" }), 2)
  expect(reasonOf(result)).toBe("changed")
  result = runCli(["--ready", home], readyInput(source, { generation: sourceRow(source).generation - 1 }), 2)
  expect(reasonOf(result)).toBe("changed")
  result = runCli(["--ready", home], readyInput(source, { step: "x".repeat(513) }), 2)
  expect(reasonOf(result)).toBe("invalid-data")
  result = runCli(["--ready", home], readyInput(source, { key: "bad key" }), 2)
  expect(reasonOf(result)).toBe("invalid-data")
  result = runCli(["--ready", home], readyInput(source, { anchor: "ses_wrong" }), 2)
  expect(reasonOf(result)).toBe("invalid-data")
  result = runCli(["--ready", home], { ...readyInput(source), key: undefined }, 2)
  expect(reasonOf(result)).toBe("invalid-data")

  const unknownChildren = "ses_continue_unknown_children"
  trackIdle(unknownChildren, { active_children: -1, total_children: -1 })
  expect(reasonOf(runCli(["--ready", home], readyInput(unknownChildren), 2))).toBe("changed")

  const pending = "ses_continue_pending"
  const grant = trackIdle(pending)
  const notice = { revision: grant.revision, kind: "handoff", topic: "general", message: "msg_original" }
  cli(["--notice", pending], notice)
  expect(reasonOf(runCli(["--ready", home], readyInput(pending), 2))).toBe("reserved")
  cli(["--admitted", pending], { ...notice, receipt: "msg_received" })
  expect(reasonOf(runCli(["--ready", home], readyInput(pending), 2))).toBe("admitted")
  const observed = syncSource(pending, {
    generation: sourceRow(pending).generation,
    deliveries: [{ id: "msg_received", state: "observed" }],
  })
  expect(cli(["--ready", home], readyInput(pending, { generation: observed.generation }))).toBe("saved")

  const children = "ses_continue_children"
  trackIdle(children)
  const childReady = readyInput(children, { anchor: "msg_child_anchor", request: "msg_child_request" })
  expect(cli(["--ready", home], childReady)).toBe("saved")
  const busy = syncSource(children, { active_children: 1 })
  expect(sourceRow(children).ready).toBeNull()
  expect(runCli(["--claim-ready", home], { ...childReady, generation: busy.generation }, 2).status).toBe(2)
})

test("old schema upgrades safely and older writers still invalidate armed continuations", () => {
  const source = "ses_continue_migrate"
  cli(["coordinator", home, "on"])
  trackIdle(source)
  const ready = readyInput(source)
  expect(cli(["--ready", home], ready)).toBe("saved")
  const db = new Database(`${root}/data/broski/broski.db`, { readwrite: true })
  try {
    const oldNames = db.query("SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('companion','coordinator','model_routes','projects','project_notices','project_status','admissions','remote_handoffs','paused_handoffs','follow_up')").get() as { n: number }
    expect(oldNames.n).toBe(10)
    // An older writer updating the project directly still invalidates through the schema.
    db.run("UPDATE projects SET latest='msg_old_hold' WHERE source=?", [source])
  } finally {
    db.close()
  }
  expect(sourceRow(source).ready).toBeNull()

  // Simulate a store created before the continuation objects existed.
  const legacy = new Database(`${root}/data/broski/broski.db`, { readwrite: true })
  try {
    for (const trigger of [
      "ready_projects_update", "ready_projects_delete", "ready_status_update",
      "ready_coordinator_delete", "ready_paused_insert", "ready_notices_insert",
    ]) legacy.run(`DROP TRIGGER IF EXISTS ${trigger}`)
    legacy.run("DROP VIEW IF EXISTS ready_assignments")
    legacy.run("DROP INDEX IF EXISTS ready_armed_revision")
    legacy.run("DROP INDEX IF EXISTS ready_revision_key")
    legacy.run("DROP TABLE IF EXISTS ready")
  } finally {
    legacy.close()
  }
  const upgraded = syncSource(source, { latest: "" })
  expect(upgraded.ready).toBeNull()
  const next = readyInput(source, { anchor: "msg_upgrade_anchor", request: "msg_upgrade_request" })
  expect(cli(["--ready", home], next)).toBe("saved")
  expect(sourceRow(source).ready).toMatchObject({ anchor: next.anchor, request: next.request })
})

test("a key cannot be re-registered for the same revision with a later anchor and different request", () => {
  cli(["coordinator", home, "on"])
  const busy = "ses_continue_key_busy"
  cli(["track", busy, "Busy step"])
  const grant = sourceRow(busy)
  cli(["--sync", home], [{
    source: busy, revision: grant.revision, generation: grant.generation, identity: "fixture",
    coverage: "current", execution: "running", active_children: 0, total_children: 0,
  }])
  const busyReady = readyInput(busy, {
    step: "Busy next step", anchor: "msg_busy_anchor", request: "msg_busy_request",
    key: "same_key", advance: true,
  })
  expect(cli(["--ready", home], busyReady)).toBe("saved")
  const idle = syncSource(busy)
  expect(cli(["--claim-ready", home], { ...busyReady, generation: idle.generation })).toBe("saved")
  expect(sourceRow(busy).ready).toBeNull()
  let result = runCli(["--ready", home], readyInput(busy, {
    step: "Later retry step", anchor: "msg_later_anchor", request: "msg_different_request",
    key: "same_key", advance: false,
  }), 2)
  expect(reasonOf(result)).toBe("reserved")
  expect(sourceRow(busy).ready).toBeNull()

  const withdrawn = "ses_continue_key_withdrawn"
  trackIdle(withdrawn)
  const first = readyInput(withdrawn, { anchor: "msg_w_anchor1", request: "msg_w_req1", key: "withdraw_key" })
  expect(cli(["--ready", home], first)).toBe("saved")
  expect(cli(["--withdraw", home], { source: withdrawn, revision: first.revision })).toBe("saved")
  result = runCli(["--ready", home], {
    ...first, anchor: "msg_w_anchor2", request: "msg_w_req2", step: "Later withdrawn step",
  }, 2)
  expect(reasonOf(result)).toBe("reserved")
  expect(sourceRow(withdrawn).ready).toBeNull()
})

test("armed readiness expires after its bounded interval and terminal values are erased", () => {
  cli(["coordinator", home, "on"])
  const source = "ses_continue_expiry"
  trackIdle(source)
  const ready = readyInput(source, { step: "expires after a day" })
  expect(cli(["--ready", home], ready)).toBe("saved")
  const path = `${root}/data/broski/broski.db`
  {
    const db = new Database(path, { readwrite: true })
    try {
      db.run("UPDATE ready SET created_at=0 WHERE request=?", [ready.request])
    } finally {
      db.close()
    }
  }
  expect(sourceRow(source).ready).toBeNull()
  let result = runCli(["--claim-ready", home], ready, 2)
  expect(reasonOf(result)).toBe("reserved")
  {
    const db = new Database(path, { readwrite: true })
    try {
      const row = db.query("SELECT state, reason, step, identity, request, anchor, key FROM ready WHERE request=?").get(ready.request) as Record<string, unknown>
      expect(row).toMatchObject({
        state: "invalidated", reason: "expired", step: "", identity: "",
        request: ready.request, anchor: ready.anchor, key: ready.key,
      })
      db.run("UPDATE ready SET created_at=0 WHERE request=?", [ready.request])
    } finally {
      db.close()
    }
  }

  const fresh = { ...ready, anchor: "msg_expiry_anchor2", request: "msg_expiry_request2", key: "expiry_key2" }
  expect(cli(["--ready", home], fresh)).toBe("saved")
  {
    const db = new Database(path, { readwrite: true })
    try {
      db.run("UPDATE ready SET created_at=0 WHERE request=?", [fresh.request])
    } finally {
      db.close()
    }
  }
  expect(sourceRow(source).ready).toBeNull()
  const third = { ...ready, anchor: "msg_expiry_anchor3", request: "msg_expiry_request3", key: "expiry_key3" }
  expect(cli(["--ready", home], third)).toBe("saved")
  expect(sourceRow(source).ready).toMatchObject({ request: third.request, key: third.key })

  const scrubbed = "ses_continue_scrub"
  trackIdle(scrubbed)
  const claimReady = readyInput(scrubbed, {
    step: "secret claim step", anchor: "msg_scrub_claim_anchor",
    request: "msg_scrub_claim_request", key: "scrub_claim_key",
  })
  expect(cli(["--ready", home], claimReady)).toBe("saved")
  expect(cli(["--claim-ready", home], claimReady)).toBe("saved")
  {
    const db = new Database(path, { readwrite: true })
    try {
      const row = db.query("SELECT state, step, identity, request, anchor, key FROM ready WHERE request=?").get(claimReady.request) as Record<string, unknown>
      expect(row).toMatchObject({
        state: "claimed", step: "", identity: "",
        request: claimReady.request, anchor: claimReady.anchor, key: claimReady.key,
      })
    } finally {
      db.close()
    }
  }

  const untracked = "ses_continue_scrub_untrack"
  trackIdle(untracked)
  const untrackReady = readyInput(untracked, {
    step: "secret untrack step", anchor: "msg_scrub_untrack_anchor",
    request: "msg_scrub_untrack_request", key: "scrub_untrack_key",
  })
  expect(cli(["--ready", home], untrackReady)).toBe("saved")
  cli(["untrack", untracked])
  {
    const db = new Database(path, { readwrite: true })
    try {
      const row = db.query("SELECT state, step, identity, request, anchor, key FROM ready WHERE request=?").get(untrackReady.request) as Record<string, unknown>
      expect(row).toMatchObject({
        state: "invalidated", step: "", identity: "",
        request: untrackReady.request, anchor: untrackReady.anchor, key: untrackReady.key,
      })
    } finally {
      db.close()
    }
  }

  const detached = "ses_continue_scrub_detach"
  trackIdle(detached)
  const detachReady = readyInput(detached, {
    step: "secret detach step", anchor: "msg_scrub_detach_anchor",
    request: "msg_scrub_detach_request", key: "scrub_detach_key",
  })
  expect(cli(["--ready", home], detachReady)).toBe("saved")
  cli(["detach"])
  {
    const db = new Database(path, { readwrite: true })
    try {
      const row = db.query("SELECT state, step, identity, request, anchor, key FROM ready WHERE request=?").get(detachReady.request) as Record<string, unknown>
      expect(row).toMatchObject({
        state: "invalidated", step: "", identity: "",
        request: detachReady.request, anchor: detachReady.anchor, key: detachReady.key,
      })
    } finally {
      db.close()
    }
  }
})
