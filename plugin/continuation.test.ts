import { afterEach, expect, setSystemTime, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { source } from "./access"
import { dispatchReady, readyAnchor, readyID, withdrawSuperseded } from "./continuation"
import { grantLink } from "./links"
import { readyReceipt } from "./readiness"
import { clientFor, reconcileServices } from "./service"

type RawGrant = typeof source.Type & { follow: number }
type Grant = { -readonly [K in keyof RawGrant]: RawGrant[K] }
type Ready = { step: string; anchor: string; request: string; key: string; advance: boolean }
type Msg = Record<string, any>
type Post = { origin: string; sessionID: string; body: any; auth: string | null; claimLogged: boolean }
type Call = { op: string; id: string; input?: any }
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
type Harness = {
  exe: string; home: string; lead: string; local: Fixture; remote?: Fixture; grant: Grant;
  leadMessages: () => Msg[]; homeMessages: () => Msg[]; leadSession: () => SessionInfo;
  homeSession: () => SessionInfo; updateGrant: (patch: Partial<Grant>) => void;
  arm: (ready: Ready | null) => Ready; writeSources: (list: unknown) => void;
  writeCoordinator: (value?: Record<string, unknown>) => void;
  setScenario: (value: Record<string, unknown>) => void;
  calls: () => Call[]; clearLog: () => void; posts: () => Post[]; requests: () => string[];
  onSynthetic: (fn?: (post: Post) => Response | undefined) => void;
  waitForFile: (name: string, timeout?: number) => Promise<void>; releaseClaim: () => void;
  close: () => void;
}

const T = 1_900_000_000_000
const NOW = T + 10_000
const HOME = "ses_fixture_home"
const LEAD = "ses_fixture_lead"
const KEY = "verify"
const LOCAL_ORIGIN = "http://127.0.0.1:4096"
const REMOTE_ORIGIN = "https://fixture-owner.example"
const ENV = ["HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME"] as const
const originalFetch = globalThis.fetch
const encoder = new TextEncoder()
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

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
const marker = (key: string) => ({
  type: "tool", name: "broski_ready", state: {
    status: "completed", input: { key }, content: [{ type: "text", text: readyReceipt(key) }],
  },
})
const signalMsg = (id: string, key: string, created = T + 180): Msg => ({
  id, type: "assistant", finish: "tool-calls", time: { created, completed: created + 10 }, content: [marker(key)],
})
const replyMsg = (id: string, created = T + 200, finish = "stop"): Msg => ({
  id, type: "assistant", finish, time: { created, completed: created + 50 },
  content: [{ type: "text", text: "ready" }],
})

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
} else if (op === "--claim-ready" || op === "--withdraw") {
  const input = JSON.parse(await Bun.stdin.text())
  log({ op, id, input })
  const opt = scenario()
  if (op === "--claim-ready" && opt.claimGate) {
    writeFileSync(state("claim.started"), "1")
    while (!existsSync(state("claim.release"))) await Bun.sleep(5)
  }
  if (op === "--claim-ready" && opt.claimOnce) {
    try { writeFileSync(state("claim.once"), "1", { flag: "wx" }) }
    catch { process.stdout.write(opt.onceReply ?? "taken"); process.exit(0) }
  }
  if (op === "--claim-ready" && opt.claimFailure) {
    process.stderr.write("broski-reason: busy\\n")
    process.exit(2)
  }
  const consume = () => {
    try {
      const list = JSON.parse(readFileSync(state("sources.json"), "utf8"))
      if (!Array.isArray(list)) return
      for (const item of list) {
        if (item.source === input.source && item.revision === input.revision && item.ready &&
            (!input.request || item.ready.request === input.request)) item.ready = null
      }
      writeFileSync(state("sources.json"), JSON.stringify(list))
    } catch {}
  }
  if (op === "--withdraw" || (opt.claimReply ?? "saved") === "saved") consume()
  process.stdout.write(op === "--withdraw" ? "withdrawn" : opt.claimReply ?? "saved")
} else {
  log({ op, id })
  process.stderr.write("broski-reason: invalid-data\\n")
  process.exit(2)
}
`

async function harness(options: { remote?: boolean } = {}): Promise<Harness> {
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
  local.messages.set(HOME, [
    { id: "msg_home_start", type: "user", text: "start", time: { created: T + 50 } },
    { id: "msg_request", type: "assistant", time: { created: T + 150, completed: T + 160 }, content: [{
      type: "tool", name: "broski_continue", state: { status: "completed", input: { key: KEY, step: "Run the approved tests" } },
    }] },
  ])
  const remote = options.remote ? fixture("owner", REMOTE_ORIGIN, false, process.pid + 5000) : undefined
  const leadFixture = remote ?? local
  const leadSession = sessionInfo(LEAD, "prj_lead", "/synthetic/lead")
  leadFixture.sessions.set(LEAD, leadSession)
  leadFixture.messages.set(LEAD, [signalMsg("msg_signal", KEY), replyMsg("msg_reply")])
  const service = leadFixture.local ? "local" : leadFixture.origin
  const identity = JSON.stringify([
    service, leadFixture.hostname, leadSession.time.created, leadSession.projectID, leadSession.location.directory,
  ])
  const grant: Grant = {
    source: LEAD, revision: 1, generation: 0, since: T - 1000, identity, receipts: [], follow: 0, ready: null,
    ...(leadFixture.local ? {} : {
      owner: JSON.stringify({
        endpoint: leadFixture.origin, profile: leadFixture.profile, host: leadFixture.hostname,
        created: String(leadSession.time.created), directory: leadSession.location.directory,
      }),
    }),
  }
  local.messages.get(HOME)![1].content[0].state.input.conversation = grantLink(grant)
  const requests: string[] = [], posts: Post[] = []
  let syntheticBehavior: ((post: Post) => Response | undefined) | undefined
  let closed = false
  const fixtures = new Map<string, Fixture>([[local.origin, local], ...(remote ? [[remote.origin, remote] as [string, Fixture]] : [])])
  setSystemTime(NOW)
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    const owner = fixtures.get(url.origin)
    if (!owner) throw new TypeError("fixture transport unavailable")
    const method = init?.method ?? "GET"
    requests.push(`${method} ${url.origin}${url.pathname}${url.search}`)
    const json = (body: unknown, status = 200) => Response.json(body, {
      status, headers: owner.offset === null ? {} : { date: new Date(NOW + owner.offset).toUTCString() },
    })
    const headers = new Headers(init?.headers)
    if (headers.get("authorization") !== owner.auth) return json({ _tag: "UnauthorizedError" }, 401)
    const failure = owner.failures.get(url.pathname)
    if (failure) return json({ _tag: "FixtureError" }, failure)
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
      if (syntheticBehavior) return syntheticBehavior(post) ?? json({ data: {} })
      return json({ data: {
        id: body.id, type: "synthetic", sessionID, time: { created: NOW }, text: body.text,
        description: body.description, payload: { text: body.text, description: body.description },
      } })
    }
    if (url.pathname === "/api/session/active")
      return json({ data: Object.fromEntries([...owner.active].map(id => [id, { type: "running" }])) })
    if (url.pathname === "/api/session") {
      const parent = url.searchParams.get("parentID")
      return json({ data: parent ? owner.children.filter(child => child.parentID === parent) : [], cursor: {} })
    }
    if (url.pathname === "/api/experimental/job")
      return json({ data: owner.jobs.filter(job => job.sessionID === url.searchParams.get("sessionID")) })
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
      if (url.searchParams.get("order") === "desc" || url.searchParams.has("cursor")) rows.reverse()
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
  const writeSources = (list: unknown) => write("sources.json", list)
  const coordinator = (value: Record<string, unknown> = {}) => write("coordinator.json", {
    id: HOME, memory: "", active: true, worker: null, coordinator: null, projects: [], ...value,
  })
  coordinator()
  writeSources([grant])
  write("scenario.json", {})
  writeFileSync(join(stateDir, "opencode", "service.json"),
    JSON.stringify({ id: "fixture-local", pid: process.pid, url: LOCAL_ORIGIN, version: "1.2.3", password: local.password }),
    { mode: 0o600 })
  const exe = join(root, "broski-fixture")
  writeFileSync(exe, fakeCli(root), { mode: 0o755 })
  chmodSync(exe, 0o755)
  let stop = () => {}
  if (remote) {
    const ready = Promise.withResolvers<void>()
    stop = () => reconcileServices(new Map(), () => {})
    reconcileServices(new Map([[remote.origin, {
      profile: remote.profile, roots: new Set([LEAD]),
      endpoint: { url: remote.origin, auth: { type: "basic" as const, username: "opencode", password: remote.password } },
    }]]), () => {
      try { clientFor({ origin: remote.origin, profile: remote.profile }); ready.resolve() } catch {}
    })
    const timer = setTimeout(() => ready.reject(Error("Timed out connecting remote fixture")), 2000)
    try { await ready.promise } finally { clearTimeout(timer) }
  }
  const close = () => {
    if (closed) return
    closed = true
    stop()
    globalThis.fetch = originalFetch
    setSystemTime()
    for (const key of ENV) {
      const value = previous[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
  const api: Harness = {
    exe, home: HOME, lead: LEAD, local, remote, grant,
    leadMessages: () => leadFixture.messages.get(LEAD)!,
    homeMessages: () => local.messages.get(HOME)!,
    leadSession: () => leadFixture.sessions.get(LEAD)!,
    homeSession: () => local.sessions.get(HOME)!,
    updateGrant: patch => { Object.assign(grant, patch); writeSources([grant]) },
    arm: ready => { grant.ready = ready; writeSources([grant]); return ready! },
    writeSources,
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
  cleanups.push(close)
  return api
}

const readyItem = (overrides: Partial<Ready> = {}): Ready => ({
  step: "Run the approved tests", anchor: "msg_reply", request: "msg_request", key: KEY, advance: false, ...overrides,
})

test("an uninterrupted long turn must reach its registration on the next page", async () => {
  const h = await harness()
  try {
    h.leadMessages().unshift(...Array.from({ length: 55 }, (_, i) => replyMsg(`msg_build_${i}`, T + i, "tool-calls")))
    const ready = h.arm(readyItem({ anchor: "msg_build_0", advance: true }))
    await dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))
    expect(h.requests().some(path => path.includes("cursor=50"))).toBe(true)
    expect(h.posts()).toHaveLength(1)
  } finally { h.close() }
})

test("readyAnchor uses real readiness for idle and running registration", async () => {
  const idle = await harness()
  try {
    expect(await readyAnchor(idle.exe, idle.home, idle.grant, KEY, AbortSignal.timeout(5000)))
      .toEqual({ anchor: "msg_reply", advance: false })
    expect(idle.calls().some(call => call.op === "--claim-ready" || call.op === "--withdraw")).toBe(false)
    expect(idle.posts()).toHaveLength(0)
  } finally { idle.close() }

  const busy = await harness()
  try {
    busy.local.active.add(LEAD)
    busy.leadMessages().splice(0, busy.leadMessages().length, {
      id: "msg_running", type: "assistant", finish: "tool-calls", time: { created: T + 180, completed: T + 190 },
      content: [{ type: "text", text: "working" }],
    })
    expect(await readyAnchor(busy.exe, busy.home, busy.grant, KEY, AbortSignal.timeout(5000)))
      .toEqual({ anchor: "msg_running", advance: true })
    expect(busy.calls().some(call => call.op === "--claim-ready" || call.op === "--withdraw")).toBe(false)
  } finally { busy.close() }
})

test("dispatchReady parks while running, ignores advanced latest, then uses the latest final reply", async () => {
  const h = await harness()
  try {
    h.local.active.add(LEAD)
    h.leadMessages().splice(0, h.leadMessages().length, {
      id: "msg_running", type: "assistant", finish: "tool-calls", time: { created: T + 180, completed: T + 190 },
      content: [{ type: "text", text: "working" }],
    })
    const ready = h.arm(readyItem({ anchor: "msg_running", advance: true }))
    h.leadMessages().push({
      id: "msg_running_later", type: "assistant", finish: "tool-calls", time: { created: T + 195, completed: T + 199 },
      content: [{ type: "text", text: "still working" }],
    })
    await dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))
    expect(h.calls().some(call => call.op === "--claim-ready" || call.op === "--withdraw")).toBe(false)
    expect(h.posts()).toHaveLength(0)
    // Completion chain: the running anchor completed its broski_ready tool and a final reply followed.
    h.local.active.delete(LEAD)
    h.leadMessages().splice(0, h.leadMessages().length,
      signalMsg("msg_running", KEY), replyMsg("msg_reply", T + 220))
    await dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))
    expect(h.posts()).toHaveLength(1)
    const [post] = h.posts()
    expect(post!.body.id).toBe(readyID(LEAD, "msg_request"))
    expect(post!.body.text).toContain("Run the approved tests")
    expect(post!.body.text).not.toContain("msg_request")
    expect(post!.body.description).toBe("Broski · ready work")
    expect(post!.claimLogged).toBe(true)
    const claims = h.calls().filter(call => call.op === "--claim-ready")
    expect(claims).toHaveLength(1)
    expect(claims[0]?.input).toEqual({
      source: LEAD, revision: 1, generation: 0, identity: h.grant.identity,
      step: "Run the approved tests", anchor: "msg_running", request: "msg_request", key: KEY, advance: true,
    })
    expect(h.calls().some(call => call.op === "--withdraw")).toBe(false)
  } finally { h.close() }
})

test("dispatchReady sends one local synthetic with the approved step and request ID", async () => {
  const h = await harness()
  try {
    const ready = h.arm(readyItem())
    h.updateGrant({ generation: 1 })
    await dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))
    expect(h.posts()).toHaveLength(1)
    const [post] = h.posts()
    expect(post).toMatchObject({ origin: LOCAL_ORIGIN, sessionID: LEAD, claimLogged: true })
    expect(post!.body.id).toBe(readyID(LEAD, "msg_request"))
    expect(post!.body.id).toMatch(/^msg_[A-Za-z0-9_-]+$/)
    expect(post!.body.delivery).toBe("steer")
    expect(post!.body.text).toContain("not from the user")
    expect(post!.body.text).toContain("Run the approved tests")
    expect(h.calls().filter(call => call.op === "--claim-ready")[0]?.input).toMatchObject({
      generation: 1, step: "Run the approved tests", anchor: "msg_reply",
      request: "msg_request", key: KEY, advance: false,
    })
    expect(h.calls().map(call => call.op)).toEqual([
      "--coordinator", "--sources", "--claim-ready", "--coordinator", "--sources",
    ])
    expect(h.requests().some(path => /\/prompt|\/command|\/notice|\/handoff/.test(path))).toBe(false)
  } finally { h.close() }
})

test("dispatchReady sends over HTTPS and allows attempted only with an observed handoff receipt", async () => {
  const allowed = await harness({ remote: true })
  try {
    const ready = allowed.arm(readyItem())
    allowed.updateGrant({
      remote_handoff: "attempted",
      receipts: [{ id: "msg_handoff_receipt", kind: "handoff", observed: NOW }],
    })
    await dispatchReady(allowed.exe, allowed.home, allowed.grant, ready, AbortSignal.timeout(5000))
    expect(allowed.posts()).toHaveLength(1)
    expect(allowed.posts()[0]).toMatchObject({
      origin: REMOTE_ORIGIN, sessionID: LEAD, auth: allowed.remote!.auth, claimLogged: true,
    })
    expect(allowed.posts()[0]!.body.id).toBe(readyID(LEAD, "msg_request"))
  } finally { allowed.close() }

  const refused = await harness({ remote: true })
  try {
    const ready = refused.arm(readyItem())
    refused.updateGrant({ remote_handoff: "attempted", receipts: [] })
    await expect(dispatchReady(
      refused.exe, refused.home, refused.grant, ready, AbortSignal.timeout(5000),
    )).rejects.toThrow()
    expect(refused.posts()).toHaveLength(0)
    expect(refused.calls().some(call => call.op === "--claim-ready")).toBe(false)
    expect(refused.calls().some(call => call.op === "--withdraw")).toBe(true)
  } finally { refused.close() }
})

test("readyID is deterministic and derived from the request", () => {
  expect(readyID(LEAD, "msg_request")).toBe(readyID(LEAD, "msg_request"))
  expect(readyID(LEAD, "msg_request")).not.toBe(readyID(LEAD, "msg_other"))
  expect(readyID(LEAD, "msg_request")).not.toBe(readyID("ses_other", "msg_request"))
  expect(readyID(LEAD, "msg_request")).toMatch(/^msg_[A-Za-z0-9_-]+$/)
})

test("self loops and aborts never claim or post", async () => {
  const h = await harness()
  try {
    const selfGrant = { ...h.grant, source: h.home }
    expect(await readyAnchor(h.exe, h.home, selfGrant, KEY, AbortSignal.timeout(5000))).toBeUndefined()
    await expect(dispatchReady(
      h.exe, h.home, selfGrant, readyItem(), AbortSignal.timeout(5000),
    )).rejects.toThrow()
    expect(h.calls()).toHaveLength(0)
    const controller = new AbortController()
    controller.abort()
    expect(await readyAnchor(h.exe, h.home, h.grant, KEY, controller.signal)).toBeUndefined()
    await expect(dispatchReady(
      h.exe, h.home, h.grant, readyItem(), controller.signal,
    )).rejects.toThrow()
    expect(h.posts()).toHaveLength(0)
    expect(h.calls()).toHaveLength(0)
  } finally { h.close() }
})

test("holds and unsafe evidence refuse both paths and withdraw after arming", async () => {
  const cases: Array<{ name: string; mutate: (h: Harness) => void }> = [
    { name: "hold-review", mutate: h => h.updateGrant({ hold: "review" }) },
    { name: "hold-completed", mutate: h => h.updateGrant({ hold: "completed" }) },
    { name: "paused", mutate: h => h.updateGrant({ remote_handoff: "paused" }) },
    { name: "attempt", mutate: h => h.updateGrant({ attempt: "msg_attempt" }) },
    { name: "attempted-no-receipt", mutate: h => h.updateGrant({ remote_handoff: "attempted", receipts: [] }) },
    { name: "pending-receipt", mutate: h => h.updateGrant({ receipts: [{ id: "msg_receipt", kind: "handoff", observed: null }] }) },
    { name: "inbox", mutate: h => h.local.inbox.push({ id: "msg_inbox", sessionID: LEAD, type: "synthetic", delivery: "queue", payload: { text: "wait" }, time: { created: T } }) },
    { name: "job", mutate: h => h.local.jobs.push({ kind: "shell", id: "job_1", sessionID: LEAD, status: "running", time: { started: T }, shellID: "sh_1", command: "sleep" }) },
    { name: "active-child", mutate: h => { h.local.children.push({ id: "ses_child", parentID: LEAD }); h.local.active.add("ses_child") } },
    { name: "user-input", mutate: h => h.leadMessages().push({ id: "msg_user_new", type: "user", text: "stop", time: { created: T + 300 } }) },
    { name: "archived", mutate: h => { h.leadSession().time.archived = T + 400 } },
    { name: "moved", mutate: h => { h.leadSession().location.directory = "/synthetic/moved" } },
    { name: "unverified-identity", mutate: h => h.updateGrant({ identity: JSON.stringify(["local", "fixture-local", T, "prj_lead", "/other"]) }) },
    { name: "non-current", mutate: h => h.local.failures.set(`/api/session/${LEAD}/inbox`, 500) },
    { name: "adopted-wrong", mutate: h => h.writeCoordinator({ id: "ses_other" }) },
    { name: "adopted-inactive", mutate: h => h.writeCoordinator({ active: false }) },
    { name: "home-archived", mutate: h => { h.homeSession().time.archived = T + 400 } },
    { name: "home-forked", mutate: h => { h.homeSession().parentID = "ses_parent" } },
  ]
  for (const item of cases) {
    const h = await harness()
    try {
      item.mutate(h)
      const ready = readyItem({ request: `msg_${item.name.replace(/[^A-Za-z0-9_-]/g, "_")}` })
      expect(await readyAnchor(h.exe, h.home, h.grant, KEY, AbortSignal.timeout(5000))).toBeUndefined()
      h.clearLog()
      h.arm(ready)
      await expect(dispatchReady(
        h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000),
      )).rejects.toThrow()
      expect(h.posts()).toHaveLength(0)
      const calls = h.calls()
      expect(calls.some(call => call.op === "--claim-ready")).toBe(false)
      const withdrawals = calls.filter(call => call.op === "--withdraw")
      expect(withdrawals).toHaveLength(1)
      expect(withdrawals[0]?.input).toEqual({ source: LEAD, revision: 1, request: ready.request })
    } finally { h.close() }
  }
}, 30000)

test("changed anchor, adopted user input, missing request and missing readiness withdraw without claiming", async () => {
  const cases: Array<{ name: string; mutate: (h: Harness, ready: Ready) => void }> = [
    { name: "changed-anchor", mutate: h => h.leadMessages().push(replyMsg("msg_new", T + 500)) },
    { name: "home-user-input", mutate: h => h.homeMessages().push({ id: "msg_home_user", type: "user", text: "wait", time: { created: T + 500 } }) },
    { name: "home-active", mutate: h => h.local.active.add(HOME) },
    { name: "home-wrong-link", mutate: h => { h.homeMessages()[1].content[0].state.input.conversation = "other" } },
    { name: "home-device-replied", mutate: h => {
      h.homeMessages().push({ id: "msg_device", type: "synthetic", text: "stop", time: { created: T + 400 } })
      h.homeMessages().push(replyMsg("msg_answer", T + 500))
    } },
    { name: "home-device-note", mutate: h => h.homeMessages().push({
      id: "msg_note", type: "synthetic", metadata: { broski: { note: true } }, time: { created: T + 400 },
    }) },
    { name: "home-interrupted", mutate: h => h.homeMessages().push({ id: "msg_idle", type: "idle", outcome: "interrupted", time: { created: T + 450 } }) },
    { name: "home-tool-failed", mutate: h => { h.homeMessages()[1].content[0].state.status = "error" } },
    { name: "home-inbox", mutate: h => h.local.inbox.push({ id: "msg_wait", sessionID: HOME }) },
    { name: "home-user-after-reply", mutate: h => {
      h.homeMessages().push({ id: "msg_home_user", type: "user", text: "wait", time: { created: T + 400 } })
      h.homeMessages().push(replyMsg("msg_home_reply", T + 500))
    } },
    { name: "home-request-missing", mutate: h => { h.local.messages.set(HOME, [replyMsg("msg_other_home", T + 500)]) } },
    { name: "readiness-missing", mutate: (_h, ready) => { ready.key = "other" } },
  ]
  for (const item of cases) {
    const h = await harness()
    try {
      const ready = readyItem()
      item.mutate(h, ready)
      h.arm(ready)
      await expect(dispatchReady(
        h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000),
      )).rejects.toThrow()
      expect(h.posts()).toHaveLength(0)
      const calls = h.calls()
      expect(calls.some(call => call.op === "--claim-ready")).toBe(false)
      const withdrawals = calls.filter(call => call.op === "--withdraw")
      expect(withdrawals).toHaveLength(1)
      expect(withdrawals[0]?.input).toEqual({ source: LEAD, revision: 1, request: "msg_request" })
    } finally { h.close() }
  }
}, 30000)

test("remote clock ambiguity and stale grant evidence refuse and withdraw", async () => {
  const remote = await harness({ remote: true })
  try {
    remote.remote!.offset = null
    expect(await readyAnchor(remote.exe, remote.home, remote.grant, KEY, AbortSignal.timeout(5000))).toBeUndefined()
    const ready = remote.arm(readyItem())
    remote.clearLog()
    await expect(dispatchReady(
      remote.exe, remote.home, remote.grant, ready, AbortSignal.timeout(5000),
    )).rejects.toThrow()
    expect(remote.posts()).toHaveLength(0)
    expect(remote.calls().some(call => call.op === "--withdraw")).toBe(true)
    expect(remote.calls().some(call => call.op === "--claim-ready")).toBe(false)
  } finally { remote.close() }

  const stale = await harness()
  try {
    stale.updateGrant({ revision: 2 })
    const old = { ...stale.grant, revision: 1 }
    const ready = readyItem()
    stale.arm(ready)
    expect(await readyAnchor(stale.exe, stale.home, old, KEY, AbortSignal.timeout(5000))).toBeUndefined()
    stale.clearLog()
    await expect(dispatchReady(
      stale.exe, stale.home, old, ready, AbortSignal.timeout(5000),
    )).rejects.toThrow()
    expect(stale.posts()).toHaveLength(0)
    expect(stale.calls().some(call => call.op === "--withdraw")).toBe(true)
  } finally { stale.close() }
})

test("owner changes clear only older steps, without contacting remote leads", async () => {
  const h = await harness({ remote: true })
  try {
    const grant = { ...h.grant, ready: readyItem({ advance: true }) }
    const check = () => withdrawSuperseded(h.exe, h.home, [grant], AbortSignal.timeout(5000))
    h.homeMessages().push({ id: "msg_status", type: "synthetic", metadata: { broski: { followUp: true } }, time: { created: T + 350 } })
    await check()
    expect(h.calls()).toHaveLength(0)
    h.homeMessages().push({ id: "msg_change", type: "user", text: "change the plan", time: { created: T + 400 } })
    await check()
    expect(h.calls()).toEqual([{ op: "--withdraw", id: HOME, input: { source: LEAD, revision: 1, request: "msg_request" } }])
    expect(h.requests().filter(path => path.includes(REMOTE_ORIGIN) && !path.includes("/api/event"))).toHaveLength(0)
    expect(h.posts()).toHaveLength(0)
  } finally { h.close() }
})

test("the internal follow-up and final assistant reply are allowed", async () => {
  const h = await harness()
  try {
    const ready = h.arm(readyItem())
    h.homeMessages().push({ id: "msg_status", type: "synthetic", metadata: { broski: { followUp: true } }, time: { created: T + 350 } })
    h.homeMessages().push(replyMsg("msg_home_reply", T + 400))
    await dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000))
    expect(h.posts()).toHaveLength(1)
  } finally { h.close() }
})

test("evidence changed while claiming is withdrawn and never posted", async () => {
  const anchorRace = await harness()
  try {
    anchorRace.setScenario({ claimGate: true })
    const ready = anchorRace.arm(readyItem())
    const pending = dispatchReady(anchorRace.exe, anchorRace.home, anchorRace.grant, ready, AbortSignal.timeout(5000))
    await anchorRace.waitForFile("claim.started")
    anchorRace.leadMessages().push(replyMsg("msg_raced", T + 600))
    anchorRace.releaseClaim()
    await expect(pending).rejects.toThrow()
    expect(anchorRace.posts()).toHaveLength(0)
    expect(anchorRace.calls().filter(call => call.op === "--withdraw")).toHaveLength(1)
  } finally { anchorRace.close() }

  const sourceRace = await harness()
  try {
    sourceRace.setScenario({ claimGate: true })
    const ready = sourceRace.arm(readyItem())
    const pending = dispatchReady(sourceRace.exe, sourceRace.home, sourceRace.grant, ready, AbortSignal.timeout(5000))
    await sourceRace.waitForFile("claim.started")
    sourceRace.writeSources([{ ...sourceRace.grant, generation: 1 }])
    sourceRace.releaseClaim()
    await expect(pending).rejects.toThrow()
    expect(sourceRace.posts()).toHaveLength(0)
    expect(sourceRace.calls().filter(call => call.op === "--withdraw")).toHaveLength(1)
  } finally { sourceRace.close() }
})

test("running with another hold is withdrawn, not parked", async () => {
  const h = await harness()
  try {
    h.local.active.add(LEAD)
    h.leadMessages().splice(0, h.leadMessages().length, {
      id: "msg_running", type: "assistant", finish: "tool-calls", time: { created: T + 180, completed: T + 190 },
      content: [{ type: "text", text: "working" }],
    })
    const ready = h.arm(readyItem({ anchor: "msg_running", advance: true }))
    h.homeMessages().push({ id: "msg_home_user", type: "user", text: "stop", time: { created: T + 600 } })
    await expect(dispatchReady(
      h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000),
    )).rejects.toThrow()
    expect(h.posts()).toHaveLength(0)
    expect(h.calls().some(call => call.op === "--claim-ready")).toBe(false)
    expect(h.calls().some(call => call.op === "--withdraw")).toBe(true)
  } finally { h.close() }
})

test("concurrent dispatch claims atomically once and posts once", async () => {
  const h = await harness()
  try {
    h.setScenario({ claimOnce: true })
    const ready = h.arm(readyItem())
    const results = await Promise.allSettled([
      dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000)),
      dispatchReady(h.exe, h.home, h.grant, ready, AbortSignal.timeout(5000)),
    ])
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1)
    expect(h.posts()).toHaveLength(1)
  } finally { h.close() }
})

test("failed claims and ambiguous receipts are never retried", async () => {
  const failed = await harness()
  try {
    failed.setScenario({ claimFailure: true })
    const ready = failed.arm(readyItem())
    await expect(dispatchReady(
      failed.exe, failed.home, failed.grant, ready, AbortSignal.timeout(5000),
    )).rejects.toThrow()
    expect(failed.posts()).toHaveLength(0)
    expect(failed.calls().filter(call => call.op === "--claim-ready")).toHaveLength(1)
  } finally { failed.close() }

  const wrong = await harness()
  try {
    const ready = wrong.arm(readyItem())
    wrong.onSynthetic(post => Response.json({ data: {
      id: `${String(post.body.id)}_wrong`, type: "synthetic", sessionID: post.sessionID,
      time: { created: NOW }, text: post.body.text, payload: { text: post.body.text },
    } }))
    await expect(dispatchReady(
      wrong.exe, wrong.home, wrong.grant, ready, AbortSignal.timeout(5000),
    )).rejects.toThrow()
    expect(wrong.posts()).toHaveLength(1)
    expect(wrong.calls().filter(call => call.op === "--claim-ready")).toHaveLength(1)
  } finally { wrong.close() }

  const failedPost = await harness()
  try {
    const ready = failedPost.arm(readyItem())
    failedPost.onSynthetic(() => Response.json({ _tag: "FixtureError" }, { status: 500 }))
    await expect(dispatchReady(
      failedPost.exe, failedPost.home, failedPost.grant, ready, AbortSignal.timeout(5000),
    )).rejects.toThrow()
    expect(failedPost.posts()).toHaveLength(1)
    expect(failedPost.calls().filter(call => call.op === "--claim-ready")).toHaveLength(1)
  } finally { failedPost.close() }
})
