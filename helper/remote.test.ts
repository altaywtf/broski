import { describe, expect, setSystemTime, test } from "bun:test"
import {
  createReadOnlyClient, observeRemote, RemoteReconciler, remoteSignal, subscribeRemoteEvents,
  type RemoteBinding, type RemoteGrant, type RemoteTransport,
} from "./remote"

const T = 1_900_000_000_000
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const model = { id: "fixture-model", providerID: "fixture-provider" }

type Message = Record<string, unknown>
type ServiceState = {
  info: { version: string; pid: number; hostname: string; urls: string[]; paths: { tmp: string } }
  sessions: Map<string, Record<string, unknown>>
  active: Set<string>
  inbox: Map<string, Message[]>
  messages: Map<string, Message[]>
  jobs: Map<string, Message[]>
  failures: Map<string, number>
  requests: string[]
  auth?: string
  streams: Set<ReadableStreamDefaultController<Uint8Array>>
  emit: (event: Record<string, unknown>) => void
}

const sessionInfo = (id: string, projectID: string, directory: string, created = T): Record<string, unknown> => ({
  id, projectID, agent: "build", model, cost: 0, tokens,
  time: { created, updated: created }, location: { directory },
})

const userMessage = (id: string, text: string, created: number): Message => ({
  id, type: "user", text, time: { created },
})

const assistantAction = (id: string, created: number): Message => ({
  id, type: "assistant", agent: "build", model, time: { created },
  content: [{
    id: `${id}_tool`, type: "tool", name: "fixture_tool",
    state: { status: "completed", input: {}, content: [{ type: "text", text: "fixture" }] },
    time: { created },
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

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json" },
})

function makeService(input: { hostname: string; pid: number; auth: string }) {
  const state: ServiceState = {
    info: {
      version: "2.7.0", pid: input.pid, hostname: input.hostname,
      urls: ["http://127.0.0.1"], paths: { tmp: "/tmp" },
    },
    sessions: new Map(), active: new Set(), inbox: new Map(), messages: new Map(), jobs: new Map(),
    failures: new Map(), requests: [], auth: input.auth, streams: new Set(),
    emit(event) {
      const frame = new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)
      for (const stream of state.streams) {
        try { stream.enqueue(frame) } catch { state.streams.delete(stream) }
      }
    },
  }
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const url = new URL(req.url)
      state.requests.push(`${req.method} ${url.pathname}${url.search}`)
      if (state.auth && req.headers.get("authorization") !== state.auth) {
        return json({ _tag: "UnauthorizedError", message: "Authentication required" }, 401)
      }
      if (req.method !== "GET") return json({ _tag: "MethodNotAllowed" }, 405)
      const failure = state.failures.get(url.pathname)
      if (failure) return json({ _tag: "FixtureError", message: "fixture failure" }, failure)
      if (url.pathname === "/api/info") return json(state.info)
      if (url.pathname === "/api/session/active") {
        return json({ data: Object.fromEntries(Array.from(state.active, id => [id, { type: "running" }])) })
      }
      if (url.pathname === "/api/experimental/job") {
        const sessionID = url.searchParams.get("sessionID") ?? ""
        return json({ data: state.jobs.get(sessionID) ?? [] })
      }
      if (url.pathname === "/api/event") {
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const stream = new ReadableStream<Uint8Array>({
          start(value) { controller = value; state.streams.add(value) },
          cancel() { state.streams.delete(controller) },
        })
        req.signal.addEventListener("abort", () => state.streams.delete(controller), { once: true })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      const inbox = /^\/api\/session\/([^/]+)\/inbox$/.exec(url.pathname)
      if (inbox) return json({ data: state.inbox.get(inbox[1]!) ?? [] })
      const message = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname)
      if (message) {
        const all = [...(state.messages.get(message[1]!) ?? [])]
        const type = url.searchParams.get("type")
        const filtered = type ? all.filter(item => item.type === type) : all
        if (url.searchParams.get("order") === "desc") filtered.reverse()
        return json({ data: filtered, cursor: {} })
      }
      const session = /^\/api\/session\/([^/]+)$/.exec(url.pathname)
      if (session) {
        const data = state.sessions.get(session[1]!)
        return data ? json({ data }) : json({ _tag: "SessionNotFoundError" }, 404)
      }
      return json({ _tag: "NotFound" }, 404)
    },
  })
  return Object.assign(state, { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) })
}

const auth = (value: string): RemoteTransport => async (input, init) => {
  const headers = new Headers(init?.headers)
  headers.set("authorization", value)
  return fetch(input, { ...init, headers })
}

// The HTTP server may cache Date across a second boundary. Control both
// clocks so the only skew is the one the scenario asks for.
const clock = (remoteNow: number): RemoteTransport => async (input, init) => {
  const response = await auth("Basic fixture-a")(input, init)
  const headers = new Headers(response.headers)
  headers.set("date", new Date(remoteNow).toUTCString())
  return new Response(await response.arrayBuffer(), { status: response.status, headers })
}

const binding = (url: string, hostname: string, pid: number, source: string, created = T,
  projectID = "prj_fixture", directory = "/synthetic/a"): RemoteBinding => ({
  service: { origin: url, hostname, pid, version: "2.7.0" },
  session: { source, created, projectID, directory },
})

const grant = (source: string, revision = 1, since = T - 100): RemoteGrant => ({
  source, revision, generation: 0, since,
})

const waitFor = async (condition: () => boolean, label: string) => {
  for (let i = 0; i < 100; i++) {
    if (condition()) return
    await Bun.sleep(10)
  }
  throw Error(`Timed out waiting for ${label}`)
}

describe("remote native observation", () => {
  test("keeps two services and sessions separate; idle with pending work or an active shell is not complete", async () => {
    const sourceA = "ses_fixture_a"
    const sourceB = "ses_fixture_b"
    const a = makeService({ hostname: "fixture-a", pid: 51001, auth: "Basic fixture-a" })
    const b = makeService({ hostname: "fixture-b", pid: 52002, auth: "Basic fixture-b" })
    try {
      a.sessions.set(sourceA, sessionInfo(sourceA, "prj_fixture_a", "/synthetic/a"))
      a.messages.set(sourceA, [
        assistantAction("msg_action_a", T + 10),
        userMessage("msg_user_a", "fixture turn", T - 200),
      ])
      a.inbox.set(sourceA, [pendingInbox("msg_pending_a", sourceA)])

      b.sessions.set(sourceB, sessionInfo(sourceB, "prj_fixture_b", "/synthetic/b"))
      b.messages.set(sourceB, [
        assistantAction("msg_action_b", T + 10),
        userMessage("msg_user_b", "fixture turn", T - 200),
      ])
      b.jobs.set(sourceB, [runningJob("job_fixture_b", sourceB)])

      const clientA = createReadOnlyClient({ origin: a.url, sessions: [sourceA], transport: auth("Basic fixture-a") })
      const clientB = createReadOnlyClient({ origin: b.url, sessions: [sourceB], transport: auth("Basic fixture-b") })
      const grantA = grant(sourceA)
      const grantB = grant(sourceB)
      const firstA = await observeRemote({ binding: binding(a.url, "fixture-a", 51001, sourceA, T, "prj_fixture_a", "/synthetic/a"), grant: grantA, client: clientA })
      const firstB = await observeRemote({ binding: binding(b.url, "fixture-b", 52002, sourceB, T, "prj_fixture_b", "/synthetic/b"), grant: grantB, client: clientB })

      expect(firstA).toMatchObject({
        source: sourceA, revision: 1, generation: 0, coverage: "pending", execution: "idle",
        action: "msg_action_a", latest: "", cancel: "",
      })
      expect(firstB).toMatchObject({
        source: sourceB, revision: 1, generation: 0, coverage: "pending", execution: "idle",
        action: "msg_action_b", latest: "", cancel: "",
      })
      expect(firstA.identity).not.toBe(firstB.identity)
      expect(Object.keys(firstA).sort()).toEqual([
        "action", "cancel", "coverage", "deliveries", "execution", "generation", "identity", "latest", "revision", "source",
      ])
      expect(JSON.stringify(firstA)).not.toContain("complete")
      expect(a.requests.every(line => line.startsWith("GET /api/") && !line.includes(sourceB))).toBe(true)
      expect(b.requests.every(line => line.startsWith("GET /api/") && !line.includes(sourceA))).toBe(true)
      expect(a.requests.some(line => line.includes("/api/experimental/job?sessionID=" + sourceA))).toBe(true)
      expect(b.requests.some(line => line.includes("/api/experimental/job?sessionID=" + sourceB))).toBe(true)
    } finally {
      a.stop(); b.stop()
    }
  })

  test("fails closed on remapped or wrong-service same-ID copies", async () => {
    const source = "ses_fixture_copy"
    const a = makeService({ hostname: "fixture-a", pid: 53001, auth: "Basic fixture-a" })
    const b = makeService({ hostname: "fixture-b", pid: 54002, auth: "Basic fixture-b" })
    try {
      a.sessions.set(source, sessionInfo(source, "prj_fixture_a", "/synthetic/a"))
      a.messages.set(source, [userMessage("msg_user_a", "fixture", T - 10)])
      a.inbox.set(source, [])
      a.jobs.set(source, [])
      // Same session ID and root fields on a different service.
      b.sessions.set(source, sessionInfo(source, "prj_fixture_a", "/synthetic/a"))
      b.messages.set(source, [userMessage("msg_user_b", "fixture copy", T - 10)])
      b.inbox.set(source, [pendingInbox("msg_pending_b", source)])

      const clientA = createReadOnlyClient({ origin: a.url, sessions: [source], transport: auth("Basic fixture-a") })
      const clientB = createReadOnlyClient({ origin: b.url, sessions: [source], transport: auth("Basic fixture-b") })
      const bindingA = binding(a.url, "fixture-a", 53001, source, T, "prj_fixture_a", "/synthetic/a")
      const bindingB = binding(b.url, "fixture-b", 54002, source, T, "prj_fixture_a", "/synthetic/a")
      const first = await observeRemote({ binding: bindingA, grant: grant(source), client: clientA })
      expect(first.coverage).toBe("current")
      expect(first.identity).toContain("fixture-a")
      await Bun.sleep(1)

      // A remapped endpoint answers with another service's identity.
      const remapped = await observeRemote({
        binding: { service: { ...bindingB.service, pid: bindingA.service.pid }, session: bindingB.session },
        grant: grant(source), client: clientB,
      })
      expect(remapped).toMatchObject({ coverage: "unavailable", execution: "unknown", identity: "" })
      expect(b.requests.some(line => line.includes("/api/session/"))).toBe(false)

      // Same server as the copy, but a different service identity than the bound grant.
      const beforeB = b.requests.length
      const copied = await observeRemote({
        binding: bindingB,
        grant: { ...grant(source), identity: first.identity },
        client: clientB,
      })
      expect(copied).toMatchObject({ coverage: "unavailable", execution: "unknown", identity: "" })
      expect(b.requests.slice(beforeB).every(line => line.startsWith("GET /api/info") || line.startsWith("GET /api/session/"))).toBe(true)
      expect(b.requests.slice(beforeB).some(line => line.includes("/inbox") || line.includes("/message") || line.includes("/job"))).toBe(false)

      // The real service changes identity in place/remap; the previous pin is rejected.
      a.info.pid = 53002
      const stale = await observeRemote({ binding: bindingA, grant: { ...grant(source), identity: first.identity }, client: clientA })
      expect(stale).toMatchObject({ coverage: "unavailable", execution: "unknown", identity: "" })
    } finally {
      a.stop(); b.stop()
    }
  })

  test("denied, error and unavailable transports return unknown/unavailable, never idle", async () => {
    const source = "ses_fixture_error"
    const a = makeService({ hostname: "fixture-a", pid: 55001, auth: "Basic fixture-a" })
    try {
      a.sessions.set(source, sessionInfo(source, "prj_fixture", "/synthetic/a"))
      a.messages.set(source, [userMessage("msg_user", "fixture", T - 10)])
      a.inbox.set(source, [])
      a.jobs.set(source, [])
      const bind = binding(a.url, "fixture-a", 55001, source)
      const ok = createReadOnlyClient({ origin: a.url, sessions: [source], transport: auth("Basic fixture-a") })
      expect((await observeRemote({ binding: bind, grant: grant(source), client: ok })).coverage).toBe("current")

      const denied = createReadOnlyClient({ origin: a.url, sessions: [source], transport: fetch })
      expect(await observeRemote({ binding: bind, grant: grant(source), client: denied })).toMatchObject({
        coverage: "unavailable", execution: "unknown", latest: "", cancel: "", action: "", deliveries: [],
      })

      a.failures.set("/api/experimental/job", 503)
      expect(await observeRemote({ binding: bind, grant: grant(source), client: ok })).toMatchObject({
        coverage: "unavailable", execution: "unknown",
      })
      a.failures.clear()
      a.failures.set("/api/session/active", 403)
      expect(await observeRemote({ binding: bind, grant: grant(source), client: ok })).toMatchObject({
        coverage: "unavailable", execution: "unknown",
      })
      a.failures.clear()

      const unavailable = createReadOnlyClient({
        origin: a.url, sessions: [source],
        transport: async () => { throw Error("fixture transport unavailable") },
      })
      expect(await observeRemote({ binding: bind, grant: grant(source), client: unavailable })).toMatchObject({
        coverage: "unavailable", execution: "unknown",
      })
    } finally {
      a.stop()
    }
  })

  test("volatile events are hints only; duplicates coalesce and reconnect reconciles a gap", async () => {
    const source = "ses_fixture_event"
    const a = makeService({ hostname: "fixture-a", pid: 56001, auth: "Basic fixture-a" })
    const abort = new AbortController()
    try {
      a.sessions.set(source, sessionInfo(source, "prj_fixture", "/synthetic/a"))
      a.messages.set(source, [userMessage("msg_user", "fixture", T - 10)])
      a.inbox.set(source, [])
      a.jobs.set(source, [])
      const bind = binding(a.url, "fixture-a", 56001, source)
      const client = createReadOnlyClient({ origin: a.url, sessions: [source], transport: auth("Basic fixture-a") })
      const g = grant(source)
      const initial = await observeRemote({ binding: bind, grant: g, client })
      expect(initial.coverage).toBe("current")

      const iterator = subscribeRemoteEvents(client, abort.signal)[Symbol.asyncIterator]()
      const event = {
        id: "evt_fixture_1", created: T, type: "session.status",
        data: { sessionID: source, status: { type: "idle" } },
      }
      const nextPromise = iterator.next()
      await waitFor(() => a.streams.size > 0, "event stream")
      a.emit(event)
      const next = await Promise.race([
        nextPromise,
        Bun.sleep(1000).then(() => { throw Error("event stream did not yield") }),
      ])
      expect(next.done).toBe(false)
      expect(Object.keys(next.value).sort()).toEqual(["id", "sessionID", "type"])
      expect(next.value).toEqual({ id: "evt_fixture_1", type: "session.status", sessionID: source })
      expect(a.requests.some(line => line.startsWith("GET /api/event"))).toBe(true)
      abort.abort()
      await iterator.return?.()

      // Duplicate event ids collapse while one reconciliation is running.
      const gates: Array<() => void> = []
      let calls = 0
      const reconciler = new RemoteReconciler(() => {
        calls++
        return new Promise<void>(resolve => gates.push(resolve))
      }, [source])
      const first = reconciler.signal({ id: "evt_same", type: "session.status", sessionID: source })
      await waitFor(() => gates.length === 1, "first reconciliation")
      await reconciler.signal({ id: "evt_same", type: "session.status", sessionID: source })
      const duplicate = reconciler.signal({ id: "evt_other", type: "session.status", sessionID: source })
      const third = reconciler.signal({ id: "evt_third", type: "session.status", sessionID: source })
      await reconciler.signal({ id: "evt_foreign", type: "session.status", sessionID: "ses_fixture_other" })
      expect(calls).toBe(1)
      gates.shift()!()
      await waitFor(() => gates.length === 1, "coalesced reconciliation")
      gates.shift()!()
      await Promise.all([first, duplicate, third])
      expect(calls).toBe(2)

      // Disconnect/gap: a pending item appears without any delivered event.
      const gap = new RemoteReconciler(async () => {
        const current = await observeRemote({ binding: bind, grant: g, client })
        expect(current.coverage).toBe("pending")
        expect(current.execution).toBe("idle")
        expect(Object.keys(current)).not.toContain("verified")
      }, [source])
      expect((await observeRemote({ binding: bind, grant: g, client })).coverage).toBe("current")
      a.inbox.set(source, [pendingInbox("msg_pending_gap", source)])
      await gap.reconnect()
      await expect(gap.signal(remoteSignal({ id: "evt_x", type: "session.status", data: { sessionID: "ses_fixture_other" } })!)).resolves.toBeUndefined()
    } finally {
      abort.abort()
      a.stop()
    }
  })

  test("pending work stays pending when a recent prompt exists", async () => {
    const source = "ses_fixture_pending_prompt"
    const a = makeService({ hostname: "fixture-a", pid: 57001, auth: "Basic fixture-a" })
    try {
      a.sessions.set(source, sessionInfo(source, "prj_fixture", "/synthetic/a"))
      a.messages.set(source, [userMessage("msg_recent_prompt", "new prompt", T + 50)])
      a.inbox.set(source, [pendingInbox("msg_pending_prompt", source)])
      a.jobs.set(source, [])
      const client = createReadOnlyClient({ origin: a.url, sessions: [source], transport: auth("Basic fixture-a") })
      const observed = await observeRemote({
        binding: binding(a.url, "fixture-a", 57001, source), grant: grant(source), client,
      })
      expect(observed).toMatchObject({ coverage: "pending", execution: "idle", latest: "", cancel: "" })
    } finally {
      a.stop()
    }
  })

  test("ignores a prompt just before the grant within HTTP Date resolution", async () => {
    const source = "ses_fixture_before_grant"
    const a = makeService({ hostname: "fixture-a", pid: 58501, auth: "Basic fixture-a" })
    try {
      const now = T + 500
      setSystemTime(now)
      a.sessions.set(source, sessionInfo(source, "prj_fixture", "/synthetic/a", now - 10_000))
      a.messages.set(source, [userMessage("msg_old_prompt", "old prompt", now - 50)])
      a.inbox.set(source, [])
      a.jobs.set(source, [])
      const client = createReadOnlyClient({ origin: a.url, sessions: [source], transport: clock(now) })
      const observed = await observeRemote({
        binding: binding(a.url, "fixture-a", 58501, source, now - 10_000),
        grant: grant(source, 1, now), client,
      })
      expect(observed).toMatchObject({ coverage: "current", latest: "", cancel: "" })
    } finally {
      setSystemTime()
      a.stop()
    }
  })

  test("uses the service Date header to find a cancellation across clock skew", async () => {
    const source = "ses_fixture_clock"
    const a = makeService({ hostname: "fixture-a", pid: 58001, auth: "Basic fixture-a" })
    try {
      const localNow = T + 500
      setSystemTime(localNow)
      const remoteNow = localNow - 5000
      a.sessions.set(source, sessionInfo(source, "prj_fixture", "/synthetic/a", localNow - 10_000))
      a.messages.set(source, [userMessage("msg_skew_cancel", "Broski: cancel", localNow - 4000)])
      a.inbox.set(source, [])
      a.jobs.set(source, [])
      const client = createReadOnlyClient({ origin: a.url, sessions: [source], transport: clock(remoteNow) })
      const observed = await observeRemote({
        binding: binding(a.url, "fixture-a", 58001, source, localNow - 10_000),
        grant: grant(source, 1, localNow), client,
      })
      expect(observed).toMatchObject({ coverage: "current", latest: "msg_skew_cancel", cancel: "msg_skew_cancel" })
    } finally {
      setSystemTime()
      a.stop()
    }
  })

  test("a hint arriving as the loop exits still starts a reconciliation", async () => {
    const source = "ses_fixture_late_hint"
    let calls = 0
    const gate = Promise.withResolvers<void>()
    const reconciler = new RemoteReconciler(() => {
      calls++
      return calls === 1 ? gate.promise : Promise.resolve()
    }, [source])
    const first = reconciler.signal({ id: "evt_late_first", type: "session.status", sessionID: source })
    await waitFor(() => calls === 1, "first reconciliation")
    const late = gate.promise.then(() => {
      void reconciler.signal({ id: "evt_late_second", type: "session.status", sessionID: source })
    })
    gate.resolve()
    await late
    await waitFor(() => calls === 2, "late hint reconciliation")
    await first
  })
})
