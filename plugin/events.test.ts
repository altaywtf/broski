import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { subscribe } from "./projects"
const T = 1_900_000_000_000
const HOME = "ses_fixture_home"
const SOURCE = "ses_fixture_remote"
const OTHER = "ses_fixture_other"
const LOCAL_AUTH = `Basic ${Buffer.from("opencode:fixture-local-secret").toString("base64")}`
const REMOTE_AUTH = `Basic ${Buffer.from("opencode:fixture-remote-secret").toString("base64")}`
const ENV = ["HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME"] as const
type Json = Record<string, unknown>
type SyncEntry = { op: string, id: string, input: Json[], at: number }
const gate = () => ({ started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() })
type Gate = ReturnType<typeof gate>
const waitForRead = async (gate: Gate, label: string) => {
  const timer = setTimeout(() => gate.started.reject(Error(`Timed out waiting for ${label} active read`)), 4000)
  try { await gate.started.promise } finally { clearTimeout(timer) }
}
const waitFor = async (condition: () => boolean, label: string, timeout = 5000) => {
  const deadline = Date.now() + timeout
  while (!condition()) {
    if (Date.now() >= deadline) throw Error(`Timed out waiting for ${label}`)
    await Bun.sleep(5)
  }
}
const json = (data: unknown, status = 200) => Response.json(data, { status })
const session = (id: string, projectID: string, directory: string) => ({
  data: { id, projectID, location: { directory }, time: { created: T } },
})
// Bun can time out a test without unwinding its pending async function.
let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.(); cleanup = undefined })
function harness(starting = false) {
  const root = mkdtempSync(join(tmpdir(), "broski-events-"))
  const previous = Object.fromEntries(ENV.map(key => [key, process.env[key]])) as Record<typeof ENV[number], string | undefined>
  const originalFetch = globalThis.fetch
  let localServer: ReturnType<typeof Bun.serve> | undefined
  let remoteServer: ReturnType<typeof Bun.serve> | undefined
  let stop: (() => void) | undefined
  const close = () => {
    stop?.()
    localServer?.stop(true)
    remoteServer?.stop(true)
    globalThis.fetch = originalFetch
    for (const key of ENV) { const value = previous[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value }
    rmSync(root, { recursive: true, force: true })
  }
  try {
    const home = join(root, "home"), data = join(root, "data"), stateDir = join(root, "state")
    const config = join(root, "config"), owner = join(root, "owner")
    for (const dir of [home, join(data, "broski"), join(stateDir, "opencode"), config, owner]) mkdirSync(dir, { recursive: true, mode: 0o700 })
    Object.assign(process.env, { HOME: home, XDG_DATA_HOME: data, XDG_STATE_HOME: stateDir, XDG_CONFIG_HOME: config })
    const encoder = new TextEncoder()
    const delivery = { sent: 0, processed: 0 }
    const frame = (event: Json) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
    const state = {
      active: {} as Record<string, { type: "running" }>, streams: new Set<ReadableStreamDefaultController<Uint8Array>>(),
      activeGate: undefined as Gate | undefined, activeReads: 0, starting, startingReads: 0,
    }
    // Acknowledge an SSE chunk after a turn that lets queued production handlers run.
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const response = await originalFetch(input, init)
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.pathname !== "/api/event" || !response.body) return response
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        async transform(chunk, controller) {
          controller.enqueue(chunk)
          await new Promise(resolve => setTimeout(resolve, 0))
          delivery.processed += chunk.byteLength
        },
      }))
      return new Response(body, response)
    }) as typeof fetch
    const remotePid = process.pid + 1000
    let localPort = 0, remotePort = 0
    const handler = (local: boolean) => async (req: Request) => {
      const url = new URL(req.url)
      if (req.headers.get("authorization") !== (local ? LOCAL_AUTH : REMOTE_AUTH)) return json({ _tag: "Unauthorized" }, 401)
      const starting = !local && state.starting
      if (starting) state.startingReads++
      if (starting && url.pathname !== "/api/info") return json({ _tag: "ServiceUnavailable" }, 503)
      if (url.pathname === "/api/info") return json({
        version: "2.7.0", pid: local ? process.pid : remotePid, hostname: local ? "fixture-local" : "fixture-owner",
        urls: [`http://127.0.0.1:${local ? localPort : remotePort}`], paths: { tmp: "/tmp" },
      }, starting ? 503 : 200)
      if (local) return url.pathname === `/api/session/${HOME}`
        ? json(session(HOME, "prj_fixture_home", "/synthetic/home")) : json({ _tag: "NotFound" }, 404)
      if (req.method !== "GET") return json({ _tag: "MethodNotAllowed" }, 405)
      if (url.pathname === "/api/event") {
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const stream = new ReadableStream<Uint8Array>({
          start(value) {
            controller = value; state.streams.add(value)
            const hello = frame({ type: "server.connected", data: {} })
            delivery.sent += hello.byteLength; value.enqueue(hello)
          },
          cancel() { state.streams.delete(controller) },
        })
        req.signal.addEventListener("abort", () => state.streams.delete(controller), { once: true })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (url.pathname === "/api/session/active") {
        state.activeReads++
        const snapshot = { ...state.active }, active = state.activeGate
        if (active) {
          state.activeGate = undefined
          req.signal.addEventListener("abort", () => active.release.resolve(), { once: true })
          active.started.resolve()
          await active.release.promise
        }
        return json({ data: snapshot })
      }
      if (url.pathname === `/api/session/${SOURCE}`) return json(session(SOURCE, "prj_fixture_remote", "/synthetic/project"))
      if (url.pathname === "/api/session" || url.pathname.endsWith("/message")) return json({ data: [], cursor: {} })
      if (url.pathname.startsWith(`/api/session/${SOURCE}/`) || url.pathname === "/api/experimental/job") return json({ data: [] })
      return json({ _tag: "NotFound" }, 404)
    }
    localServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler(true) })
    remoteServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler(false) })
    localPort = localServer.port!
    remotePort = remoteServer.port!
    const ownerFile = join(owner, "service.json")
    const serviceFile = (id: string, pid: number, port: number, password: string) =>
      JSON.stringify({ id, pid, url: `http://127.0.0.1:${port}`, version: "2.7.0", password })
    writeFileSync(join(stateDir, "opencode", "service.json"), serviceFile("fixture-local", process.pid, localPort, "fixture-local-secret"), { mode: 0o600 })
    writeFileSync(ownerFile, serviceFile("fixture-owner", remotePid, remotePort, "fixture-remote-secret"), { mode: 0o600 })
    const syncLog = join(root, "sync.log")
    const coordinator = JSON.stringify({ id: HOME, memory: "fixture memory", worker: null, coordinator: null, projects: [] })
    const sources = JSON.stringify([{
      source: SOURCE, revision: 1, since: T - 1000, generation: 0, identity: "", pending: 0, follow: 0,
      owner: JSON.stringify({ file: ownerFile, host: "fixture-owner", created: String(T), directory: "/synthetic/project", label: "owner" }),
    }])
    const exe = join(root, "broski-fixture")
    writeFileSync(exe, `#!${process.execPath}
import { appendFileSync } from "node:fs"
const [op, id] = process.argv.slice(2)
const reply = op === "--coordinator" ? ${JSON.stringify(coordinator)} : op === "--sources" ? ${JSON.stringify(sources)} : ""
if (reply) process.stdout.write(reply)
else if (op === "--sync" || op === "--refresh") { const input = await Bun.stdin.text(); appendFileSync(${JSON.stringify(syncLog)}, JSON.stringify({ op, id, input: JSON.parse(input), at: Date.now() }) + "\\n"); process.stdout.write("{}") }
`, { mode: 0o755 })
    const syncs = (): SyncEntry[] => existsSync(syncLog) ? readFileSync(syncLog, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as SyncEntry) : []
    const emit = (...events: Json[]) => {
      const bytes = encoder.encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""))
      delivery.sent += bytes.byteLength
      for (const stream of state.streams) try { stream.enqueue(bytes) } catch { state.streams.delete(stream) }
    }
    const emitHint = (id: string, sessionID = SOURCE) => emit({ id, type: "session.inbox.enqueued", data: { sessionID } })
    const delivered = () => waitFor(() => delivery.processed >= delivery.sent, "SSE events to be processed")
    const initial = gate()
    state.activeGate = initial
    stop = subscribe(exe)
    const ready = async () => {
      await waitForRead(initial, "initial monitor")
      await delivered()
      initial.release.resolve()
      await waitFor(() => syncs().some(entry => entry.input.some(update =>
        update.source === SOURCE && update.coverage === "current" && update.execution === "idle")), "initial current remote snapshot")
    }
    cleanup = close
    return { state, syncs, emit, emitHint, delivered, ready }
  } catch (error) {
    close()
    throw error
  }
}
type Harness = ReturnType<typeof harness>
const monitorTest = (name: string, run: (h: Harness) => Promise<void>) =>
  test(name, async () => {
    const h = harness()
    await h.ready()
    await run(h)
  }, 15000)
const waitSync = async (h: Harness, count: number, label: string) => {
  await waitFor(() => h.syncs().length >= count, label)
  expect(h.syncs().length).toBe(count)
}
const holdRefresh = async (h: Harness, id: string) => {
  const busy = gate()
  h.state.activeGate = busy
  h.emitHint(id)
  await waitForRead(busy, id)
  return busy
}
describe("production monitor event hints", () => {
  test("a service that registers before it is ready is connected once it is", async () => {
    const h = harness(true)
    await waitFor(() => h.state.startingReads > 0, "a check of the starting service")
    await Bun.sleep(200)
    expect(h.state.streams.size).toBe(0)
    h.state.starting = false
    await h.ready()
    expect(h.state.streams.size).toBe(1)
    const reads = h.state.activeReads
    await Bun.sleep(1500)
    expect(h.state.activeReads).toBe(reads)
  }, 15000)
  monitorTest("hints while a refresh is busy coalesce into one follow-up refresh", async h => {
    const before = h.syncs().length
    const busy = await holdRefresh(h, "evt_busy_start")
    for (let index = 0; index < 5; index++) h.emitHint(`evt_busy_${index}`)
    await h.delivered()
    // Keep the active read blocked past the debounce. The running drain
    // must handle the pending hint even if the timer already fired.
    await Bun.sleep(100)
    busy.release.resolve()
    await waitSync(h, before + 1, "coalesced follow-up refresh")
  })
  monitorTest("a hint during refresh prevents the stale observation from committing", async h => {
    const before = h.syncs().length
    h.state.active = { [SOURCE]: { type: "running" } }
    const stale = await holdRefresh(h, "evt_stale_start")
    h.emitHint("evt_stale_invalidate")
    await h.delivered()
    h.state.active = {}
    stale.release.resolve()
    await waitFor(() => h.syncs().length >= before + 1, "fresh refresh after stale hint")
    const commits = h.syncs().slice(before)
    expect(commits).toHaveLength(1)
    expect(commits[0]!.input).toMatchObject([{ source: SOURCE, coverage: "current", execution: "idle" }])
    expect(JSON.stringify(commits)).not.toContain('"execution":"running"')
  })
  monitorTest("hints after a quiet interval and from a queued microtask each start a refresh", async h => {
    const first = h.syncs().length
    // The CLI logs before its process exits. An immediate hint can still
    // be handled by the previous drain and mask a stuck busy flag.
    await Bun.sleep(150)
    expect(h.syncs()).toHaveLength(first)
    h.emitHint("evt_after_exit")
    await h.delivered()
    await waitSync(h, first + 1, "refresh after completed refresh")
    const second = h.syncs().length
    await Bun.sleep(150)
    await new Promise<void>(resolve => queueMicrotask(() => { h.emitHint("evt_queued_microtask"); resolve() }))
    await h.delivered()
    await waitSync(h, second + 1, "refresh from queued microtask hint")
  })
  monitorTest("unrelated session events and exact duplicate-ID bursts cause no extra refreshes", async h => {
    const before = h.syncs().length
    const reads = h.state.activeReads
    const busy = await holdRefresh(h, "evt_tracked_start")
    h.emitHint("evt_unrelated", OTHER)
    await h.delivered()
    busy.release.resolve()
    await waitSync(h, before + 1, "refresh after unrelated event")
    expect(h.state.activeReads).toBe(reads + 1)
    const second = h.syncs().length
    const duplicate = { id: "evt_duplicate", type: "session.inbox.enqueued", data: { sessionID: SOURCE } }
    h.emit(...Array.from({ length: 6 }, () => duplicate))
    await h.delivered()
    await waitSync(h, second + 1, "refresh from duplicate-ID burst")
    expect(h.state.activeReads).toBe(reads + 2)
    const barrier = gate()
    h.state.activeGate = barrier
    h.emitHint("evt_sentinel")
    await h.delivered()
    await waitForRead(barrier, "sentinel")
    const commits = h.syncs().length
    barrier.release.resolve()
    await waitFor(() => h.syncs().length > commits, "sentinel refresh commit")
    expect(h.syncs().length).toBe(second + 2)
    expect(h.state.activeReads).toBe(reads + 3)
  })
})
