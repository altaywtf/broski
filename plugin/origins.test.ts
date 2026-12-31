import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { Effect } from "effect"
import { inspect } from "./projects"
import { clientFor, reconcileServices } from "./service"

const T = 1_900_000_000_000
const NOW = T + 10_000
const HOME = "ses_home"
const LOCAL = { url: "http://127.0.0.1:4096" }
const originalFetch = globalThis.fetch
const encoder = new TextEncoder()

type Message = Record<string, unknown>
type Fixture = {
  origin: string
  hostname: string
  pid: number
  password: string
  auth: string
  offline: boolean
  sessions: Map<string, Message>
  active: Set<string>
  inbox: Map<string, Message[]>
  messages: Map<string, Message[]>
  jobs: Map<string, Message[]>
  failures: Map<string, number>
  requests: string[]
  offset: number | null
}
type Grant = Parameters<typeof inspect>[2]

const fixture = (name: string, pid: number, password: string): Fixture => ({
  origin: `https://${name}.example`, hostname: name, pid, password,
  auth: "Basic " + Buffer.from(`opencode:${password}`).toString("base64"),
  offline: false, sessions: new Map(), active: new Set(), inbox: new Map(), messages: new Map(),
  jobs: new Map(), failures: new Map(), requests: [], offset: 0,
})
const sessionInfo = (id: string, projectID: string, directory: string, created = T): Message => ({
  id, projectID, agent: "build", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created, updated: created }, location: { directory },
})
const userMessage = (id: string, text: string, created: number): Message => ({
  id, type: "user", text, time: { created },
})
const assistantAction = (id: string, created: number): Message => ({
  id, type: "assistant", agent: "build", time: { created },
  content: [{
    id: `${id}_tool`, type: "tool", name: "fixture_tool",
    state: { status: "completed", input: {}, content: [{ type: "text", text: "fixture" }] },
  }],
})
const pendingInbox = (id: string, sessionID: string, created = T): Message => ({
  id, sessionID, type: "synthetic", delivery: "queue",
  payload: { text: "fixture pending" }, time: { created },
})
const runningJob = (id: string, sessionID: string): Message => ({
  kind: "shell", id, sessionID, status: "running", time: { started: T },
  shellID: "sh_fixture", command: "fixture command",
})

const install = (...list: Fixture[]) => {
  const fixtures = new Map(list.map(item => [item.origin, item]))
  setSystemTime(NOW)
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    const service = fixtures.get(url.origin)
    if (!service) throw new TypeError("fixture transport unavailable")
    const json = (body: unknown, status = 200) => Response.json(body, {
      status, headers: service.offset === null ? {} : { date: new Date(NOW + service.offset).toUTCString() },
    })
    service.requests.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`)
    if (service.offline) throw new TypeError("fixture transport unavailable")
    if (new Headers(init?.headers).get("authorization") !== service.auth) {
      return json({ _tag: "UnauthorizedError", message: "Authentication required" }, 401)
    }
    if ((init?.method ?? "GET") !== "GET") return json({ _tag: "MethodNotAllowed" }, 405)
    const failure = service.failures.get(url.pathname)
    if (failure) return json({ _tag: "FixtureError", message: "fixture failure" }, failure)
    if (url.pathname === "/api/info") {
      return json({ version: "2.7.0", pid: service.pid, hostname: service.hostname, urls: [service.origin], paths: { tmp: "/tmp" } })
    }
    if (url.pathname === "/api/event") {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"type":"server.connected","id":"evt_connected","data":{}}\n\n'))
          init?.signal?.addEventListener("abort", () => controller.close(), { once: true })
        },
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    }
    if (url.pathname === "/api/session/active") {
      return json({ data: Object.fromEntries(Array.from(service.active, id => [id, { type: "running" }])) })
    }
    if (url.pathname === "/api/session") return json({ data: [], cursor: {} })
    if (url.pathname === "/api/experimental/job") {
      return json({ data: service.jobs.get(url.searchParams.get("sessionID") ?? "") ?? [] })
    }
    const sessionRoute = /^\/api\/session\/([^/]+)(?:\/(inbox|message))?$/.exec(url.pathname)
    if (sessionRoute) {
      const [, id, operation] = sessionRoute
      if (operation === "inbox") return json({ data: service.inbox.get(id!) ?? [] })
      if (operation === "message") {
        const all = service.messages.get(id!) ?? []
        const type = url.searchParams.get("type")
        const filtered = type ? all.filter(item => item.type === type) : [...all]
        if (url.searchParams.get("order") === "desc") filtered.reverse()
        return json({ data: filtered, cursor: {} })
      }
      const data = service.sessions.get(id!)
      return data ? json({ data }) : json({ _tag: "SessionNotFoundError" }, 404)
    }
    return json({ _tag: "NotFound" }, 404)
  }) as typeof fetch
}

const connect = async (...targets: Array<{ service: Fixture; profile: string; roots: string[] }>) => {
  const ready = Promise.withResolvers<void>()
  reconcileServices(new Map(targets.map(({ service, profile, roots }) => [service.origin, {
    profile,
    roots: new Set(roots),
    endpoint: { url: service.origin, auth: { type: "basic", username: "opencode", password: service.password } },
  }])), () => {
    try {
      for (const { service, profile } of targets) clientFor({ origin: service.origin, profile })
      ready.resolve()
    } catch { /* waiting for server.connected */ }
  })
  const timeout = setTimeout(() => ready.reject(Error("Timed out connecting fixture services")), 2000)
  try { await ready.promise } finally { clearTimeout(timeout) }
}

const created = (session: Message) => (session.time as { created: number }).created
const directory = (session: Message) => (session.location as { directory: string }).directory
const owner = (service: Fixture, session: Message, profile: string) => JSON.stringify({
  endpoint: service.origin, profile, host: service.hostname,
  created: String(created(session)), directory: directory(session),
})
const identity = (service: Fixture, session: Message) => JSON.stringify([
  service.origin, service.hostname, created(session), session.projectID, directory(session),
])
const grant = (service: Fixture, session: Message, profile: string, extra: Partial<Grant> = {}): Grant => ({
  source: session.id as string, revision: 1, generation: 0, since: T,
  identity: identity(service, session), owner: owner(service, session, profile), ...extra,
})
const observe = (input: Grant) => Effect.runPromise(inspect(LOCAL, HOME, input))
const hasReason = (observed: object) =>
  "reason" in observed && typeof observed.reason === "string" && observed.reason.length > 0

type Seed = {
  messages?: Message[]
  inbox?: Message[]
  jobs?: Message[]
  offset?: number | null
  created?: number
}
const single = async (name: string, pid: number, source: string, seed: Seed = {}) => {
  const service = fixture(name, pid, `secret-${name}`)
  service.offset = seed.offset === undefined ? 0 : seed.offset
  const session = sessionInfo(source, "prj_fixture", "/synthetic/a", seed.created ?? T)
  service.sessions.set(source, session)
  service.messages.set(source, seed.messages ?? [])
  service.inbox.set(source, seed.inbox ?? [])
  service.jobs.set(source, seed.jobs ?? [])
  install(service)
  await connect({ service, profile: name, roots: [source] })
  return { a: service, session, input: grant(service, session, name) }
}
const pair = async (sourceA: string, sourceB: string) => {
  const a = fixture("fixture-a", 51001, "secret-a")
  const b = fixture("fixture-b", 52002, "secret-b")
  const sessionA = sessionInfo(sourceA, "prj_fixture_a", "/synthetic/a", T - 20000)
  const sessionB = sourceA === sourceB ? sessionA : sessionInfo(sourceB, "prj_fixture_b", "/synthetic/b", T - 20000)
  a.sessions.set(sourceA, sessionA)
  b.sessions.set(sourceB, sessionB)
  install(a, b)
  await connect(
    { service: a, profile: "fixture-a", roots: [sourceA] },
    { service: b, profile: "fixture-b", roots: [sourceB] },
  )
  return { a, b, sessionA, sessionB }
}

afterEach(() => {
  setSystemTime()
  reconcileServices(new Map(), () => {})
  globalThis.fetch = originalFetch
})

describe("production inspect over HTTPS origins", () => {
  test("untrusted, missing or invalid time cannot establish current evidence", async () => {
    const source = "ses_unordered"
    const { a, input } = await single("fixture-a", 50001, source, { created: T - 20000 })
    for (const messages of [
      [userMessage("msg_stop", "Broski: cancel", T + 2000), assistantAction("msg_action", T + 3000)],
      [],
    ]) {
      a.messages.set(source, messages)
      for (const offset of [null, -60000, 60000]) {
        a.offset = offset
        const observed = await observe(input)
        expect(observed).toMatchObject({ coverage: "unavailable" })
        expect(hasReason(observed)).toBe(true)
        expect("action" in observed && observed.action).toBeFalsy()
        expect("cancel" in observed && observed.cancel).toBeFalsy()
      }
    }
  })

  for (const offset of [-5000, 0, 5000]) {
    test(`orders inputs against the grant with ${offset}ms skew`, async () => {
      const source = "ses_clock"
      const { a, input } = await single("fixture-a", 50001, source, { offset, created: T - 20000 })
      const at = (delta: number) => {
        a.messages.set(source, [userMessage("msg_stop", "Broski: cancel", T + offset + delta)])
        return observe(input)
      }
      expect(await at(-50)).toMatchObject({ coverage: "current", latest: "", cancel: "" })
      expect(await at(50)).toMatchObject({ coverage: "unavailable" })
      expect(await at(1000)).toMatchObject({ coverage: "unavailable" })
      expect(await at(1999)).toMatchObject({ coverage: "unavailable" })
      expect(await at(2000)).toMatchObject({ coverage: "current", cancel: "msg_stop" })
    })
  }

  test("inspects two origins with separate clients and no cross-session reads", async () => {
    const sourceA = "ses_fixture_a"
    const sourceB = "ses_fixture_b"
    const { a, b, sessionA, sessionB } = await pair(sourceA, sourceB)
    a.messages.set(sourceA, [assistantAction("msg_action_a", T + 2000), userMessage("msg_user_a", "old prompt", T - 200)])
    a.inbox.set(sourceA, [])
    b.messages.set(sourceB, [assistantAction("msg_action_b", T + 2000), userMessage("msg_user_b", "old prompt", T - 200)])
    b.inbox.set(sourceB, [])
    b.active.add(sourceB)
    a.requests.length = 0
    b.requests.length = 0

    const first = await observe(grant(a, sessionA, "fixture-a"))
    const second = await observe(grant(b, sessionB, "fixture-b"))

    expect(first).toMatchObject({
      source: sourceA, revision: 1, generation: 0, coverage: "current",
      latest: "", cancel: "", execution: "idle", action: "msg_action_a",
    })
    expect(second).toMatchObject({
      source: sourceB, revision: 1, generation: 0, coverage: "current",
      latest: "", cancel: "", execution: "running", action: "msg_action_b",
    })
    expect("identity" in first && first.identity).not.toBe("identity" in second && second.identity)
    expect(a.requests.every(line => line.startsWith("GET /api/") && !line.includes(sourceB))).toBe(true)
    expect(b.requests.every(line => line.startsWith("GET /api/") && !line.includes(sourceA))).toBe(true)
    expect(a.requests.some(line => line.includes(`/api/experimental/job?sessionID=${sourceA}`))).toBe(true)
    expect(b.requests.some(line => line.includes(`/api/experimental/job?sessionID=${sourceB}`))).toBe(true)
  })

  test("concurrent inspections keep opposite-skew clocks separate", async () => {
    const sourceA = "ses_concurrent_a"
    const sourceB = "ses_concurrent_b"
    const { a, b, sessionA, sessionB } = await pair(sourceA, sourceB)
    a.offset = 5000
    b.offset = -5000
    a.messages.set(sourceA, [userMessage("msg_cancel_a", "Broski: cancel", T + 5000 + 2000), assistantAction("msg_action_a", T + 5000 + 2000)])
    a.inbox.set(sourceA, [])
    b.messages.set(sourceB, [userMessage("msg_cancel_b", "Broski: cancel", T - 5000 + 2000), assistantAction("msg_action_b", T - 5000 + 2000)])
    b.inbox.set(sourceB, [])

    const [first, second] = await Promise.all([
      observe(grant(a, sessionA, "fixture-a")),
      observe(grant(b, sessionB, "fixture-b")),
    ])

    expect(first).toMatchObject({
      source: sourceA, coverage: "current", latest: "msg_cancel_a", cancel: "msg_cancel_a", action: "msg_action_a",
    })
    expect(second).toMatchObject({
      source: sourceB, coverage: "current", latest: "msg_cancel_b", cancel: "msg_cancel_b", action: "msg_action_b",
    })
  })

  test("rejects a wrong pin for the same session ID before any evidence reads", async () => {
    const source = "ses_fixture_copy"
    const { a, b, sessionA, sessionB } = await pair(source, source)
    a.messages.set(source, [userMessage("msg_user_a", "fixture", T - 10)])
    a.inbox.set(source, [])
    b.messages.set(source, [userMessage("msg_user_b", "fixture copy", T - 10)])
    b.inbox.set(source, [pendingInbox("msg_pending_b", source)])
    b.active.add(source)
    b.jobs.set(source, [runningJob("job_copy", source)])

    const first = await observe(grant(a, sessionA, "fixture-a"))
    expect(first).toMatchObject({ coverage: "current" })
    const pinned = "identity" in first ? first.identity : ""
    expect(pinned).toContain("fixture-a")
    b.requests.length = 0

    const copied = await observe(grant(b, sessionB, "fixture-b", { identity: pinned }))

    expect(copied).toMatchObject({ source, revision: 1, generation: 0, coverage: "unavailable", reason: "" })
    expect(b.requests.length).toBe(2)
    expect(b.requests.every(line => line.startsWith("GET /api/info") || line === `GET /api/session/${source}`)).toBe(true)
    expect(b.requests.some(line => /\/inbox|\/message|experimental\/job|session\/active|session\?parentID/.test(line))).toBe(false)
  })

  test("rejects a wrong hostname before reading the session", async () => {
    const source = "ses_fixture_hostname"
    const { a, input } = await single("fixture-a", 55001, source)
    a.requests.length = 0
    a.hostname = "fixture-other"

    const observed = await observe(input)

    expect(observed).toMatchObject({ source, revision: 1, generation: 0, coverage: "unavailable" })
    expect(a.requests).toEqual(["GET /api/info"])
  })

  test("rejects direct 401 authentication failure before reading the session", async () => {
    const source = "ses_fixture_unauthorized"
    const { a, input } = await single("fixture-a", 55501, source)
    a.requests.length = 0
    a.auth = "Basic invalid"

    await expect(observe(input)).rejects.toThrow()
    expect(a.requests).toEqual(["GET /api/info"])
  })

  test("keeps pending inbox pending when recent steering exists", async () => {
    const source = "ses_fixture_pending_prompt"
    const { a, input } = await single("fixture-a", 57001, source, {
      messages: [userMessage("msg_recent_prompt", "new prompt", T + 2000)],
      inbox: [pendingInbox("msg_pending_prompt", source)],
    })
    a.requests.length = 0

    const observed = await observe(input)

    expect(observed).toMatchObject({ source, revision: 1, generation: 0, coverage: "pending", background: false })
    expect("latest" in observed).toBe(false)
    expect("cancel" in observed).toBe(false)
    expect(a.requests.some(line => line.includes(`/api/session/${source}/message?`) && line.includes("type=user"))).toBe(true)
  })

  test("filters background shell jobs by session and ignores wrong-session jobs", async () => {
    const source = "ses_fixture_job"
    const { a, input } = await single("fixture-a", 57501, source, {
      jobs: [runningJob("job_wrong", "ses_fixture_other")],
    })
    a.requests.length = 0

    const ignored = await observe(input)
    expect(ignored).toMatchObject({ coverage: "current", latest: "", cancel: "" })
    expect(a.requests.some(line => line.includes(`/api/experimental/job?sessionID=${source}`))).toBe(true)

    a.jobs.set(source, [runningJob("job_wrong", "ses_fixture_other"), runningJob("job_source", source)])
    const background = await observe(input)
    expect(background).toMatchObject({ coverage: "pending", background: true })
    expect("latest" in background).toBe(false)
    expect("cancel" in background).toBe(false)
  })

  test("orders an observed receipt beyond the window only when the action is after it", async () => {
    const source = "ses_fixture_receipt"
    const { a, session } = await single("fixture-a", 57801, source, {
      messages: [assistantAction("msg_action", T + 2000)],
    })

    const observed = await observe(grant(a, session, "fixture-a", {
      receipts: [{ id: "msg_receipt", kind: "handoff", observed: T }],
    }))
    expect(observed).toMatchObject({
      coverage: "current", action: "msg_action",
      deliveries: [{ id: "msg_receipt", state: "observed", action: "msg_action" }],
    })

    const ambiguous = await observe(grant(a, session, "fixture-a", {
      receipts: [{ id: "msg_receipt", kind: "handoff", observed: T + 1 }],
    }))
    expect(ambiguous).toMatchObject({ coverage: "current", action: "msg_action", deliveries: [] })
  })

  test("fails closed on 503 jobs and reports 403 active as unknown execution", async () => {
    const source = "ses_fixture_error"
    const { a, input } = await single("fixture-a", 58001, source, {
      messages: [userMessage("msg_user", "fixture", T - 10)],
    })

    a.failures.set("/api/experimental/job", 503)
    await expect(observe(input)).rejects.toThrow()
    a.failures.clear()

    a.failures.set("/api/session/active", 403)
    expect(await observe(input)).toMatchObject({
      coverage: "current", execution: "unknown", active_children: -1, total_children: -1,
    })
    a.failures.clear()

    a.offline = true
    await expect(observe(input)).rejects.toThrow()
  })
})
