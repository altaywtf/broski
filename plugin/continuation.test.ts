import { afterEach, expect, mock, setSystemTime, test } from "bun:test"
import { Effect, Schema } from "effect"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { source, type Target } from "./access"
import { clientFor, reconcileServices } from "./service"

type Grant = typeof source.Type & { follow: number }
type Msg = Record<string, any>
type ReadyPrior = { anchor: string; advance: boolean }
type ReadinessFn = (endpoint: Target, source: string, key: string, prior?: ReadyPrior, signal?: AbortSignal) => Promise<string | undefined>
type ReadinessCall = { endpoint: Target; source: string; key: string; prior?: ReadyPrior; signal?: AbortSignal }
type Post = { origin: string; sessionID: string; body: any; auth: string | null; claimLogged: boolean }
type Call = { op: string; id: string; input?: any }

let readinessCalls: ReadinessCall[] = []
let readinessImpl: ReadinessFn = async () => undefined
let harnessForReadiness: Harness | undefined

mock.module(new URL("./readiness.ts", import.meta.url).pathname, () => ({
  readiness: (endpoint: Target, source: string, key: string, prior?: ReadyPrior, signal?: AbortSignal) => {
    readinessCalls.push({ endpoint, source, key, prior, signal })
    return readinessImpl(endpoint, source, key, prior, signal)
  },
}))

const { dispatchReady, readyAnchor, readyID } = await import("./continuation")

const T = 1_900_000_000_000
const NOW = T + 10_000
const HOME = "ses_fixture_home"
const LEAD = "ses_fixture_lead"
const LOCAL_ORIGIN = "http://127.0.0.1:4096"
const REMOTE_ORIGIN = "https://fixture-owner.example"
const ENV = ["HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME"] as const
const originalFetch = globalThis.fetch
const encoder = new TextEncoder()
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

type SessionInfo = {
  id: string; projectID: string; location: { directory: string };
  time: { created: number; archived?: number }; title?: string;
  parentID?: string; fork?: unknown; revert?: unknown;
}
type Fixture = {
  origin: string; local: boolean; profile: string; hostname: string; pid: number;
  password: string; auth: string; sessions: Map<string, SessionInfo>;
  messages: Map<string, Msg[]>; inbox: Msg[]; jobs: Msg[]; active: Set<string>;
  children: Array<{ id: string; parentID: string; fork?: unknown }>;
  failures: Map<string, number>; offset: number | null;
}

const sessionInfo = (id: string, projectID: string, directory: string): SessionInfo => ({
  id, projectID, location: { directory }, time: { created: T },
})

const fixture = (name: string, origin: string, local: boolean, pid: number): Fixture => {
  const password = `secret-${name}`
  return {
    origin, local, profile: local ? "" : name, hostname: `fixture-${name}`, pid,
    password, auth: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
    sessions: new Map(), messages: new Map(), inbox: [], jobs: [], active: new Set(),
    children: [], failures: new Map(), offset: 0,
  }
}

const fakeCli = (root: string) => `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const root = ${JSON.stringify(root)}
const state = name => join(root, name)
const log = entry => appendFileSync(state("calls.log"), JSON.stringify(entry) + "\\n")
const scenario = () => { try { return JSON.parse(readFileSync(state("scenario.json"), "utf8")) } catch { return {} } }
const [op, id] = process.argv.slice(2)
if (op === "--coordinator") {
  log({ op, id })
  process.stdout.write(readFileSync(state("coordinator.json"), "utf8"))
} else if (op === "--sources") {
  log({ op, id })
  process.stdout.write(readFileSync(state("sources.json"), "utf8"))
} else if (op === "--claim-ready") {
  const input = await Bun.stdin.text()
  log({ op, id, input: JSON.parse(input) })
  const opt = scenario()
  if (opt.claimGate) {
    writeFileSync(state("claim.started"), "1")
    while (!existsSync(state("claim.release"))) await Bun.sleep(5)
  }
  if (opt.claimOnce) {
    try { writeFileSync(state("claim.once"), "1", { flag: "wx" }) }
    catch { process.stdout.write(opt.onceReply ?? "taken"); process.exit(0) }
  }
  if (opt.claimFailure) {
    process.stderr.write("broski-reason: busy\\n")
    process.exit(2)
  }
  process.stdout.write(opt.claimReply ?? "saved")
} else if (op === "--withdraw") {
  const input = await Bun.stdin.text()
  log({ op, id, input: JSON.parse(input) })
  process.stdout.write("withdrawn")
} else {
  log({ op, id })
  process.stderr.write("broski-reason: invalid-data\\n")
  process.exit(2)
}
`

type Harness = {
  root: string; exe: string; home: string; lead: string; local: Fixture; remote?: Fixture;
  grant: Grant; initialAnchor: string;
  anchor: () => string; homeMessages: () => Msg[]; leadMessages: () => Msg[];
  homeSession: () => SessionInfo; leadSession: () => SessionInfo;
  writeSources: (list: unknown) => void; writeCoordinator: (value?: Record<string, unknown>) => void;
  setScenario: (value: Record<string, unknown>) => void;
  calls: () => Call[]; clearLog: () => void;
  posts: () => Post[]; requests: () => string[];
  onSynthetic: (fn?: (post: Post) => Response | undefined) => void;
  waitForFile: (name: string, timeout?: number) => Promise<void>;
  releaseClaim: () => void;
  close: () => void;
}

async function harness(options: { remote?: boolean } = {}): Promise<Harness> {
  readinessCalls = []
  const root = mkdtempSync(join(tmpdir(), "broski-continuation-"))
  const previous = Object.fromEntries(ENV.map(key => [key, process.env[key]])) as Record<typeof ENV[number], string | undefined>
  const homeDir = join(root, "home"), data = join(root, "data"), stateDir = join(root, "state"), config = join(root, "config")
  for (const dir of [homeDir, join(data, "broski"), join(stateDir, "opencode"), config])
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  Object.assign(process.env, {
    HOME: homeDir, XDG_DATA_HOME: data, XDG_STATE_HOME: stateDir, XDG_CONFIG_HOME: config,
  })
  const local = fixture("local", LOCAL_ORIGIN, true, process.pid)
  local.sessions.set(HOME, sessionInfo(HOME, "prj_home", "/synthetic/home"))
  const remote = options.remote ? fixture("owner", REMOTE_ORIGIN, false, process.pid + 5000) : undefined
  const leadFixture = remote ?? local
  const leadSession = sessionInfo(LEAD, "prj_lead", "/synthetic/lead")
  leadFixture.sessions.set(LEAD, leadSession)
  leadFixture.messages.set(LEAD, [{
    id: "msg_anchor", type: "assistant", agent: "build", finish: "stop",
    time: { created: T + 200, completed: T + 250 },
    content: [{ type: "text", text: "finished" }],
  }])
  local.messages.set(HOME, [
    { id: "msg_home_start", type: "user", text: "start", time: { created: T + 50 } },
    { id: "msg_step", type: "assistant", time: { created: T + 150 }, content: [{ type: "text", text: "registered" }] },
  ])
  const service = leadFixture.local ? "local" : leadFixture.origin
  const identity = JSON.stringify([
    service, leadFixture.hostname, leadSession.time.created, leadSession.projectID, leadSession.location.directory,
  ])
  const grant: Grant = {
    source: LEAD, revision: 1, generation: 0, since: T - 1000, identity,
    ...(leadFixture.local ? {} : {
      owner: JSON.stringify({
        endpoint: leadFixture.origin, profile: leadFixture.profile, host: leadFixture.hostname,
        created: String(leadSession.time.created), directory: leadSession.location.directory,
      }),
    }),
    receipts: [], follow: 0,
  }
  const requests: string[] = []
  const posts: Post[] = []
  let syntheticBehavior: ((post: Post) => Response | undefined) | undefined
  let closed = false
  const fixtures = new Map<string, Fixture>([[local.origin, local], ...(remote ? [[remote.origin, remote] as [string, Fixture]] : [])])
  setSystemTime(NOW)
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const url = new URL(raw)
    const owner = fixtures.get(url.origin)
    if (!owner) throw new TypeError("fixture transport unavailable")
    const method = init?.method ?? "GET"
    requests.push(`${method} ${url.origin}${url.pathname}${url.search}`)
    const json = (body: unknown, status = 200) => Response.json(body, {
      status, headers: owner.offset === null ? {} : { date: new Date(NOW + owner.offset).toUTCString() },
    })
    const headers = new Headers(init?.headers)
    if (headers.get("authorization") !== owner.auth) return json({ _tag: "UnauthorizedError", message: "Authentication required" }, 401)
    const failure = owner.failures.get(url.pathname)
    if (failure) return json({ _tag: "FixtureError", message: "fixture failure" }, failure)
    if (url.pathname === "/api/info") return json({
      version: "1.2.3", pid: owner.pid, hostname: owner.hostname, urls: [owner.origin], paths: { tmp: "/tmp" },
    })
    if (url.pathname === "/api/event") {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"type":"server.connected","id":"evt_connected","data":{}}\n\n'))
          init?.signal?.addEventListener("abort", () => { try { controller.close() } catch {} }, { once: true })
        },
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    }
    if (method === "POST") {
      const match = /^\/api\/session\/([^/]+)\/synthetic$/.exec(url.pathname)
      if (!match || !owner.sessions.has(match[1]!)) return json({ _tag: "NotFound" }, 404)
      let body: any
      try {
        const payload = typeof init?.body === "string" ? init.body : await new Response(init?.body as BodyInit).text()
        body = JSON.parse(payload)
      } catch { return json({ _tag: "InvalidRequestError" }, 400) }
      const sessionID = match[1]!
      const post: Post = {
        origin: owner.origin, sessionID, body, auth: headers.get("authorization"),
        claimLogged: readCalls().some(call => call.op === "--claim-ready"),
      }
      posts.push(post)
      const custom = syntheticBehavior?.(post)
      if (custom) return custom
      return json({ data: {
        id: body.id, type: "synthetic", sessionID, time: { created: NOW }, text: body.text,
        description: body.description, payload: { text: body.text, description: body.description },
      } })
    }
    if (url.pathname === "/api/session/active")
      return json({ data: Object.fromEntries([...owner.active].map(id => [id, { type: "running" }])) })
    if (url.pathname === "/api/session") {
      const parent = url.searchParams.get("parentID")
      if (!parent) return json({ data: [], cursor: {} })
      return json({ data: owner.children.filter(child => child.parentID === parent), cursor: {} })
    }
    if (url.pathname === "/api/experimental/job") {
      const id = url.searchParams.get("sessionID")
      return json({ data: owner.jobs.filter(job => job.sessionID === id) })
    }
    const inboxMatch = /^\/api\/session\/([^/]+)\/inbox$/.exec(url.pathname)
    if (inboxMatch) {
      if (!owner.sessions.has(inboxMatch[1]!)) return json({ _tag: "SessionNotFoundError" }, 404)
      return json({ data: owner.inbox.filter(item => item.sessionID === inboxMatch[1]) })
    }
    const directMatch = /^\/api\/session\/([^/]+)\/message\/([^/]+)$/.exec(url.pathname)
    if (directMatch) {
      if (!owner.sessions.has(directMatch[1]!)) return json({ _tag: "SessionNotFoundError" }, 404)
      const found = (owner.messages.get(directMatch[1]!) ?? []).find(item => item.id === directMatch[2]!)
      return found ? json({ data: found }) : json({ _tag: "NotFound" }, 404)
    }
    const messagesMatch = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname)
    if (messagesMatch) {
      if (!owner.sessions.has(messagesMatch[1]!)) return json({ _tag: "SessionNotFoundError" }, 404)
      let rows = [...(owner.messages.get(messagesMatch[1]!) ?? [])]
      const type = url.searchParams.get("type")
      if (type) rows = rows.filter(item => item.type === type)
      rows.sort((a, b) => Number(a.time?.created ?? 0) - Number(b.time?.created ?? 0))
      if (url.searchParams.get("order") === "desc") rows.reverse()
      const offset = Number(url.searchParams.get("cursor") ?? 0)
      const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : rows.length
      const slice = rows.slice(offset, offset + limit)
      const next = offset + slice.length < rows.length ? String(offset + slice.length) : undefined
      return json({ data: slice, cursor: next ? { next } : {} })
    }
    const sessionMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname)
    if (sessionMatch) {
      const session = owner.sessions.get(sessionMatch[1]!)
      return session ? json({ data: session }) : json({ _tag: "SessionNotFoundError" }, 404)
    }
    return json({ _tag: "NotFound" }, 404)
  }) as typeof fetch

  const readCalls = (): Call[] => {
    try {
      return readFileSync(join(root, "calls.log"), "utf8").split("\n").filter(Boolean)
        .map(line => JSON.parse(line) as Call)
    } catch { return [] }
  }
  const write = (name: string, value: unknown) => writeFileSync(join(root, name), JSON.stringify(value))
  const coordinator = (value: Record<string, unknown> = {}) => write("coordinator.json", {
    id: HOME, memory: "", active: true, worker: null, coordinator: null, projects: [], ...value,
  })
  coordinator()
  write("sources.json", [grant])
  write("scenario.json", {})
  const serviceFile = (id: string, pid: number, origin: string, password: string) =>
    JSON.stringify({ id, pid, url: origin, version: "1.2.3", password })
  writeFileSync(join(stateDir, "opencode", "service.json"),
    serviceFile("fixture-local", process.pid, LOCAL_ORIGIN, local.password), { mode: 0o600 })
  const exe = join(root, "broski-fixture")
  writeFileSync(exe, fakeCli(root), { mode: 0o755 })
  chmodSync(exe, 0o755)

  let streamCleanup = () => {}
  if (remote) {
    const ready = Promise.withResolvers<void>()
    reconcileServices(new Map([[remote.origin, {
      profile: remote.profile, roots: new Set([LEAD]),
      endpoint: { url: remote.origin, auth: { type: "basic" as const, username: "opencode", password: remote.password } },
    }]]), () => {
      try { clientFor({ origin: remote.origin, profile: remote.profile }); ready.resolve() } catch {}
    })
    const timer = setTimeout(() => ready.reject(Error("Timed out connecting fixture remote service")), 2000)
    try { await ready.promise } finally { clearTimeout(timer) }
    streamCleanup = () => reconcileServices(new Map(), () => {})
  }

  const close = () => {
    if (closed) return
    closed = true
    streamCleanup()
    globalThis.fetch = originalFetch
    setSystemTime()
    for (const key of ENV) {
      const value = previous[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (harnessForReadiness === api) harnessForReadiness = undefined
    rmSync(root, { recursive: true, force: true })
  }
  const api: Harness = {
    root, exe, home: HOME, lead: LEAD, local, remote, grant,
    initialAnchor: "msg_anchor",
    anchor: () => leadMessagesApi.at(-1)?.id,
    homeMessages: () => local.messages.get(HOME)!,
    leadMessages: () => leadFixture.messages.get(LEAD)!,
    homeSession: () => local.sessions.get(HOME)!,
    leadSession: () => leadFixture.sessions.get(LEAD)!,
    writeSources: list => write("sources.json", list),
    writeCoordinator: coordinator,
    setScenario: value => write("scenario.json", value),
    calls: readCalls,
    clearLog: () => rmSync(join(root, "calls.log"), { force: true }),
    posts: () => posts,
    requests: () => requests,
    onSynthetic: fn => { syntheticBehavior = fn },
    waitForFile: async (name, timeout = 3000) => {
      const deadline = Date.now() + timeout
      while (!existsSync(join(root, name))) {
        if (Date.now() >= deadline) throw Error(`Timed out waiting for ${name}`)
        await Bun.sleep(5)
      }
    },
    releaseClaim: () => writeFileSync(join(root, "claim.release"), "1"),
    close,
  }
  const leadMessagesApi = leadFixture.messages.get(LEAD)!
  harnessForReadiness = api
  cleanups.push(close)
  return api
}

const setDefaultReadiness = () => {
  readinessImpl = async (_endpoint, _source, _key, prior) =>
    prior?.anchor ? prior.anchor : harnessForReadiness?.anchor()
}

const readyItem = (h: Harness, key: string, request: string, overrides: Partial<{ step: string; anchor: string; advance: boolean }> = {}) => ({
  step: "msg_step", anchor: h.initialAnchor, request, key, advance: false, ...overrides,
})

test("readyAnchor returns the latest lead assistant anchor only for safe idle", async () => {
  setDefaultReadiness()
  const h = await harness()
  try {
    const controller = new AbortController()
    const result = await readyAnchor(h.exe, h.home, h.grant, "key-idle", controller.signal)
    expect(result).toEqual({ anchor: "msg_anchor", advance: false })
    expect(readinessCalls).toHaveLength(1)
    expect(readinessCalls[0]).toMatchObject({
      endpoint: { url: LOCAL_ORIGIN }, source: LEAD, key: "key-idle", prior: undefined,
    })
    expect(h.calls().some(call => call.op === "--claim-ready" || call.op === "--withdraw")).toBe(false)
    expect(h.posts()).toHaveLength(0)
  } finally { h.close() }
})

test("readyAnchor uses the running assistant anchor and advance=true while the lead is busy", async () => {
  setDefaultReadiness()
  const h = await harness()
  try {
    h.local.active.add(LEAD)
    h.leadMessages().push({
      id: "msg_running_anchor", type: "assistant", time: { created: T + 300 },
      content: [{ type: "tool", id: "call_1", name: "fixture", state: { status: "running", input: {} } }],
    })
    readinessImpl = async (_endpoint, _source, _key, prior) =>
      prior?.anchor ? prior.anchor : "msg_running_anchor"
    const result = await readyAnchor(h.exe, h.home, h.grant, "key-busy", AbortSignal.timeout(5000))
    expect(result).toEqual({ anchor: "msg_running_anchor", advance: true })
    expect(readinessCalls[0]?.prior).toEqual({ anchor: "", advance: true })
    expect(h.calls().some(call => call.op === "--claim-ready" || call.op === "--withdraw")).toBe(false)
  } finally { h.close() }
})

test("dispatchReady stays quiet while the lead is still running, then dispatches after completion", async () => {
  setDefaultReadiness()
  const h = await harness()
  try {
    h.local.active.add(LEAD)
    h.leadMessages().push({
      id: "msg_running_anchor", type: "assistant", time: { created: T + 300 },
      content: [{ type: "tool", id: "call_1", name: "fixture", state: { status: "running", input: {} } }],
    })
    const ready = readyItem(h, "key-running", "request-running", {
      anchor: "msg_running_anchor", advance: true,
    })
    readinessImpl = async (_endpoint, _source, _key, prior) =>
      prior?.anchor ? prior.anchor : "msg_running_anchor"
    await dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))
    expect(h.calls().some(call => call.op === "--claim-ready" || call.op === "--withdraw")).toBe(false)
    expect(h.posts()).toHaveLength(0)
    // Completion event retriggers dispatch; the same running assistant message is now completed.
    h.local.active.delete(LEAD)
    readinessCalls = []
    await dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))
    expect(readinessCalls).toHaveLength(2)
    expect(readinessCalls.every(call => call.prior?.anchor === "msg_running_anchor" && call.prior?.advance === true)).toBe(true)
    expect(h.posts()).toHaveLength(1)
    expect(h.posts()[0]?.body.id).toBe(readyID("request-running"))
    const claims = h.calls().filter(call => call.op === "--claim-ready")
    expect(claims).toHaveLength(1)
    expect(claims[0]?.input).toMatchObject({
      source: LEAD, revision: 1, generation: 0, identity: h.grant.identity,
      step: "msg_step", anchor: "msg_running_anchor", request: "request-running",
      key: "key-running", advance: true,
    })
  } finally { h.close() }
})

test("dispatchReady sends one synthetic local continuation with the exact request ID", async () => {
  setDefaultReadiness()
  const h = await harness()
  try {
    const ready = readyItem(h, "key-local", "write the tests")
    await dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))
    expect(h.posts()).toHaveLength(1)
    const [post] = h.posts()
    expect(post).toMatchObject({ origin: LOCAL_ORIGIN, sessionID: LEAD, claimLogged: true })
    expect(post!.body.id).toBe(readyID("write the tests"))
    expect(post!.body.id).toMatch(/^msg_[A-Za-z0-9_-]+$/)
    expect(post!.body.delivery).toBe("steer")
    expect(post!.body.description).toBe("Broski · ready work")
    expect(post!.body.text).toContain("not from the user")
    expect(post!.body.text).toContain("write the tests")
    expect(post!.body.type).toBeUndefined()
    const calls = h.calls()
    expect(calls.map(call => call.op)).toEqual([
      "--coordinator", "--sources", "--claim-ready", "--coordinator", "--sources",
    ])
    expect(calls.find(call => call.op === "--claim-ready")?.input).toEqual({
      source: LEAD, revision: 1, generation: 0, identity: h.grant.identity,
      step: "msg_step", anchor: "msg_anchor", request: "write the tests",
      key: "key-local", advance: false,
    })
    expect(calls.some(call => call.op === "--withdraw")).toBe(false)
    expect(readinessCalls).toHaveLength(2)
    expect(readinessCalls.every(call => call.prior?.anchor === "msg_anchor" && call.prior?.advance === false)).toBe(true)
    expect(h.requests().some(path => /\/prompt|\/command|\/notice|\/handoff/.test(path))).toBe(false)
  } finally { h.close() }
})

test("dispatchReady dispatches over HTTPS to a verified remote owner", async () => {
  setDefaultReadiness()
  const h = await harness({ remote: true })
  try {
    const ready = readyItem(h, "key-https", "remote next step")
    await dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))
    expect(h.posts()).toHaveLength(1)
    const [post] = h.posts()
    expect(post).toMatchObject({
      origin: REMOTE_ORIGIN, sessionID: LEAD, auth: h.remote!.auth, claimLogged: true,
    })
    expect(post!.body.id).toBe(readyID("remote next step"))
    expect(readinessCalls[0]?.endpoint.url).toBe(REMOTE_ORIGIN)
    expect(readinessCalls[0]?.endpoint.remote?.origin).toBe(REMOTE_ORIGIN)
    expect(h.posts().some(item => item.origin === LOCAL_ORIGIN)).toBe(false)
    expect(h.posts()[0]?.body.text).not.toContain("user prompt")
  } finally { h.close() }
})

test("readyID is deterministic and derived from the request", () => {
  expect(readyID("same request")).toBe(readyID("same request"))
  expect(readyID("same request")).not.toBe(readyID("other request"))
  expect(readyID("same request")).toMatch(/^msg_[A-Za-z0-9_-]+$/)
})

test("self loops are refused without claiming or posting", async () => {
  setDefaultReadiness()
  const h = await harness()
  try {
    const selfGrant = { ...h.grant, source: h.home }
    expect(await readyAnchor(h.exe, h.home, selfGrant, "key-self", AbortSignal.timeout(5000))).toBeUndefined()
    await expect(dispatchReady(h.exe, h.home, selfGrant, readyItem(h, "key-self", "self"), AbortSignal.timeout(5000))).rejects.toThrow()
    expect(h.posts()).toHaveLength(0)
    expect(h.calls()).toHaveLength(0)
  } finally { h.close() }
})

test("dispatchReady refuses and invalidates evidence for every hold", async () => {
  const cases: Array<{ name: string; mutate: (h: Harness) => void }> = [
    { name: "hold-review", mutate: h => h.writeSources([{ ...h.grant, hold: "review" }]) },
    { name: "hold-completed", mutate: h => h.writeSources([{ ...h.grant, hold: "completed" }]) },
    { name: "paused", mutate: h => h.writeSources([{ ...h.grant, remote_handoff: "paused" }]) },
    { name: "attempt", mutate: h => h.writeSources([{ ...h.grant, attempt: "msg_attempt" }]) },
    { name: "attempted-handoff", mutate: h => h.writeSources([{ ...h.grant, remote_handoff: "attempted" }]) },
    { name: "pending-receipt", mutate: h => h.writeSources([{ ...h.grant, receipts: [{ id: "msg_receipt", kind: "handoff", observed: null }] }]) },
    { name: "inbox", mutate: h => h.local.inbox.push({ id: "msg_inbox", sessionID: LEAD, type: "synthetic", delivery: "queue", payload: { text: "wait" }, time: { created: T } }) },
    { name: "job", mutate: h => h.local.jobs.push({ kind: "shell", id: "job_1", sessionID: LEAD, status: "running", time: { started: T }, shellID: "sh_1", command: "sleep" }) },
    { name: "active-child", mutate: h => { h.local.children.push({ id: "ses_child", parentID: LEAD }); h.local.active.add("ses_child") } },
    { name: "user-input", mutate: h => h.leadMessages().push({ id: "msg_user_new", type: "user", text: "stop", time: { created: T + 300 } }) },
    { name: "archived", mutate: h => { h.leadSession().time.archived = T + 400 } },
    { name: "moved", mutate: h => { h.leadSession().location.directory = "/synthetic/moved" } },
    { name: "stale-revision", mutate: h => h.writeSources([{ ...h.grant, revision: 2 }]) },
    { name: "stale-generation", mutate: h => h.writeSources([{ ...h.grant, generation: 1 }]) },
    { name: "unverified-identity", mutate: h => h.writeSources([{ ...h.grant, identity: JSON.stringify(["local", "fixture-local", T, "prj_lead", "/other"]) }]) },
    { name: "non-current", mutate: h => h.local.failures.set(`/api/session/${LEAD}/inbox`, 500) },
    { name: "adopted-session-wrong", mutate: h => h.writeCoordinator({ id: "ses_other" }) },
    { name: "adopted-inactive", mutate: h => h.writeCoordinator({ active: false }) },
    { name: "home-archived", mutate: h => { h.homeSession().time.archived = T + 400 } },
    { name: "home-forked", mutate: h => { h.homeSession().parentID = "ses_parent" } },
  ]
  for (const item of cases) {
    setDefaultReadiness()
    readinessCalls = []
    const h = await harness()
    try {
      item.mutate(h)
      const ready = readyItem(h, `key-${item.name}`, `request-${item.name}`)
      const controller = new AbortController()
      expect(await readyAnchor(h.exe, h.home, h.grant, `key-${item.name}`, controller.signal)).toBeUndefined()
      h.clearLog()
      await expect(dispatchReady(h.exe, h.home, h.grant, ready, controller.signal)).rejects.toThrow()
      expect(h.posts()).toHaveLength(0)
      const calls = h.calls()
      expect(calls.some(call => call.op === "--claim-ready")).toBe(false)
      const withdrawals = calls.filter(call => call.op === "--withdraw")
      expect(withdrawals).toHaveLength(1)
      expect(withdrawals[0]?.input).toEqual({
        source: LEAD, revision: 1, request: `request-${item.name}`,
      })
    } finally { h.close() }
  }
}, 30000)

test("a remote clock ambiguity refuses ready work and invalidates it", async () => {
  setDefaultReadiness()
  const h = await harness({ remote: true })
  try {
    h.remote!.offset = null
    const ready = readyItem(h, "key-clock", "request-clock")
    expect(await readyAnchor(h.exe, h.home, h.grant, "key-clock", AbortSignal.timeout(5000))).toBeUndefined()
    h.clearLog()
    await expect(dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))).rejects.toThrow()
    expect(h.posts()).toHaveLength(0)
    expect(h.calls().some(call => call.op === "--withdraw")).toBe(true)
    expect(h.calls().some(call => call.op === "--claim-ready")).toBe(false)
  } finally { h.close() }
})

test("changed anchor, newer adopted user input, missing readiness and self-hold never claim", async () => {
  const cases: Array<{
    name: string; mutate: (h: Harness) => void; readiness?: ReadinessFn;
  }> = [
    {
      name: "changed-anchor",
      mutate: h => h.leadMessages().push({
        id: "msg_new_assistant", type: "assistant", time: { created: T + 500 },
        content: [{ type: "text", text: "new" }],
      }),
    },
    {
      name: "home-user-input",
      mutate: h => h.homeMessages().push({
        id: "msg_home_new_user", type: "user", text: "wait", time: { created: T + 500 },
      }),
    },
    {
      name: "home-user-after-reply",
      mutate: h => {
        h.homeMessages().push({ id: "msg_home_new_user", type: "user", text: "wait", time: { created: T + 400 } })
        h.homeMessages().push({ id: "msg_home_reply", type: "assistant", time: { created: T + 500 }, content: [{ type: "text", text: "ok" }] })
      },
    },
    {
      name: "home-step-missing",
      mutate: h => { h.local.messages.set(HOME, h.homeMessages().filter(item => item.type !== "assistant")) },
    },
    {
      name: "readiness-missing",
      mutate: () => {},
      readiness: async () => undefined,
    },
  ]
  for (const item of cases) {
    setDefaultReadiness()
    readinessCalls = []
    const h = await harness()
    try {
      const ready = readyItem(h, `key-${item.name}`, `request-${item.name}`)
      item.mutate(h)
      if (item.readiness) readinessImpl = item.readiness
      await expect(dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))).rejects.toThrow()
      expect(h.posts()).toHaveLength(0)
      const calls = h.calls()
      expect(calls.some(call => call.op === "--claim-ready")).toBe(false)
      const withdrawals = calls.filter(call => call.op === "--withdraw")
      expect(withdrawals).toHaveLength(1)
      expect(withdrawals[0]?.input).toEqual({ source: LEAD, revision: 1, request: `request-${item.name}` })
      if (item.name === "readiness-missing") {
        expect(readinessCalls).toHaveLength(1)
        expect(readinessCalls[0]?.prior).toEqual({ anchor: "msg_anchor", advance: false })
      }
    } finally { h.close() }
  }
}, 30000)

test("a later assistant reply in the adopted session is allowed", async () => {
  setDefaultReadiness()
  const h = await harness()
  try {
    h.homeMessages().push({
      id: "msg_home_reply", type: "assistant", time: { created: T + 400 }, content: [{ type: "text", text: "noted" }],
    })
    await dispatchReady(h.exe, h.home, h.grant, readyItem(h, "key-reply", "request-reply"), AbortSignal.timeout(5000))
    expect(h.posts()).toHaveLength(1)
  } finally { h.close() }
})

test("evidence changed while claiming is withdrawn and never posted", async () => {
  setDefaultReadiness()
  const h = await harness()
  try {
    h.setScenario({ claimGate: true })
    const ready = readyItem(h, "key-race", "request-race")
    const pending = dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))
    await h.waitForFile("claim.started")
    h.leadMessages().push({
      id: "msg_raced_assistant", type: "assistant", time: { created: T + 600 },
      content: [{ type: "text", text: "raced" }],
    })
    h.releaseClaim()
    await expect(pending).rejects.toThrow()
    expect(h.posts()).toHaveLength(0)
    const withdrawals = h.calls().filter(call => call.op === "--withdraw")
    expect(withdrawals).toHaveLength(1)
    expect(withdrawals[0]?.input).toEqual({ source: LEAD, revision: 1, request: "request-race" })
  } finally { h.close() }
})

test("a source change while claiming is withdrawn and never posted", async () => {
  setDefaultReadiness()
  const h = await harness()
  try {
    h.setScenario({ claimGate: true })
    const ready = readyItem(h, "key-source-race", "request-source-race")
    const pending = dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))
    await h.waitForFile("claim.started")
    h.writeSources([{ ...h.grant, generation: 1 }])
    h.releaseClaim()
    await expect(pending).rejects.toThrow()
    expect(h.posts()).toHaveLength(0)
    expect(h.calls().filter(call => call.op === "--withdraw")).toHaveLength(1)
  } finally { h.close() }
})

test("a running lead with another hold is withdrawn, not parked", async () => {
  setDefaultReadiness()
  const h = await harness()
  try {
    h.local.active.add(LEAD)
    h.leadMessages().push({
      id: "msg_running_anchor", type: "assistant", time: { created: T + 300 },
      content: [{ type: "tool", id: "call_1", name: "fixture", state: { status: "running", input: {} } }],
    })
    const ready = readyItem(h, "key-running-hold", "request-running-hold", {
      anchor: "msg_running_anchor", advance: true,
    })
    readinessImpl = async (_endpoint, _source, _key, prior) =>
      prior?.anchor ? prior.anchor : "msg_running_anchor"
    h.homeMessages().push({ id: "msg_home_new_user", type: "user", text: "stop", time: { created: T + 600 } })
    await expect(dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))).rejects.toThrow()
    expect(h.posts()).toHaveLength(0)
    expect(h.calls().some(call => call.op === "--claim-ready")).toBe(false)
    expect(h.calls().some(call => call.op === "--withdraw")).toBe(true)
  } finally { h.close() }
})

test("concurrent dispatch claims atomically once and posts once", async () => {
  setDefaultReadiness()
  const h = await harness()
  try {
    h.setScenario({ claimOnce: true })
    const ready = readyItem(h, "key-concurrent", "request-concurrent")
    const results = await Promise.allSettled([
      dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000)),
      dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000)),
    ])
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1)
    expect(h.posts()).toHaveLength(1)
    expect(h.calls().filter(call => call.op === "--claim-ready").length).toBeGreaterThanOrEqual(1)
  } finally { h.close() }
})

test("a failed claim and an ambiguous synthetic receipt are never retried", async () => {
  setDefaultReadiness()
  const failed = await harness()
  try {
    failed.setScenario({ claimFailure: true })
    await expect(dispatchReady(
      failed.exe, failed.home, failed.grant,
      readyItem(failed, "key-claim-fail", "request-claim-fail"), AbortSignal.timeout(5000),
    )).rejects.toThrow()
    expect(failed.posts()).toHaveLength(0)
    expect(failed.calls().filter(call => call.op === "--claim-ready")).toHaveLength(1)
  } finally { failed.close() }

  const ambiguous = await harness()
  try {
    ambiguous.onSynthetic(post => Response.json({
      data: {
        id: `${String(post.body.id)}_wrong`, type: "synthetic", sessionID: post.sessionID,
        time: { created: NOW }, text: post.body.text, payload: { text: post.body.text },
      },
    }))
    await expect(dispatchReady(
      ambiguous.exe, ambiguous.home, ambiguous.grant,
      readyItem(ambiguous, "key-ambiguous", "request-ambiguous"), AbortSignal.timeout(5000),
    )).rejects.toThrow()
    expect(ambiguous.posts()).toHaveLength(1)
    expect(ambiguous.calls().filter(call => call.op === "--claim-ready")).toHaveLength(1)
  } finally { ambiguous.close() }

  const failedPost = await harness()
  try {
    failedPost.onSynthetic(() => Response.json({ _tag: "FixtureError" }, { status: 500 }))
    await expect(dispatchReady(
      failedPost.exe, failedPost.home, failedPost.grant,
      readyItem(failedPost, "key-post-fail", "request-post-fail"), AbortSignal.timeout(5000),
    )).rejects.toThrow()
    expect(failedPost.posts()).toHaveLength(1)
    expect(failedPost.calls().filter(call => call.op === "--claim-ready")).toHaveLength(1)
  } finally { failedPost.close() }
})

test("an aborted dispatch never claims or posts", async () => {
  setDefaultReadiness()
  const h = await harness()
  try {
    const controller = new AbortController()
    controller.abort()
    expect(await readyAnchor(h.exe, h.home, h.grant, "key-abort", controller.signal)).toBeUndefined()
    await expect(dispatchReady(
      h.exe, h.home, h.grant, readyItem(h, "key-abort", "request-abort"), controller.signal,
    )).rejects.toThrow()
    expect(h.posts()).toHaveLength(0)
    expect(h.calls()).toHaveLength(0)
  } finally { h.close() }
})
