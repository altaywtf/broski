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
  cli(["acknowledge", review, "msg_review"])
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
  cli(["acknowledge", review.source, "msg_review"])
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

test("acknowledgement requires fresh matching steering and never rearms a spent handoff", () => {
  const source = "ses_review"
  cli(["track", source, "Finish the build"])
  const [{ revision }] = sources()
  const notice = { revision, kind: "handoff", topic: "general", message: "msg_original" }
  cli(["--notice", source], notice)
  cli(["--admitted", source], { ...notice, receipt: "msg_received" })
  const update = (latest: string, cancel = "") => ({
    source, revision, generation: sources()[0].generation, coverage: "current", latest, cancel,
  })
  const refresh = (latest: string, cancel = "") => cli(["--sync", home], [update(latest, cancel)])
  const acknowledge = (id: string, code = 0) => cli(["acknowledge", source, id], undefined, code)
  refresh("msg_first")
  const stale = update("msg_first")
  acknowledge("msg_wrong", 2)
  acknowledge("msg_first")
  expect(rows()[0].state).toBe("review")
  cli(["--sync", home], [stale], 2)
  refresh("msg_new")
  expect(rows()[0]).toMatchObject({ state: "review", evidence: "msg_new" })
  acknowledge("msg_first", 2)
  acknowledge("msg_new")
  refresh("msg_new")
  refresh("msg_new")
  expect(rows()[0]).toMatchObject({ state: "active", session: source, handoff_state: "accepted" })
  expect(rows()[0].reports[0].receipt).toBe("msg_received")
  cli(["--notice", source], { ...notice, message: "msg_duplicate" }, 2)
  refresh("msg_last")
  acknowledge("msg_last")
  refresh("msg_last", "msg_cancel")
  expect(rows()[0].state).toBe("cancelled")
  acknowledge("msg_last", 2)
})

test("a lost handoff receipt is accepted after acknowledged steering without rearming the handoff", () => {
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
  cli(["acknowledge", source, "msg_steer"])
  const before = { sources: sources(), rows: rows() }
  expect(rows()[0]).toMatchObject({ state: "review", evidence: "msg_steer", handoff_state: "reserved" })
  cli(["--admitted", source], { ...notice, revision: notice.revision + 1, receipt }, 2)
  expect(sources()).toEqual(before.sources)
  expect(rows()).toEqual(before.rows)
  // latest still equals acknowledged until the next refresh clears it.
  cli(["--admitted", source], { ...notice, receipt })
  expect(rows()[0].handoff_state).toBe("accepted")
  const after = { sources: sources(), rows: rows() }
  cli(["--admitted", source], { ...notice, receipt }, 2)
  expect(sources()).toEqual(after.sources)
  expect(rows()).toEqual(after.rows)
  cli(["--admitted", source], { ...notice, receipt: "msg_other" }, 2)
  expect(sources()).toEqual(after.sources)
  expect(rows()).toEqual(after.rows)
  cli(["--sync", home], [update("msg_steer")])
  expect(rows()[0]).toMatchObject({ state: "active", handoff_state: "accepted" })
  expect(JSON.parse(cli(["--route", source]))).toMatchObject({ attempt: notice.message, receipt })
  expect(rows()[0].reports).toContainEqual(expect.objectContaining({ kind: "handoff", receipt }))
  cli(["--notice", source], { ...notice, message: "msg_duplicate" }, 2)
  expect(sources()[0]).toMatchObject({ attempt: null })
  expect(sources()[0].receipts.map((row: { id: string }) => row.id)).toEqual([receipt])
})

test("handoff admission refuses unacknowledged steering, cancelled and unreserved conversations without changes", () => {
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
  cli(["--sync", home], [update("msg_older")])
  cli(["acknowledge", source, "msg_older"])
  cli(["--sync", home], [update("msg_newer")])
  unchanged(() => cli(["--admitted", source], { ...notice, receipt: "msg_received" }, 2))
  expect(rows()[0]).toMatchObject({ state: "review", evidence: "msg_newer", handoff_state: "reserved" })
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
