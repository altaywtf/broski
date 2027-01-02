import { afterEach, expect, test } from "bun:test"
import { Effect, Option, Schema } from "effect"
import { Service } from "@opencode/client/service"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sources } from "./access"
import { limits, refresh, refreshSnapshot } from "./refresh"
import { reconcileServices } from "./service"
import { movedReason, projectStatuses } from "./status"

const T = 1_900_000_000_000
const HOME = "ses_fixture_home"
const A = "ses_fixture_a"
const B = "ses_fixture_b"
const L = "ses_fixture_local"
const L2 = "ses_fixture_local_b"
const BRIEF = JSON.stringify({ identity: "Broski, personal assistant", responsibilities: [] })
const BUSY = "Another Broski process is using the store. Try again."
const PROJECT_CHANGED = "A tracked conversation changed during the check. Try again."
const UNREADABLE = "The private Broski store cannot be opened or read. Run broski setup."
const GENERIC = "Broski could not complete the private store request."
const ENV = ["HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME"] as const
type Json = Record<string, unknown>
type Call = { op: string; id: string; input?: unknown }
type Evidence = { source: string; receipt: string; text: string; description?: string; created: number; user?: string; transcript?: Json[] }

const fakeCli = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const home = process.env.HOME
const state = name => join(home, name)
const log = entry => appendFileSync(state("calls.log"), JSON.stringify(entry) + "\\n")
const [op, id] = process.argv.slice(2)
const scenario = JSON.parse(readFileSync(state("scenario.json"), "utf8"))
const reason = tag => { process.stderr.write("broski-reason: " + tag + "\\n"); process.exit(2) }
if (op === "--sources") {
  log({ op, id })
  process.stdout.write(readFileSync(state("sources.json")))
} else if (op === "--sync" || op === "--refresh") {
  const input = await Bun.stdin.text()
  log({ op, id, input: JSON.parse(input) })
  const mode = scenario.mode
  if (mode === "list-once") {
    if (!existsSync(state("list-changed"))) {
      writeFileSync(state("list-changed"), "1")
      writeFileSync(state("sources.json"), readFileSync(state("next-sources.json")))
      reason("project-list-changed")
    }
    process.stdout.write(scenario.brief)
  } else if (mode === "generation-loop" || mode === "slow-second") {
    const current = JSON.parse(readFileSync(state("sources.json"), "utf8"))
    for (const grant of current) grant.generation = (grant.generation ?? 0) + 1
    writeFileSync(state("sources.json"), JSON.stringify(current))
    if (mode === "slow-second") {
      const calls = readFileSync(state("calls.log"), "utf8").split("\\n").filter(Boolean)
        .map(line => JSON.parse(line)).filter(entry => entry.op === "--refresh" || entry.op === "--sync").length
      if (calls >= 2) await Bun.sleep(1000)
    }
    reason("project-changed")
  } else if (mode === "busy") {
    reason("busy")
  } else if (mode === "unreadable") {
    reason("store-unreadable")
  } else if (mode === "missing-reason") {
    process.stdout.write("Legacy CLI failure.\\n")
    process.exit(2)
  } else {
    process.stdout.write(scenario.brief)
  }
} else if (op === "--admitted") {
  const input = await Bun.stdin.text()
  log({ op, id, input: JSON.parse(input) })
  const countPath = state("admitted-count")
  const count = existsSync(countPath) ? Number(readFileSync(countPath, "utf8")) : 0
  writeFileSync(countPath, String(count + 1))
  if (count < (scenario.admittedFailures || 0)) {
    process.stderr.write("Admission unavailable.\\n")
    process.exit(2)
  }
  process.stdout.write("accepted")
} else if (op === "--route") {
  log({ op, id })
  process.stdout.write(scenario.route || "null")
}
`

let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.(); cleanup = undefined })

const localGrant = (source: string, generation = 0): Json => ({
  source, revision: 1, since: T - 1000, generation, identity: "", pending: 0, follow: 0,
})
const remoteGrant = (ownerFile: string, source: string, generation = 0): Json => ({
  ...localGrant(source, generation),
  owner: JSON.stringify({
    file: ownerFile, host: "fixture-owner", created: String(T),
    directory: "/synthetic/project", label: "owner",
  }),
})

async function harness(options: {
  sources: (ownerFile: string) => Json[]
  nextSources?: (ownerFile: string) => Json[] | null
  scenario: Json
  connectRemote?: boolean
  delayMs?: number
  archivedAt?: (source: string) => number | undefined
  evidence?: Evidence
}) {
  const root = mkdtempSync(join(tmpdir(), "broski-refresh-"))
  const previous = Object.fromEntries(ENV.map(key => [key, process.env[key]])) as Record<typeof ENV[number], string | undefined>
  const originalFetch = globalThis.fetch
  let localServer: ReturnType<typeof Bun.serve> | undefined
  let remoteServer: ReturnType<typeof Bun.serve> | undefined
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const close = () => {
    reconcileServices(new Map(), () => {})
    for (const stream of streams) try { stream.close() } catch {}
    streams.clear()
    localServer?.stop(true)
    remoteServer?.stop(true)
    globalThis.fetch = originalFetch
    for (const key of ENV) {
      const value = previous[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
  try {
    const home = join(root, "home"), data = join(root, "data"), stateDir = join(root, "state")
    const config = join(root, "config"), owner = join(root, "owner")
    for (const dir of [home, join(data, "broski"), join(stateDir, "opencode"), config, owner]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    Object.assign(process.env, { HOME: home, XDG_DATA_HOME: data, XDG_STATE_HOME: stateDir, XDG_CONFIG_HOME: config })
    const localAuth = `Basic ${Buffer.from("opencode:fixture-local-secret").toString("base64")}`
    const remoteAuth = `Basic ${Buffer.from("opencode:fixture-remote-secret").toString("base64")}`
    const json = (value: unknown, status = 200) => Response.json(value, { status })
    const session = (id: string, projectID: string, directory: string) => ({
      data: { id, projectID, location: { directory }, time: { created: T } },
    })
    let localPort = 0, remotePort = 0
    const remotePid = process.pid + 1000
    const counts = new Map<string, number>()
    let remoteReads = 0
    let starting = false
    const handler = (local: boolean) => async (req: Request) => {
      const url = new URL(req.url)
      if (req.headers.get("authorization") !== (local ? localAuth : remoteAuth)) return json({ _tag: "Unauthorized" }, 401)
      if (!local && starting) return json({
        version: "1.2.3", pid: remotePid, hostname: "fixture-owner", urls: [], paths: { tmp: "/tmp" },
      }, 503)
      if (!local && url.pathname !== "/api/event") {
        remoteReads++
        const match = /^\/api\/session\/(ses_[^/]+)/.exec(url.pathname)
        if (match) counts.set(match[1]!, (counts.get(match[1]!) ?? 0) + 1)
      }
      if (url.pathname === "/api/info") return json({
        version: "1.2.3", pid: local ? process.pid : remotePid,
        hostname: local ? "fixture-local" : "fixture-owner",
        urls: [`http://127.0.0.1:${local ? localPort : remotePort}`], paths: { tmp: "/tmp" },
      })
      if (!local && url.pathname === "/api/event") {
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const stream = new ReadableStream<Uint8Array>({
          start(value) {
            controller = value
            streams.add(value)
            value.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`))
          },
          cancel() { streams.delete(controller) },
        })
        req.signal.addEventListener("abort", () => streams.delete(controller), { once: true })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (url.pathname === "/api/session/active") return json({ data: {} })
      if (url.pathname === `/api/session/${HOME}`) return json(session(HOME, "prj_home", "/synthetic/home"))
      if (options.delayMs) await Bun.sleep(options.delayMs)
      const match = /^\/api\/session\/(ses_[^/]+)$/.exec(url.pathname)
      if (match) {
        const result = session(match[1]!, `prj_${match[1]}`, "/synthetic/project")
        Object.assign(result.data.time, { archived: options.archivedAt?.(match[1]!) })
        return json(result)
      }
      if (options.evidence) {
        const evidence = options.evidence
        if (url.pathname === `/api/session/${evidence.source}/message` && url.searchParams.get("type") === "user") {
          return json({ data: evidence.user
            ? [{ id: evidence.user, type: "user", text: "steer", time: { created: evidence.created } }]
            : [], cursor: {} })
        }
        if (url.pathname === `/api/session/${evidence.source}/message`) {
          const rows = evidence.transcript ?? []
          const from = Number(url.searchParams.get("cursor") ?? 0)
          return json({ data: rows.slice(from, from + 50), cursor: rows.length > from + 50 ? { next: String(from + 50) } : {} })
        }
        if (url.pathname === `/api/session/${evidence.source}/message/${evidence.receipt}`) {
          return json({ data: {
            id: evidence.receipt, sessionID: evidence.source, type: "synthetic",
            time: { created: evidence.created }, text: evidence.text,
            ...(evidence.description ? { description: evidence.description } : {}),
          } })
        }
      }
      if (url.pathname === "/api/session" || url.pathname.endsWith("/message")) return json({ data: [], cursor: {} })
      if (url.pathname.startsWith("/api/session/") || url.pathname === "/api/experimental/job") return json({ data: [] })
      return json({ _tag: "NotFound" }, 404)
    }
    localServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler(true) })
    remoteServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler(false) })
    localPort = localServer.port!
    remotePort = remoteServer.port!
    const serviceFile = (id: string, pid: number, port: number, password: string) =>
      JSON.stringify({ id, pid, url: `http://127.0.0.1:${port}`, version: "1.2.3", password })
    writeFileSync(join(stateDir, "opencode", "service.json"),
      serviceFile("fixture-local", process.pid, localPort, "fixture-local-secret"), { mode: 0o600 })
    const ownerFile = join(owner, "service.json")
    writeFileSync(ownerFile, serviceFile("fixture-owner", remotePid, remotePort, "fixture-remote-secret"), { mode: 0o600 })
    const initial = options.sources(ownerFile)
    writeFileSync(join(home, "sources.json"), JSON.stringify(initial))
    if (options.nextSources) writeFileSync(join(home, "next-sources.json"), JSON.stringify(options.nextSources(ownerFile)))
    writeFileSync(join(home, "scenario.json"), JSON.stringify({ brief: BRIEF, ...options.scenario }))
    const exe = join(root, "broski-fixture")
    writeFileSync(exe, fakeCli, { mode: 0o755 })
    const calls = (): Call[] => {
      try {
        return readFileSync(join(home, "calls.log"), "utf8").split("\n").filter(Boolean)
          .map(line => JSON.parse(line) as Call)
      } catch { return [] }
    }
    const grants = Schema.decodeUnknownSync(sources)(JSON.stringify(initial)) ?? []
    const reconnect = async (changed = () => {}) => {
      const endpoint = await Service.discover({ file: ownerFile })
      if (!endpoint) throw Error("Fixture remote service unavailable")
      reconcileServices(new Map([[endpoint.url, { profile: "", roots: new Set(initial.map(item => String(item.source))), endpoint }]]), changed)
    }
    if (options.connectRemote) {
      const connected = Promise.withResolvers<void>()
      let changed = 0
      await reconnect(() => { if (++changed >= 2) connected.resolve() })
      await Promise.race([
        connected.promise,
        Bun.sleep(2000).then(() => { throw Error("Fixture remote did not connect") }),
      ])
    }
    cleanup = close
    return {
      exe, home, grants, calls,
      reconnect, ownerFile,
      setStarting: (value: boolean) => { starting = value },
      stopRemote: () => { remoteServer?.stop(true); remoteServer = undefined },
      reads: () => remoteReads,
      sourceReads: (id: string) => counts.get(id) ?? 0,
      resetReads: () => { remoteReads = 0; counts.clear() },
    }
  } catch (error) {
    close()
    throw error
  }
}

test("a retried batch confirms the archive again even if the grant is unchanged", async () => {
  const local = { ...localGrant(L), identity: JSON.stringify(["local", "fixture-local", T, `prj_${L}`, "/synthetic/project"]) }
  let reads = 0
  const h = await harness({
    sources: () => [local],
    nextSources: () => [local, { ...localGrant(L2), revision: 2 }],
    scenario: { mode: "list-once" },
    archivedAt: id => id === L && ++reads <= 2 ? T + 1 : undefined,
  })
  await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants))
  const writes = h.calls().filter(call => call.op === "--refresh")
  expect(writes.map(call => (call.input as Json[]).find(row => row.source === L)?.coverage)).toEqual(["archived", "current"])
})

test("a project list change retries once and reuses unchanged observations", async () => {
  const h = await harness({
    sources: owner => [remoteGrant(owner, A)],
    nextSources: owner => [remoteGrant(owner, A), remoteGrant(owner, B)],
    scenario: { mode: "list-once" },
    connectRemote: true,
  })
  h.resetReads()
  const result = await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants))
  if (!("brief" in result)) throw Error(`Expected brief, got ${JSON.stringify(result)}`)
  expect(result.brief).toBe(BRIEF)
  expect(result.latestGrants?.map(grant => grant.source)).toEqual([A, B])
  expect(result.observations?.map(update => update.source)).toEqual([A, B])
  expect(h.calls().filter(call => call.op === "--refresh")).toHaveLength(2)
  expect(h.calls().filter(call => call.op === "--sources")).toHaveLength(1)
  expect(h.sourceReads(A)).toBeGreaterThan(0)
  expect(h.sourceReads(A)).toBe(h.sourceReads(B))
})

test("a check that runs out of time saves what it has and starts with the rest next time", async () => {
  const ids = Array.from({ length: 24 }, (_, i) => `ses_slow_${i}`)
  const h = await harness({ sources: () => ids.map(id => localGrant(id)), scenario: {}, delayMs: 20 })
  const budget = limits.checkMs
  limits.checkMs = 350
  try {
    const seen = new Set<string>()
    let rounds = 0
    while (seen.size < ids.length && rounds < 12) {
      rounds++
      const result = await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants))
      if (!("brief" in result)) throw Error(result.reason)
      if (rounds === 1) expect(result.complete).toBe(false)
      for (const { source } of result.observations ?? []) seen.add(source)
    }
    expect(seen.size).toBe(ids.length)
    expect(rounds).toBeGreaterThan(1)
    // A partial list must not look like a changed one.
    expect(h.calls().filter(call => call.op === "--refresh")).toHaveLength(0)
  } finally { limits.checkMs = budget }
})

test("detaching before a retry says the conversation is no longer adopted", async () => {
  const h = await harness({
    sources: () => [localGrant(L)],
    nextSources: () => null,
    scenario: { mode: "list-once" },
  })
  expect(await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants)))
    .toEqual({ reason: "Conversation status is only available in the adopted assistant conversation.", hold: true })
  expect(h.calls().filter(call => call.op === "--refresh")).toHaveLength(1)
})

test("a changing generation stops at the retry limit", async () => {
  const h = await harness({
    sources: owner => [remoteGrant(owner, A)],
    scenario: { mode: "generation-loop" },
    connectRemote: true,
  })
  const result = await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants))
  expect(result).toEqual({ reason: PROJECT_CHANGED, hold: true })
  expect(h.calls().filter(call => call.op === "--refresh")).toHaveLength(3)
  expect(h.calls().filter(call => call.op === "--sources")).toHaveLength(2)
})

test("a busy store returns its reason without retrying", async () => {
  const h = await harness({
    sources: owner => [remoteGrant(owner, A)],
    scenario: { mode: "busy" },
    connectRemote: true,
  })
  const result = await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants))
  expect(result).toEqual({ reason: BUSY, hold: true })
  expect(h.calls().filter(call => call.op === "--refresh")).toHaveLength(1)
  expect(h.calls().filter(call => call.op === "--sources")).toHaveLength(0)
})

test("store failures are not retried and a missing reason falls back to generic text", async () => {
  const unreadable = await harness({
    sources: () => [localGrant(L)],
    scenario: { mode: "unreadable" },
  })
  expect(await Effect.runPromise(refreshSnapshot(unreadable.exe, HOME, unreadable.grants)))
    .toEqual({ reason: UNREADABLE, hold: true })
  expect(unreadable.calls().filter(call => call.op === "--refresh")).toHaveLength(1)
  expect(unreadable.calls().filter(call => call.op === "--sources")).toHaveLength(0)
  cleanup?.()
  cleanup = undefined
  const missing = await harness({
    sources: () => [localGrant(L)],
    scenario: { mode: "missing-reason" },
  })
  expect(await Effect.runPromise(refreshSnapshot(missing.exe, HOME, missing.grants)))
    .toEqual({ reason: GENERIC, hold: true })
  expect(missing.calls().filter(call => call.op === "--refresh")).toHaveLength(1)
  expect(missing.calls().filter(call => call.op === "--sources")).toHaveLength(0)
})

test("retries stop at the deadline", async () => {
  const h = await harness({
    sources: () => [localGrant(L)],
    scenario: { mode: "slow-second" },
  })
  const result = await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants).pipe(
    Effect.timeoutOption(300),
  ))
  expect(Option.isNone(result)).toBe(true)
  await Bun.sleep(100)
  expect(h.calls().filter(call => call.op === "--refresh")).toHaveLength(2)
})

test("cancellation stops the retry loop", async () => {
  const h = await harness({
    sources: () => [localGrant(L)],
    scenario: { mode: "slow-second" },
  })
  const controller = new AbortController()
  const running = Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants), { signal: controller.signal })
  const deadline = Date.now() + 2000
  while (h.calls().filter(call => call.op === "--refresh").length < 2 && Date.now() < deadline) {
    await Bun.sleep(5)
  }
  expect(h.calls().filter(call => call.op === "--refresh")).toHaveLength(2)
  controller.abort()
  await running.catch(() => undefined)
  await Bun.sleep(100)
  expect(h.calls().filter(call => call.op === "--refresh")).toHaveLength(2)
})

test("ordinary turns keep reading no remote services across a retry", async () => {
  const external = (owner: string) => ({ ...remoteGrant(owner, A), revision: 9,
    identity: JSON.stringify(["prj_a", "fixture-owner", T, "", "/synthetic/project"]) })
  const h = await harness({
    sources: owner => [localGrant(L), external(owner)],
    nextSources: owner => [localGrant(L), localGrant(L2), external(owner)],
    scenario: { mode: "list-once", brief: JSON.stringify({ identity: "Broski, personal assistant",
      responsibilities: [{ project: 9, task: "External work", service: "external" }] }) },
    connectRemote: true,
  })
  h.resetReads()
  const result = await Effect.runPromise(refresh(h.exe, HOME, h.grants))
  // The external conversation keeps its link after the retry.
  expect(result).toContain(`broski://conversation/${A}?`)
  expect(h.reads()).toBe(0)
  expect(h.calls().filter(call => call.op === "--sync")).toHaveLength(2)
  expect(h.calls().filter(call => call.op === "--sources")).toHaveLength(1)
})

test("archive history stays out of active status and a move is distinct from an outage", async () => {
  const history = JSON.stringify({ identity: "Broski", responsibilities: [
    { project: 1, task: "Old task", state: "archived", execution: "unknown" },
    { project: 2, task: "Moved task", state: "unavailable", execution: "unknown", reason: movedReason },
    { project: 3, task: "Offline task", state: "unavailable", execution: "unknown", reason: "OpenCode service unavailable or timed out." },
  ] })
  expect(projectStatuses(history, []).projects.map(row => row.status)).toEqual(["moved", "offline"])
  const h = await harness({ sources: () => [], scenario: { brief: history } })
  const text = await Effect.runPromise(refresh(h.exe, HOME, h.grants))
  expect(text).toContain("Moved task")
  expect(text).not.toContain("Old task")
})

test("a turn's list tells busy workers and earlier checks apart", async () => {
  const ids = Array.from({ length: 24 }, (_, i) => `ses_many_${i}`)
  const sources = ids.map((id, i) => ({ ...localGrant(id), revision: i + 1,
    identity: JSON.stringify(["prj_a", "fixture-owner", T, "", "/synthetic/project"]) }))
  const h = await harness({ sources: () => sources, delayMs: 50, scenario: { brief: JSON.stringify({
    identity: "Broski, personal assistant",
    responsibilities: ids.map((id, i) => ({ project: i + 1, session: id, task: `Task ${i}`, state: "active", execution: "idle", active_children: 1 } as Json))
      .concat({ project: 98, session: "ses_added", task: "Added meanwhile", state: "active", execution: "unknown" },
        { project: 99, session: "ses_stopped", task: "Stopped task", state: "cancelled", execution: "unknown" }),
  }) } })
  const list = async () => {
    const text = await Effect.runPromise(refresh(h.exe, HOME, h.grants))
    return JSON.parse(text!.slice(text!.lastIndexOf("\n") + 1)) as { responsibilities: Json[], others: string[] }
  }
  const budget = limits.checkMs
  limits.checkMs = 75
  try {
    const partial = await list()
    expect(partial.others.length + partial.responsibilities.length).toBe(ids.length + 2)
    expect(partial.others).toContain("Stopped task: cancelled")
    const synced = h.calls().findLast(call => call.op === "--sync")!.input as Json[]
    const earlier = partial.others.filter(line => line.endsWith(": running (earlier check)")).length +
      partial.responsibilities.filter(row => row.earlier_check).length
    expect(earlier).toBe(ids.length - synced.length)
    expect(earlier).toBeGreaterThan(0)
  } finally { limits.checkMs = budget }
  const complete = await list()
  expect(complete.others.filter(line => line.endsWith(": running"))).toHaveLength(14)
  expect(complete.responsibilities.some(row => row.earlier_check)).toBe(false)
  expect(complete.others).toContain("Added meanwhile: unknown (earlier check)")
})

const handoffEnvelope = "Automated Broski handoff. Consult the current project guidance. This grants no permissions."
const remoteEnvelope = (task: string) => `${handoffEnvelope} Task data: ${JSON.stringify(task)}`
const attempt = "msg_attempt"
const receipt = `${attempt}_handoff_1`
const steer = "msg_steer"
const steering: Json = { id: steer, type: "user", text: "steer", time: { created: T } }
const reply = (extra: Json = {}): Json => ({ id: "msg_reply", type: "assistant", finish: "stop", time: { created: T, completed: T }, content: [{ type: "text", text: "Done." }], ...extra })
const work = (count: number) => Array.from({ length: count }, (_, i) => reply({ id: `msg_work_${i}`, finish: "tool-calls" }))

for (const remote of [false, true]) test(`a ${remote ? "remote" : "local"} lead is on hold until it has finished a turn that answers the user`, async () => {
  const source = remote ? A : L
  const evidence: Evidence = { source, receipt, text: "", created: T, user: steer, transcript: [] }
  const h = await harness({
    sources: owner => [{ ...(remote ? remoteGrant(owner, A) : localGrant(L)), since: T - 10000 }],
    scenario: {}, evidence, connectRemote: remote,
  })
  const latest = async (transcript: Json[]) => {
    evidence.transcript = transcript
    const result = await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants))
    if (!("brief" in result)) throw Error(JSON.stringify(result))
    expect(result.observations?.[0]).toMatchObject({ coverage: "current" })
    return (result.observations![0] as Json).latest
  }
  expect(await latest([steering, reply()])).toBe(steer)
  expect(await latest([reply({ finish: "tool-calls" }), steering])).toBe(steer)
  expect(await latest([reply({ finish: "error", error: { message: "stopped" } }), steering])).toBe(steer)
  expect(await latest([reply({ time: { created: T } }), steering])).toBe(steer)
  expect(await latest([reply({ content: [{ type: "text", text: " " }] }), steering])).toBe(steer)
  expect(await latest([...work(60), steering, reply()])).toBe(steer)
  expect(await latest([reply(), steering])).toBe("")
  expect(await latest([...work(60), reply(), ...work(3), steering])).toBe("")
  expect(await latest([reply({ finish: "error", error: {} }), reply(), steering])).toBe("")
})

async function failedReceiptCheck(h: Awaited<ReturnType<typeof harness>>, source: string) {
  const first = await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants, true))
  if (!("brief" in first)) throw Error(`Expected brief, got ${JSON.stringify(first)}`)
  expect(first.brief).toBe(BRIEF)
  const firstSyncs = h.calls().filter(call => call.op === "--sync")
  expect(firstSyncs).toHaveLength(1)
  const firstUpdate = (firstSyncs[0]!.input as Json[])[0]!
  expect(firstUpdate).toMatchObject({ source, coverage: "current", latest: "", execution: "idle" })
  expect(firstUpdate.deliveries ?? []).not.toContainEqual(expect.objectContaining({ id: receipt }))
  const firstAdmitted = h.calls().filter(call => call.op === "--admitted")
  expect(firstAdmitted).toHaveLength(1)
  expect(firstAdmitted[0]!.input).toEqual({
    revision: 1, message: attempt, kind: "handoff", topic: "general", receipt,
  })
  const second = await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants, true))
  if (!("brief" in second)) throw Error(`Expected brief, got ${JSON.stringify(second)}`)
  expect(second.brief).toBe(BRIEF)
  const syncs = h.calls().filter(call => call.op === "--sync")
  expect(syncs).toHaveLength(2)
  const secondUpdate = (syncs[1]!.input as Json[])[0]!
  expect(secondUpdate).toMatchObject({ source, coverage: "current", latest: "" })
  expect(secondUpdate.deliveries).toContainEqual(expect.objectContaining({ id: receipt, state: "observed" }))
  expect(h.calls().filter(call => call.op === "--admitted")).toHaveLength(2)
}

test("a failed local receipt write still saves the current check and retries next time", async () => {
  const h = await harness({
    sources: () => [{ ...localGrant(L), since: T - 10000, attempt, task: "Fixture task" }],
    scenario: { mode: "ok", admittedFailures: 1, route: "null" },
    evidence: { source: L, receipt, text: handoffEnvelope, description: "Broski · handoff", created: T, user: steer, transcript: [reply(), steering] },
  })
  await failedReceiptCheck(h, L)
})

test("a failed external receipt write still saves the current check and retries next time", async () => {
  const task = "Fixture task"
  const h = await harness({
    sources: owner => [{ ...remoteGrant(owner, A), since: T - 10000, attempt, task }],
    scenario: { mode: "ok", admittedFailures: 1, route: "null" },
    evidence: { source: A, receipt, text: remoteEnvelope(task), description: "Broski · handoff", created: T, user: steer, transcript: [reply(), steering] },
    connectRemote: true,
  })
  await failedReceiptCheck(h, A)
})

test("a status check waits for a reconnection, but the monitor does not", async () => {
  const h = await harness({ sources: owner => [remoteGrant(owner, A)], scenario: {}, connectRemote: true })
  const drop = () => {
    reconcileServices(new Map(), () => {})
    setTimeout(() => void h.reconnect(), 200)
  }
  const coverage = async (superseded?: () => boolean) => {
    const result = await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants, false, superseded))
    if (!("brief" in result)) throw Error(`Expected brief, got ${JSON.stringify(result)}`)
    return result.observations?.[0]?.coverage
  }
  drop()
  expect(await coverage()).toBe("current")
  drop()
  expect(await coverage(() => false)).toBe("unavailable")
  await Bun.sleep(400)
})

test("a status check doesn't wait for a stopped service or an unsafe registration", async () => {
  const h = await harness({ sources: owner => [remoteGrant(owner, A)], scenario: {} })
  const check = async () => {
    const started = performance.now()
    const result = await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants))
    if (!("brief" in result)) throw Error(`Expected brief, got ${JSON.stringify(result)}`)
    expect(result.observations?.[0]?.coverage).toBe("unavailable")
    expect(performance.now() - started).toBeLessThan(1000)
  }
  chmodSync(h.ownerFile, 0o644)
  await check()
  chmodSync(h.ownerFile, 0o600)
  h.stopRemote()
  await check()
})

test("a status check waits for a local service that is starting", async () => {
  const h = await harness({ sources: owner => [remoteGrant(owner, A)], scenario: {} })
  h.setStarting(true)
  setTimeout(() => { h.setStarting(false); void h.reconnect() }, 500)
  const result = await Effect.runPromise(refreshSnapshot(h.exe, HOME, h.grants))
  if (!("brief" in result)) throw Error(`Expected brief, got ${JSON.stringify(result)}`)
  expect(result.observations?.[0]?.coverage).toBe("current")
})
