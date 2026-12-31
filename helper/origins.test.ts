import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { Effect } from "effect"
import { inspect } from "./projects"
import { reconcileServices } from "./service"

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
    const headers = new Headers(init?.headers)
    if (headers.get("authorization") !== service.auth) {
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
    const inbox = /^\/api\/session\/([^/]+)\/inbox$/.exec(url.pathname)
    if (inbox) return json({ data: service.inbox.get(inbox[1]!) ?? [] })
    const message = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname)
    if (message) {
      const all = [...(service.messages.get(message[1]!) ?? [])]
      const type = url.searchParams.get("type")
      const filtered = type ? all.filter(item => item.type === type) : all
      if (url.searchParams.get("order") === "desc") filtered.reverse()
      return json({ data: filtered, cursor: {} })
    }
    const session = /^\/api\/session\/([^/]+)$/.exec(url.pathname)
    if (session) {
      const data = service.sessions.get(session[1]!)
      return data ? json({ data }) : json({ _tag: "SessionNotFoundError" }, 404)
    }
    return json({ _tag: "NotFound" }, 404)
  }) as typeof fetch
}

const connect = async (...targets: Array<{ service: Fixture; profile: string; roots: string[] }>) => {
  const changed = new Map<string, number>()
  reconcileServices(new Map(targets.map(({ service, profile, roots }) => [service.origin, {
    profile,
    roots: new Set(roots),
    endpoint: { url: service.origin, auth: { type: "basic", username: "opencode", password: service.password } },
  }])), origin => changed.set(origin, (changed.get(origin) ?? 0) + 1))
  for (let i = 0; i < 400; i++) {
    if (targets.every(({ service }) => (changed.get(service.origin) ?? 0) >= 2)) return
    await Bun.sleep(5)
  }
  throw Error("Timed out connecting fixture services")
}

const owner = (service: Fixture, session: Message, profile: string) => JSON.stringify({
  endpoint: service.origin, profile, host: service.hostname,
  created: String((session.time as { created: number }).created),
  directory: (session.location as { directory: string }).directory,
})

const identity = (service: Fixture, session: Message) => JSON.stringify([
  service.origin, service.hostname,
  (session.time as { created: number }).created,
  session.projectID,
  (session.location as { directory: string }).directory,
])

const grant = (service: Fixture, session: Message, profile: string, extra: Partial<Grant> = {}): Grant => ({
  source: session.id as string, revision: 1, generation: 0, since: T,
  identity: identity(service, session), owner: owner(service, session, profile), ...extra,
})

const observe = (input: Grant) => Effect.runPromise(inspect(LOCAL, HOME, input))

afterEach(() => {
  setSystemTime()
  reconcileServices(new Map(), () => {})
  globalThis.fetch = originalFetch
})

describe("production inspect over HTTPS origins", () => {
  test("untrusted or absent time cannot establish cancellation or action", async () => {
    const a = fixture("fixture-a", 50001, "fixture")
    const source = "ses_unordered"
    const session = sessionInfo(source, "prj_fixture", "/synthetic/a", T - 20000)
    a.sessions.set(source, session)
    a.messages.set(source, [userMessage("msg_stop", "Broski: cancel", T + 1000), assistantAction("msg_action", T + 2000)])
    install(a)
    await connect({ service: a, profile: "fixture-a", roots: [source] })
    for (const offset of [null, -60000, 60000]) {
      a.offset = offset
      const observed = await observe(grant(a, session, "fixture-a"))
      expect(observed.coverage).toBe("unavailable")
      expect("action" in observed && observed.action).toBeFalsy()
      expect("cancel" in observed && observed.cancel).toBeFalsy()
    }
  })

  for (const offset of [-5000, 0, 5000]) {
    test(`orders inputs against the grant with ${offset}ms skew`, async () => {
      const a = fixture("fixture-a", 50001, "fixture")
      const source = "ses_clock"
      const session = sessionInfo(source, "prj_fixture", "/synthetic/a", T - 20000)
      a.sessions.set(source, session)
      a.offset = offset
      install(a)
      await connect({ service: a, profile: "fixture-a", roots: [source] })
      const input = grant(a, session, "fixture-a")
      const at = (delta: number) => {
        a.messages.set(source, [userMessage("msg_stop", "Broski: cancel", T + offset + delta)])
        return observe(input)
      }
      expect(await at(-50)).toMatchObject({ coverage: "current", latest: "", cancel: "" })
      expect(await at(50)).toMatchObject({ coverage: "unavailable" })
      expect(await at(1000)).toMatchObject({ coverage: "current", cancel: "msg_stop" })
    })
  }
  test("inspects two origins with separate clients and no cross-session reads", async () => {
    const a = fixture("fixture-a", 51001, "secret-a")
    const b = fixture("fixture-b", 52002, "secret-b")
    const sourceA = "ses_fixture_a"
    const sourceB = "ses_fixture_b"
    const sessionA = sessionInfo(sourceA, "prj_fixture_a", "/synthetic/a")
    const sessionB = sessionInfo(sourceB, "prj_fixture_b", "/synthetic/b")
    a.sessions.set(sourceA, sessionA)
    a.messages.set(sourceA, [assistantAction("msg_action_a", T + 1000), userMessage("msg_user_a", "old prompt", T - 200)])
    a.inbox.set(sourceA, [])
    b.sessions.set(sourceB, sessionB)
    b.messages.set(sourceB, [assistantAction("msg_action_b", T + 1000), userMessage("msg_user_b", "old prompt", T - 200)])
    b.inbox.set(sourceB, [])
    b.active.add(sourceB)
    install(a, b)
    await connect({ service: a, profile: "fixture-a", roots: [sourceA] }, { service: b, profile: "fixture-b", roots: [sourceB] })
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

  test("rejects a wrong pin for the same session ID before any evidence reads", async () => {
    const a = fixture("fixture-a", 53001, "secret-a")
    const b = fixture("fixture-b", 54002, "secret-b")
    const source = "ses_fixture_copy"
    const sessionA = sessionInfo(source, "prj_fixture_a", "/synthetic/a")
    const sessionB = sessionInfo(source, "prj_fixture_a", "/synthetic/a")
    a.sessions.set(source, sessionA)
    a.messages.set(source, [userMessage("msg_user_a", "fixture", T - 10)])
    a.inbox.set(source, [])
    b.sessions.set(source, sessionB)
    b.messages.set(source, [userMessage("msg_user_b", "fixture copy", T - 10)])
    b.inbox.set(source, [pendingInbox("msg_pending_b", source)])
    b.active.add(source)
    b.jobs.set(source, [runningJob("job_copy", source)])
    install(a, b)
    await connect({ service: a, profile: "fixture-a", roots: [source] }, { service: b, profile: "fixture-b", roots: [source] })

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

  test("keeps pending inbox pending when recent steering exists", async () => {
    const a = fixture("fixture-a", 57001, "secret-a")
    const source = "ses_fixture_pending_prompt"
    const session = sessionInfo(source, "prj_fixture", "/synthetic/a")
    a.sessions.set(source, session)
    a.messages.set(source, [userMessage("msg_recent_prompt", "new prompt", T + 1000)])
    a.inbox.set(source, [pendingInbox("msg_pending_prompt", source)])
    install(a)
    await connect({ service: a, profile: "fixture-a", roots: [source] })
    a.requests.length = 0

    const observed = await observe(grant(a, session, "fixture-a"))

    expect(observed).toMatchObject({ source, revision: 1, generation: 0, coverage: "pending", background: false })
    expect("latest" in observed).toBe(false)
    expect("cancel" in observed).toBe(false)
    expect(a.requests.some(line => line.includes(`/api/session/${source}/message?`) && line.includes("type=user"))).toBe(true)
  })

  test("filters background shell jobs by session and ignores wrong-session jobs", async () => {
    const a = fixture("fixture-a", 57501, "secret-a")
    const source = "ses_fixture_job"
    const session = sessionInfo(source, "prj_fixture", "/synthetic/a")
    a.sessions.set(source, session)
    a.messages.set(source, [])
    a.inbox.set(source, [])
    a.jobs.set(source, [runningJob("job_wrong", "ses_fixture_other")])
    install(a)
    await connect({ service: a, profile: "fixture-a", roots: [source] })
    a.requests.length = 0

    const ignored = await observe(grant(a, session, "fixture-a"))
    expect(ignored).toMatchObject({ coverage: "current", latest: "", cancel: "" })
    expect(a.requests.some(line => line.includes(`/api/experimental/job?sessionID=${source}`))).toBe(true)

    a.jobs.set(source, [runningJob("job_wrong", "ses_fixture_other"), runningJob("job_source", source)])
    const background = await observe(grant(a, session, "fixture-a"))
    expect(background).toMatchObject({ coverage: "pending", background: true })
    expect("latest" in background).toBe(false)
    expect("cancel" in background).toBe(false)
  })

  test("fails closed on 503 jobs and reports 403 active as unknown execution", async () => {
    const a = fixture("fixture-a", 58001, "secret-a")
    const source = "ses_fixture_error"
    const session = sessionInfo(source, "prj_fixture", "/synthetic/a")
    a.sessions.set(source, session)
    a.messages.set(source, [userMessage("msg_user", "fixture", T - 10)])
    a.inbox.set(source, [])
    install(a)
    await connect({ service: a, profile: "fixture-a", roots: [source] })
    const input = grant(a, session, "fixture-a")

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
