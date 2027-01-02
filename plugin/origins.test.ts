import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { Effect } from "effect"
import { deviceOptions } from "./monitor"
import { currentBrief } from "./handoff"
import { inspect } from "./refresh"
import { grantLink, parseIdentity } from "./links"
import { resolveOwnerState } from "./tracked"
import { clientFor, reconcileServices } from "./service"

const T = 1_900_000_000_000
const NOW = T + 10_000
const HOME = "ses_home"
const LOCAL = { url: "http://127.0.0.1:4096" }
const originalFetch = globalThis.fetch
const encoder = new TextEncoder()

type Message = Record<string, unknown>
type Session = ReturnType<typeof sessionInfo>
type Fixture = {
  origin: string
  readonly profile: string
  hostname: string
  pid: number
  password: string
  auth: string
  offline: boolean
  session: Session
  active: boolean
  inbox: Message[]
  messages: Message[]
  jobs: Message[]
  failures: Map<string, number>
  requests: string[]
  worktree?: { root: string; directory: string }
  offset: number | null
}
type Grant = Parameters<typeof inspect>[2]

const fixture = (name: string, pid: number, session: Session): Fixture => {
  const password = `secret-${name}`
  return {
    origin: `https://${name}.example`, profile: name, hostname: name, pid, password,
    auth: "Basic " + Buffer.from(`opencode:${password}`).toString("base64"),
    offline: false, session, active: false, inbox: [], messages: [], jobs: [],
    failures: new Map(), requests: [], offset: 0,
  }
}
const sessionInfo = (id: string, projectID: string, directory: string, created: number, title?: string) => ({
  id, projectID, agent: "build", cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  ...(title === undefined ? {} : { title }),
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
const pendingInbox = (id: string, sessionID: string): Message => ({
  id, sessionID, type: "synthetic", delivery: "queue",
  payload: { text: "fixture pending" }, time: { created: T },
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
    const method = init?.method ?? "GET"
    const json = (body: unknown, status = 200) => Response.json(body, {
      status, headers: service.offset === null ? {} : { date: new Date(NOW + service.offset).toUTCString() },
    })
    service.requests.push(`${method} ${url.pathname}${url.search}`)
    if (service.offline) throw new TypeError("fixture transport unavailable")
    if (new Headers(init?.headers).get("authorization") !== service.auth) {
      return json({ _tag: "UnauthorizedError", message: "Authentication required" }, 401)
    }
    if (method !== "GET") return json({ _tag: "MethodNotAllowed" }, 405)
    const failure = service.failures.get(url.pathname)
    if (failure) return json({ _tag: "FixtureError", message: "fixture failure" }, failure)
    if (url.pathname === "/api/info") {
      return json({ version: "1.2.3", pid: service.pid, hostname: service.hostname, urls: [service.origin], paths: { tmp: "/tmp" } })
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
    if (service.worktree && url.pathname === "/api/location") {
      const directory = url.searchParams.get("location[directory]")
      return json({ directory, project: {
        id: service.session.projectID, directory, canonical: service.worktree.root,
      } })
    }
    if (service.worktree && url.pathname === "/api/worktree") {
      return json([{ directory: service.worktree.directory, strategy: "git" }])
    }
    if (url.pathname === "/api/session/active") {
      return json({ data: service.active ? { [service.session.id]: { type: "running" } } : {} })
    }
    if (url.pathname === "/api/session") return json({ data: [], cursor: {} })
    if (url.pathname === "/api/experimental/job") {
      const matching = url.searchParams.get("sessionID") === service.session.id
      return json({ data: matching ? service.jobs : [] })
    }
    const sessionRoute = /^\/api\/session\/([^/]+)(?:\/(inbox|message))?$/.exec(url.pathname)
    if (sessionRoute) {
      const [, id, operation] = sessionRoute
      const matching = id === service.session.id
      if (operation === "inbox") return json({ data: matching ? service.inbox : [] })
      if (operation === "message") {
        const all = matching ? service.messages : []
        const type = url.searchParams.get("type")
        const filtered = type ? all.filter(item => item.type === type) : [...all]
        if (url.searchParams.get("order") === "desc") filtered.reverse()
        return json({ data: filtered, cursor: {} })
      }
      return matching ? json({ data: service.session }) : json({ _tag: "SessionNotFoundError" }, 404)
    }
    return json({ _tag: "NotFound" }, 404)
  }) as typeof fetch
}

const connect = async (...services: Fixture[]) => {
  install(...services)
  const ready = Promise.withResolvers<void>()
  reconcileServices(new Map(services.map(service => [service.origin, {
    profile: service.profile,
    roots: new Set([service.session.id]),
    endpoint: { url: service.origin, auth: { type: "basic", username: "opencode", password: service.password } },
  }])), () => {
    try {
      for (const service of services) clientFor({ origin: service.origin, profile: service.profile })
      ready.resolve()
    } catch { /* waiting for server.connected */ }
  })
  const timeout = setTimeout(() => ready.reject(Error("Timed out connecting fixture services")), 2000)
  try { await ready.promise } finally { clearTimeout(timeout) }
}

const owner = (service: Fixture) => JSON.stringify({
  endpoint: service.origin, profile: service.profile, host: service.hostname,
  created: String(service.session.time.created), directory: service.session.location.directory,
})
const identity = (service: Fixture) => JSON.stringify([
  service.origin, service.hostname, service.session.time.created,
  service.session.projectID, service.session.location.directory,
])
const grant = (service: Fixture, extra: Partial<Grant> = {}): Grant => ({
  source: service.session.id, revision: 1, generation: 0, since: T,
  identity: identity(service), owner: owner(service), ...extra,
})
const observe = (input: Grant) => Effect.runPromise(inspect(LOCAL, HOME, input))
const hasReason = (observed: object) =>
  "reason" in observed && typeof observed.reason === "string" && observed.reason.length > 0

type Seed = Partial<Pick<Fixture, "messages" | "inbox" | "jobs" | "offset">> & { created?: number }
const single = async (pid: number, source: string, { created = T, ...seed }: Seed = {}) => {
  const service = fixture("fixture-a", pid, sessionInfo(source, "prj_fixture", "/synthetic/a", created))
  Object.assign(service, seed)
  await connect(service)
  return { a: service, input: grant(service) }
}
const pair = async (sourceA: string, sourceB: string) => {
  const sessionA = sessionInfo(sourceA, "prj_fixture_a", "/synthetic/a", T - 20000)
  const sessionB = sourceA === sourceB ? sessionA : sessionInfo(sourceB, "prj_fixture_b", "/synthetic/b", T - 20000)
  const a = fixture("fixture-a", 51001, sessionA)
  const b = fixture("fixture-b", 52002, sessionB)
  await connect(a, b)
  return { a, b }
}

afterEach(() => {
  setSystemTime()
  reconcileServices(new Map(), () => {})
  globalThis.fetch = originalFetch
})

for (const directory of ["C:\\My Repo\\src", "d:/My Repo/src"]) {
  test(`HTTPS refresh and links keep the exact pin across verified moves: ${directory}`, async () => {
    const a = fixture("windows", 51001, sessionInfo("ses_windows", "prj_fixture", directory, T))
    await connect(a)
    const pinned = grant(a)
    const current = { coverage: "current", identity: pinned.identity }
    expect(await observe(grant(a, { identity: "" }))).toMatchObject(current)
    expect(await observe(pinned)).toMatchObject(current)
    expect(grantLink(pinned)).toStartWith("broski://conversation/ses_windows?")
    for (const service of ["local", "1:2", "http://127.0.0.1:1234"]) {
      expect(parseIdentity(pinned.identity.replace(a.origin, service))).toBeUndefined()
    }
    a.session.location.directory = directory.toLowerCase()
    expect(await observe(pinned)).toMatchObject({ coverage: "unavailable" })
    a.worktree = { root: directory, directory: `${directory}-branch` }
    a.session.location.directory = a.worktree.directory
    expect(await observe(pinned)).toMatchObject(current)
    for (const path of ["/api/location", "/api/worktree"]) {
      a.failures.set(path, 503)
      expect(await observe(pinned)).toMatchObject({ coverage: "unavailable", reason: "OpenCode service unavailable or timed out." })
      a.failures.delete(path)
    }
    a.worktree.directory += "-other"
    expect(await observe(pinned)).toMatchObject({ coverage: "unavailable", reason: expect.stringContaining("moved") })
  })
}

test("HTTPS refuses relative paths, UNC and device names in registrations, sessions and links", async () => {
  const { a, input } = await single(51001, "ses_windows")
  for (const path of ["C:", "C:repo", "1:/repo", "repo", "\\repo", "\\\\host\\share", "//host/share",
    "/\\host\\share", "\\/host/share", "\\\\?\\C:\\repo", "/\\.\\C:\\repo"]) {
    const badOwner = JSON.stringify({ ...JSON.parse(input.owner!), directory: path })
    const invalid = { ...input, identity: "", owner: badOwner }
    expect(await Effect.runPromise(resolveOwnerState(LOCAL, invalid))).toMatchObject({ refusal: "remote-registration" })
    a.session.location.directory = path
    expect(grantLink(grant(a))).toBeUndefined()
    expect(await Effect.runPromise(resolveOwnerState(LOCAL, input))).toMatchObject({ refusal: "changed" })
    a.session.location.directory = "/synthetic/a"
  }
})

test("an archive needs two matching reads of the pinned service and root, without reading history", async () => {
  const { a, input } = await single(51001, "ses_archive")
  const archived = { ...a.session.time, archived: T + 1 }
  a.session.time = archived
  a.requests.length = 0
  expect(await observe(input)).toEqual({
    source: input.source, revision: 1, generation: 0, coverage: "archived", identity: input.identity,
  })
  expect(a.requests).toEqual(["GET /api/info", "GET /api/session/ses_archive", "GET /api/info", "GET /api/session/ses_archive"])
  for (const identity of ["", "invalid", input.identity.replace(a.origin, "https://other.example")]) {
    expect(await observe({ ...input, identity })).toMatchObject({ coverage: "unavailable" })
  }
  for (const time of [{ ...archived, created: T - 1 }, { ...archived, archived: 0 }, { ...archived, archived: T - 1 }]) {
    a.session.time = time
    expect(await observe(input)).toMatchObject({ coverage: "unavailable" })
  }
  a.session.time = archived
  a.session.projectID = "prj_other"
  a.session.location.directory = "/other/repo"
  expect(await observe(input)).toMatchObject({ coverage: "unavailable", reason: expect.stringContaining("moved") })
})

test("an archive withdrawn during confirmation cannot retire a project", async () => {
  const { a, input } = await single(51001, "ses_restored")
  const active = a.session
  const archived = { ...active.time, archived: T + 1 }
  a.session = { ...active, time: archived }
  const transport = globalThis.fetch
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    const response = await transport(...args)
    if (a.requests.at(-1) === "GET /api/session/ses_restored") a.session = active
    return response
  }) as typeof fetch
  expect(await observe(input)).toMatchObject({ coverage: "unavailable" })
  expect(await observe(input)).toMatchObject({ coverage: "current" })
})

test("a long handoff turn follows the history cursor and stops at the newest input", async () => {
  const first = Array.from({ length: 50 }, (_, i) => ({ id: `msg_${i}`, type: "assistant", time: { created: NOW - i } }))
  const user = userMessage("msg_request", "send the task", T)
  const older: Message[] = [user]
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input))
    expect(url.pathname).toBe(`/api/session/${HOME}/message`)
    if (url.searchParams.get("order") === "desc") return Response.json({ data: first, cursor: { next: "older+page" } })
    expect(url.searchParams.get("cursor")).toBe("older+page")
    return Response.json({ data: older, cursor: {} })
  }) as typeof fetch
  const allowed = () => Effect.runPromise(currentBrief(LOCAL, HOME, "msg_0"))
  expect(await allowed()).toBe(true)
  older.unshift({ ...user, type: "synthetic", id: "msg_note", metadata: { broski: { note: true } } })
  expect(await allowed()).toBe(true)
  older.pop()
  expect(await allowed()).toBe(false)
  older.push(user)
  older.unshift({ ...user, type: "synthetic", id: "msg_unrelated" })
  expect(await allowed()).toBe(false)
})

describe("native child callbacks", () => {
  const childID = "ses_child"
  const child = { ...sessionInfo(childID, "prj_fixture", "/synthetic/a", T + 5), parentID: HOME }
  const user = userMessage("msg_request", "delegate the task", T)
  const current = { id: "msg_current", type: "assistant", time: { created: T + 100 } }
  const callback = (at: number) => ({
    id: `msg_callback_${at}`, type: "synthetic", time: { created: T + at },
    metadata: { source: "subagent", childID, state: "completed" },
    text: `<background-result kind="subagent" sessionID="${childID}" state="completed">\ndone\n</background-result>`,
  })
  const result = (created: number, completed: number) => ({
    id: "msg_result", type: "assistant", time: { created: T + created, completed: T + completed },
    content: [{ type: "text", text: "done" }],
  })
  const delegate = (ran: number, completed: number) => ({
    id: `msg_delegate_${ran}`, type: "assistant", time: { created: T + ran - 3 },
    content: [{
      id: `call_${ran}`, type: "tool", name: "subagent",
      time: { created: T + ran - 2, ran: T + ran, completed: T + completed },
      state: {
        status: "completed", metadata: { sessionID: childID }, input: ran === 5 ? {} : { sessionID: childID },
        content: [{ type: "text", text: "started" }],
      },
    }],
  })
  const first = delegate(5, 15)
  const followUp = delegate(50, 55)
  const allowed = (history: Message[], reply: Message, session = child) => {
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(String(input))
      if (url.pathname === `/api/session/${HOME}/message`) {
        const start = url.searchParams.get("cursor") === "older+page" ? 50 : 0
        const data = [current, ...history, user]
        return Response.json({
          data: data.slice(start, start + 50), cursor: data.length > start + 50 ? { next: "older+page" } : {},
        })
      }
      if (url.pathname === `/api/session/${childID}`) return Response.json({ data: session })
      if (url.pathname === `/api/session/${childID}/message` &&
          url.searchParams.get("type") === "assistant" && url.searchParams.get("order") === "desc" &&
          url.searchParams.get("limit") === "1") return Response.json({ data: [reply], cursor: {} })
      throw Error("unexpected callback evidence request")
    }) as typeof fetch
    return Effect.runPromise(currentBrief(LOCAL, HOME, current.id))
  }

  test("accepts a fast native reply and rejects a copied callback without a new delegation", async () => {
    const reply = result(6, 10)
    expect(await allowed([callback(10), first], reply)).toBe(true)
    expect(await allowed([callback(80), callback(10), first], reply)).toBe(false)
    expect(await allowed([callback(10), first], reply, { ...child, parentID: "ses_other" })).toBe(false)
    expect(await allowed([callback(10), first], { ...reply, content: [{ type: "text", text: "other" }] })).toBe(false)
  })

  test("running and failed siblings do not invalidate a completed child", async () => {
    const [call] = first.content
    for (const status of ["running", "error"]) {
      const sibling = { ...call, id: "call_sibling", state: { status, input: {}, metadata: { sessionID: "ses_other" } } }
      for (const content of [[call, sibling], [sibling, call]]) {
        expect(await allowed([callback(30), { ...first, content }], result(6, 10))).toBe(true)
      }
      const pending = (input: object) => ({ ...sibling, state: { status, input } })
      expect(await allowed([callback(30), { ...first, content: [pending({}), call] }], result(6, 10))).toBe(true)
      expect(await allowed([callback(30), { ...first, content: [pending({ sessionID: childID }), call] }], result(6, 10))).toBe(false)
    }
  })

  test("a reused child must produce a fresh reply for the newest delegation", async () => {
    const history = [callback(80), followUp, callback(30), first]
    expect(await allowed(history, result(51, 70))).toBe(true)
    expect(await allowed(history, result(10, 20))).toBe(false)
    expect(await allowed([callback(80), followUp, first], result(49, 60))).toBe(false)
  })

  test("rejects ambiguous or inconsistent timing without falling back to an older call", async () => {
    const history = [callback(80), followUp, first]
    for (const reply of [
      result(50, 60), result(60, 59), result(60, 81),
      { ...result(60, 70), time: { completed: T + 70 } },
      { ...result(60, 70), time: { created: T + 60 } },
    ]) {
      expect(await allowed(history, reply)).toBe(false)
    }
    expect(await allowed([callback(101), followUp], result(60, 70))).toBe(false)
    const [call] = followUp.content
    for (const time of [undefined, { created: T + 48, completed: T + 55 }, { ...call.time, completed: T + 49 }]) {
      const ambiguous = { ...followUp, content: [{ ...call, time }] }
      expect(await allowed([callback(80), ambiguous, first], result(60, 70))).toBe(false)
    }
    const duplicate = { ...followUp, content: [call, { ...call, id: "call_duplicate" }] }
    expect(await allowed([callback(80), duplicate, first], result(60, 70))).toBe(false)
  })

  test("keeps the newest delegation across a history page boundary", async () => {
    const steps = Array.from({ length: 47 }, (_, i) => assistantAction(`msg_step_${i}`, T + 79))
    const history = [callback(80), ...steps, followUp, callback(30), first]
    expect(await allowed(history, result(60, 70))).toBe(true)
    expect(await allowed(history, result(10, 20))).toBe(false)
  })
})

describe("production inspect over HTTPS origins", () => {
  test("untrusted, missing or invalid time cannot establish current evidence", async () => {
    const source = "ses_unordered"
    const { a, input } = await single(50001, source, { created: T - 20000 })
    for (const messages of [
      [userMessage("msg_stop", "Broski: cancel", T + 2000), assistantAction("msg_action", T + 3000)],
      [],
    ]) {
      a.messages = messages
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
      const { a, input } = await single(50001, source, { offset, created: T - 20000 })
      const at = (delta: number) => {
        a.messages = [userMessage("msg_stop", "Broski: cancel", T + offset + delta)]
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
    const { a, b } = await pair(sourceA, sourceB)
    a.messages = [assistantAction("msg_action_a", T + 2000), userMessage("msg_user_a", "old prompt", T - 200)]
    a.inbox = []
    b.messages = [assistantAction("msg_action_b", T + 2000), userMessage("msg_user_b", "old prompt", T - 200)]
    b.inbox = []
    b.active = true
    a.requests.length = 0
    b.requests.length = 0

    const first = await observe(grant(a))
    const second = await observe(grant(b))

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
    const { a, b } = await pair(sourceA, sourceB)
    a.offset = 5000
    b.offset = -5000
    a.messages = [userMessage("msg_cancel_a", "Broski: cancel", T + 5000 + 2000), assistantAction("msg_action_a", T + 5000 + 2000)]
    a.inbox = []
    b.messages = [userMessage("msg_cancel_b", "Broski: cancel", T - 5000 + 2000), assistantAction("msg_action_b", T - 5000 + 2000)]
    b.inbox = []

    const [first, second] = await Promise.all([
      observe(grant(a)),
      observe(grant(b)),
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
    const { a, b } = await pair(source, source)
    a.messages = [userMessage("msg_user_a", "fixture", T - 10)]
    a.inbox = []
    b.messages = [userMessage("msg_user_b", "fixture copy", T - 10)]
    b.inbox = [pendingInbox("msg_pending_b", source)]
    b.active = true
    b.jobs = [runningJob("job_copy", source)]

    const first = await observe(grant(a))
    expect(first).toMatchObject({ coverage: "current" })
    const pinned = "identity" in first ? first.identity : ""
    expect(pinned).toContain("fixture-a")
    b.requests.length = 0

    const copied = await observe(grant(b, { identity: pinned }))

    expect(copied).toMatchObject({ source, revision: 1, generation: 0, coverage: "unavailable", reason: "" })
    expect(b.requests.length).toBe(2)
    expect(b.requests.every(line => line.startsWith("GET /api/info") || line === `GET /api/session/${source}`)).toBe(true)
    expect(b.requests.some(line => /\/inbox|\/message|experimental\/job|session\/active|session\?parentID/.test(line))).toBe(false)
  })

  test("rejects a wrong hostname before reading the session", async () => {
    const source = "ses_fixture_hostname"
    const { a, input } = await single(55001, source)
    a.requests.length = 0
    a.hostname = "fixture-other"

    const observed = await observe(input)

    expect(observed).toMatchObject({ source, revision: 1, generation: 0, coverage: "unavailable" })
    expect(a.requests).toEqual(["GET /api/info"])
  })

  test("captures the session title from the existing identity read and follows renames", async () => {
    const source = "ses_fixture_title"
    const { a } = await single(56001, source, { created: T - 20000 })
    a.session = { ...a.session, title: "Nightly build" }
    a.requests.length = 0

    const first = await observe(grant(a))
    expect(first).toMatchObject({ coverage: "current", title: "Nightly build" })
    expect(a.requests.some(line => /[?&]title=/.test(line))).toBe(false)
    expect(a.requests.filter(line => line === `GET /api/session/${source}`)).toHaveLength(2)

    a.session.title = "Renamed nightly build"
    const renamed = await observe(grant(a))
    expect(renamed).toMatchObject({ coverage: "current", title: "Renamed nightly build" })

    a.session.title = "A".repeat(250)
    const capped = await observe(grant(a))
    expect("title" in capped && capped.title).toBe("A".repeat(200))

    a.session.title = ""
    const cleared = await observe(grant(a))
    expect("title" in cleared && cleared.title).toBe("")
    delete a.session.title
    const missing = await observe(grant(a))
    expect("title" in missing && missing.title).toBe("")
  })

  test("rejects direct 401 authentication failure before reading the session", async () => {
    const source = "ses_fixture_unauthorized"
    const { a, input } = await single(55501, source)
    a.requests.length = 0
    a.auth = "Basic invalid"

    await expect(observe(input)).rejects.toThrow()
    expect(a.requests).toEqual(["GET /api/info"])
  })

  test("keeps pending inbox pending when recent steering exists", async () => {
    const source = "ses_fixture_pending_prompt"
    const { a, input } = await single(57001, source, {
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
    const { a, input } = await single(57501, source, {
      jobs: [runningJob("job_wrong", "ses_fixture_other")],
    })
    a.requests.length = 0

    const ignored = await observe(input)
    expect(ignored).toMatchObject({ coverage: "current", latest: "", cancel: "" })
    expect(a.requests.some(line => line.includes(`/api/experimental/job?sessionID=${source}`))).toBe(true)

    a.jobs = [runningJob("job_wrong", "ses_fixture_other"), runningJob("job_source", source)]
    const background = await observe(input)
    expect(background).toMatchObject({ coverage: "pending", background: true, inbox: false })
    expect("latest" in background).toBe(false)
    expect("cancel" in background).toBe(false)
    a.inbox = [pendingInbox("msg_queued", source)]
    expect(await observe(input)).toMatchObject({ coverage: "pending", background: true, inbox: true })
  })

  test("orders an observed receipt beyond the window only when the action is after it", async () => {
    const source = "ses_fixture_receipt"
    const { a } = await single(57801, source, {
      messages: [assistantAction("msg_action", T + 2000)],
    })

    const observed = await observe(grant(a, {
      receipts: [{ id: "msg_receipt", kind: "handoff", observed: T }],
    }))
    expect(observed).toMatchObject({
      coverage: "current", action: "msg_action",
      deliveries: [{ id: "msg_receipt", state: "observed", action: "msg_action" }],
    })

    const ambiguous = await observe(grant(a, {
      receipts: [{ id: "msg_receipt", kind: "handoff", observed: T + 1 }],
    }))
    expect(ambiguous).toMatchObject({ coverage: "current", action: "msg_action", deliveries: [] })
  })

  test("fails closed on 503 jobs and reports 403 active as unknown execution", async () => {
    const source = "ses_fixture_error"
    const { a, input } = await single(58001, source, {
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

test("devices in the plugin options need an HTTPS origin and a profile", () => {
  expect(deviceOptions({})).toEqual([])
  expect(deviceOptions({ devices: { "https://my_box.example:8443": "box", "https://other.example:443": "other" } })).toEqual([
    { origin: "https://my_box.example:8443", profile: "box" }, { origin: "https://other.example", profile: "other" },
  ])
  for (const devices of [{ "http://box.example": "box" }, { "https://box.example:abc": "box" }, { "https://box.example/path": "box" },
    { "https://me@box.example": "box" }, { "https://box.example": ".box" }, { "https://box.example": 1 }, "https://box.example"])
    expect(() => deviceOptions({ devices })).toThrow()
})
