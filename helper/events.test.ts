import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { subscribe } from "./projects"

const T = 1_900_000_000_000
const HOME = "ses_fixture_home"
const SOURCE = "ses_fixture_remote"
const LOCAL_PASSWORD = "fixture-local-secret"
const REMOTE_PASSWORD = "fixture-remote-secret"
const LOCAL_AUTH = `Basic ${Buffer.from(`opencode:${LOCAL_PASSWORD}`).toString("base64")}`
const REMOTE_AUTH = `Basic ${Buffer.from(`opencode:${REMOTE_PASSWORD}`).toString("base64")}`

type Json = Record<string, unknown>

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}
const deferred = <T = void>(): Deferred<T> => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const within = <T>(promise: Promise<T>, label: string, ms = 4000) =>
  Promise.race([
    promise,
    Bun.sleep(ms).then(() => { throw Error(`Timed out waiting for ${label}`) }),
  ])

const waitFor = async (condition: () => boolean, label: string, timeout = 5000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (condition()) return
    await Bun.sleep(10)
  }
  throw Error(`Timed out waiting for ${label}`)
}

const settle = async (snapshot: () => unknown, label: string, quietMs = 200, timeout = 5000) => {
  const deadline = Date.now() + timeout
  let last = JSON.stringify(snapshot())
  let since = Date.now()
  while (Date.now() < deadline) {
    await Bun.sleep(10)
    const next = JSON.stringify(snapshot())
    if (next !== last) {
      last = next
      since = Date.now()
    } else if (Date.now() - since >= quietMs) {
      return
    }
  }
  throw Error(`Timed out settling ${label}`)
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json" },
})

type SyncEntry = { op: string, id: string, input: Json[], at: number }
type ActiveGate = { started: Deferred<void>, release: Deferred<void> }

async function harness() {
  const root = mkdtempSync(join(tmpdir(), "broski-events-"))
  const home = join(root, "home")
  const xdgData = join(root, "data")
  const xdgState = join(root, "state")
  const xdgConfig = join(root, "config")
  const ownerDir = join(root, "owner")
  for (const dir of [home, join(xdgData, "broski"), join(xdgState, "opencode"), xdgConfig, ownerDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  const previous = {
    HOME: process.env.HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  }
  process.env.HOME = home
  process.env.XDG_DATA_HOME = xdgData
  process.env.XDG_STATE_HOME = xdgState
  process.env.XDG_CONFIG_HOME = xdgConfig

  const state: {
    active: Record<string, { type: "running" }>
    evidence: Json[]
    inbox: Json[]
    jobs: Json[]
    userMessages: Json[]
    requests: string[]
    streams: Set<ReadableStreamDefaultController<Uint8Array>>
    activeGate?: ActiveGate
  } = {
    active: {}, evidence: [], inbox: [], jobs: [], userMessages: [], requests: [],
    streams: new Set(),
  }
  const encoder = new TextEncoder()
  const remotePid = process.pid + 1000

  let localPort = 0
  const localServer = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req): Response | Promise<Response> {
      const url = new URL(req.url)
      if (req.headers.get("authorization") !== LOCAL_AUTH) return json({ _tag: "Unauthorized" }, 401)
      if (url.pathname === "/api/info") return json({
        version: "2.7.0", pid: process.pid, hostname: "fixture-local",
        urls: [`http://127.0.0.1:${localPort}`], paths: { tmp: "/tmp" },
      })
      if (url.pathname === `/api/session/${HOME}`) return json({
        data: {
          id: HOME, projectID: "prj_fixture_home", location: { directory: "/synthetic/home" },
          time: { created: T },
        },
      })
      return json({ _tag: "NotFound" }, 404)
    },
  })
  let remotePort = 0
  const remoteServer = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url)
      state.requests.push(`${req.method} ${url.pathname}${url.search}`)
      if (req.headers.get("authorization") !== REMOTE_AUTH) return json({ _tag: "Unauthorized" }, 401)
      if (req.method !== "GET") return json({ _tag: "MethodNotAllowed" }, 405)
      if (url.pathname === "/api/info") return json({
        version: "2.7.0", pid: remotePid, hostname: "fixture-owner",
        urls: [`http://127.0.0.1:${remotePort}`], paths: { tmp: "/tmp" },
      })
      if (url.pathname === "/api/event") {
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const stream = new ReadableStream<Uint8Array>({
          start(value) {
            controller = value
            state.streams.add(value)
            value.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`))
          },
          cancel() { state.streams.delete(controller) },
        })
        req.signal.addEventListener("abort", () => state.streams.delete(controller), { once: true })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (url.pathname === "/api/session/active") {
        const snapshot = { ...state.active }
        const gate = state.activeGate
        if (gate) {
          state.activeGate = undefined
          gate.started.resolve()
          await gate.release.promise
        }
        return json({ data: snapshot })
      }
      if (url.pathname === "/api/session") return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${SOURCE}`) return json({
        data: {
          id: SOURCE, projectID: "prj_fixture_remote", location: { directory: "/synthetic/project" },
          time: { created: T },
        },
      })
      if (url.pathname === `/api/session/${SOURCE}/inbox`) return json({ data: state.inbox })
      if (url.pathname === `/api/session/${SOURCE}/message`) {
        if (url.searchParams.get("type") === "user") return json({ data: state.userMessages, cursor: {} })
        return json({ data: state.evidence, cursor: {} })
      }
      if (url.pathname === "/api/experimental/job") return json({ data: state.jobs })
      return json({ _tag: "NotFound" }, 404)
    },
  })
  localPort = localServer.port!
  remotePort = remoteServer.port!
  const localUrl = `http://127.0.0.1:${localPort}`
  const remoteUrl = `http://127.0.0.1:${remotePort}`
  const ownerFile = join(ownerDir, "service.json")
  writeFileSync(join(xdgState, "opencode", "service.json"), JSON.stringify({
    id: "fixture-local", pid: process.pid, url: localUrl, version: "2.7.0", password: LOCAL_PASSWORD,
  }), { mode: 0o600 })
  writeFileSync(ownerFile, JSON.stringify({
    id: "fixture-owner", pid: remotePid, url: remoteUrl, version: "2.7.0", password: REMOTE_PASSWORD,
  }), { mode: 0o600 })
  chmodSync(ownerDir, 0o700)
  chmodSync(ownerFile, 0o600)

  const coordinatorFile = join(root, "coordinator.json")
  const sourcesFile = join(root, "sources.json")
  const syncLog = join(root, "sync.log")
  writeFileSync(coordinatorFile, JSON.stringify({
    id: HOME, memory: "fixture memory", worker: null, coordinator: null, projects: [],
  }))
  const owner = JSON.stringify({
    file: ownerFile, host: "fixture-owner", created: String(T),
    directory: "/synthetic/project", label: "owner",
  })
  writeFileSync(sourcesFile, JSON.stringify([{
    source: SOURCE, revision: 1, since: T - 1000, generation: 0,
    identity: "", owner, pending: 0, follow: 0,
  }]))
  const exe = join(root, "broski-fixture")
  writeFileSync(exe, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs"
const [op, id] = process.argv.slice(2)
if (op === "--coordinator") process.stdout.write(readFileSync(${JSON.stringify(coordinatorFile)}, "utf8"))
else if (op === "--sources") process.stdout.write(readFileSync(${JSON.stringify(sourcesFile)}, "utf8"))
else if (op === "--sync" || op === "--refresh") {
  const input = await Bun.stdin.text()
  appendFileSync(${JSON.stringify(syncLog)}, JSON.stringify({ op, id, input: JSON.parse(input), at: Date.now() }) + "\\n")
  process.stdout.write("{}")
} else process.stdout.write("")
`, { mode: 0o755 })
  chmodSync(exe, 0o755)

  const syncs = (): SyncEntry[] => existsSync(syncLog)
    ? readFileSync(syncLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as SyncEntry)
    : []
  const emit = (event: Json) => {
    const frame = encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
    for (const stream of state.streams) {
      try { stream.enqueue(frame) } catch { state.streams.delete(stream) }
    }
  }
  const emitHint = (id: string) => emit({
    id, type: "session.inbox.enqueued", data: { sessionID: SOURCE },
  })
  const stop = subscribe(exe)
  const ready = async () => {
    await waitFor(() => syncs().some(entry =>
      entry.input.some(update => update.source === SOURCE && update.coverage === "current" && update.execution === "idle")),
    "initial current remote snapshot")
    await settle(() => syncs().length, "initial monitor")
  }
  const close = () => {
    stop()
    localServer.stop(true)
    remoteServer.stop(true)
    for (const key of ["HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME"] as const) {
      const value = previous[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
  return { root, state, syncs, emitHint, ready, close }
}

describe("production monitor event hints", () => {
  test("duplicate hints while a refresh is busy coalesce into one follow-up refresh", async () => {
    const h = await harness()
    try {
      await h.ready()
      const before = h.syncs().length
      const started = deferred()
      const release = deferred()
      h.state.activeGate = { started, release }
      h.emitHint("evt_busy_start")
      await within(started.promise, "busy refresh to reach active read")
      for (let index = 0; index < 5; index++) h.emitHint(`evt_busy_${index}`)
      // Let the stream deliver the hints while the refresh is still held.
      await Bun.sleep(150)
      release.resolve()
      await waitFor(() => h.syncs().length >= before + 1, "coalesced follow-up refresh")
      await settle(() => h.syncs().length, "coalesced follow-up refresh")
      expect(h.syncs().length).toBe(before + 1)
    } finally {
      h.close()
    }
  }, 15000)

  test("a hint during refresh prevents the stale observation from committing", async () => {
    const h = await harness()
    try {
      await h.ready()
      const before = h.syncs().length
      h.state.active = { [SOURCE]: { type: "running" } }
      const started = deferred()
      const release = deferred()
      h.state.activeGate = { started, release }
      h.emitHint("evt_stale_start")
      await within(started.promise, "stale refresh to capture active state")
      h.emitHint("evt_stale_invalidate")
      await Bun.sleep(150)
      h.state.active = {}
      release.resolve()
      await waitFor(() => h.syncs().length >= before + 1, "fresh refresh after stale hint")
      await settle(() => h.syncs().length, "fresh refresh after stale hint")
      const commits = h.syncs().slice(before)
      expect(commits).toHaveLength(1)
      expect(commits[0]!.input).toMatchObject([{ source: SOURCE, coverage: "current", execution: "idle" }])
      expect(JSON.stringify(commits)).not.toContain('"execution":"running"')
    } finally {
      h.close()
    }
  }, 15000)

  test("a hint after drain exit and a late microtask hint each start the next refresh", async () => {
    const h = await harness()
    try {
      await h.ready()
      const first = h.syncs().length
      h.emitHint("evt_after_exit")
      await waitFor(() => h.syncs().length >= first + 1, "refresh after drain exit")
      await settle(() => h.syncs().length, "refresh after drain exit")
      expect(h.syncs().length).toBe(first + 1)

      const second = h.syncs().length
      await new Promise<void>(resolve => queueMicrotask(() => {
        h.emitHint("evt_late_microtask")
        resolve()
      }))
      await waitFor(() => h.syncs().length >= second + 1, "refresh from late microtask")
      await settle(() => h.syncs().length, "refresh from late microtask")
      expect(h.syncs().length).toBe(second + 1)
    } finally {
      h.close()
    }
  }, 15000)
})
