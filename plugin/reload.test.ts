import { afterEach, describe, expect, test } from "bun:test"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const OLD_BUILDS = ["5a7dd2e", "2bb028a", "779a3ad"] as const
const T = 1_900_000_000_000
const HOME = "ses_fixture_home"
const SOURCE = "ses_fixture_remote"
const LOCAL_AUTH = `Basic ${Buffer.from("opencode:fixture-local-secret").toString("base64")}`
const REMOTE_AUTH = `Basic ${Buffer.from("opencode:fixture-remote-secret").toString("base64")}`
const ENV = ["HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME"] as const
const PLUGIN = dirname(fileURLToPath(import.meta.url))
const RUNTIME_KEY = Symbol.for("broski.coordination.v1")
const SERVICES_KEY = Symbol.for("broski.services.v1")
const bindingFor = (origin: string) => ({ origin, profile: "" })

type Json = Record<string, any>
type Gate = ReturnType<typeof gate>
const gate = () => ({ started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() })
const waitForGate = async (value: Gate, label: string) => {
  const timer = setTimeout(() => value.started.reject(Error(`Timed out waiting for ${label}`)), 4000)
  try { await value.started.promise } finally { clearTimeout(timer) }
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
type SyncEntry = { op: string, id: string, input: Json[], at: number }
type HandoffEntry = { op: string, id: string, input: Json, at: number }
type Runtime = { writer: unknown, users: number, stop?: () => void }
const runtimeOf = () => (globalThis as any)[RUNTIME_KEY] as Runtime | undefined
const poolOf = () => (globalThis as any)[SERVICES_KEY] as any
const resetGlobals = () => {
  const runtime = runtimeOf()
  if (runtime) {
    runtime.stop?.()
    runtime.stop = undefined
  }
  const pool = poolOf()
  try { pool?.reconcileServices?.(new Map(), () => {}) } catch {}
  delete (globalThis as any)[RUNTIME_KEY]
  delete (globalThis as any)[SERVICES_KEY]
}

type NewBuild = {
  projects: { subscribe(exe: string): () => void }
  service: {
    build: string
    poolBuild(): string | undefined
    clientFor(binding: { origin: string, profile: string }): unknown
  }
}
type OldBuild = {
  subscribe(exe: string): () => void
  clientFor?: (binding: { origin: string, profile: string }) => unknown
  reconcileServices?: (targets: Map<string, unknown>, changed: (origin: string, root?: string) => void) => void
  send?: (exe: string, ctx: unknown, call: unknown, action: unknown) => Promise<{ content: string }>
}

let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.(); cleanup = undefined })

function harness(options: { latest?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "broski-reload-"))
  const previous = Object.fromEntries(ENV.map(key => [key, process.env[key]])) as Record<typeof ENV[number], string | undefined>
  let localServer: ReturnType<typeof Bun.serve> | undefined
  let remoteServer: ReturnType<typeof Bun.serve> | undefined
  const close = () => {
    resetGlobals()
    localServer?.stop(true)
    remoteServer?.stop(true)
    for (const key of ENV) { const value = previous[key]; if (value === undefined) delete process.env[key]; else process.env[key] = value }
    rmSync(root, { recursive: true, force: true })
  }
  try {
    const home = join(root, "home"), data = join(root, "data"), stateDir = join(root, "state")
    const config = join(root, "config"), owner = join(root, "owner")
    for (const dir of [home, join(data, "broski"), join(stateDir, "opencode"), config, owner]) mkdirSync(dir, { recursive: true, mode: 0o700 })
    Object.assign(process.env, { HOME: home, XDG_DATA_HOME: data, XDG_STATE_HOME: stateDir, XDG_CONFIG_HOME: config })
    const encoder = new TextEncoder()
    const frame = (event: Json) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
    const state = {
      streams: new Set<ReadableStreamDefaultController<Uint8Array>>(),
      streamConnections: 0,
      latest: options.latest ?? "msg_initial",
      syntheticPosts: 0,
      streamGate: undefined as Gate | undefined,
      syntheticGate: undefined as Gate | undefined,
    }
    const remotePid = process.pid + 1000
    let localPort = 0, remotePort = 0
    const handler = (local: boolean) => async (req: Request) => {
      const url = new URL(req.url)
      if (req.headers.get("authorization") !== (local ? LOCAL_AUTH : REMOTE_AUTH)) return json({ _tag: "Unauthorized" }, 401)
      if (url.pathname === "/api/info") return json({
        version: "1.2.3", pid: local ? process.pid : remotePid, hostname: local ? "fixture-local" : "fixture-owner",
        urls: [`http://127.0.0.1:${local ? localPort : remotePort}`], paths: { tmp: "/tmp" },
      })
      if (local) {
        if (url.pathname === `/api/session/${HOME}`) return json(session(HOME, "prj_fixture_home", "/synthetic/home"))
        if (url.pathname === `/api/session/${HOME}/message`) return json({
          data: [
            { id: "msg_current", type: "assistant", time: { created: T + 10 } },
            { id: "msg_user", type: "user", text: "hand off", time: { created: T } },
          ],
          cursor: {},
        })
        if (url.pathname === "/api/session/active") return json({ data: {} })
        return json({ _tag: "NotFound" }, 404)
      }
      if (req.method !== "GET" && url.pathname !== `/api/session/${SOURCE}/synthetic`) return json({ _tag: "MethodNotAllowed" }, 405)
      if (url.pathname === "/api/event") {
        const pending = state.streamGate
        if (pending) {
          state.streamGate = undefined
          pending.started.resolve()
          await pending.release.promise
        }
        state.streamConnections++
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const stream = new ReadableStream<Uint8Array>({
          start(value) {
            controller = value
            state.streams.add(value)
            value.enqueue(frame({ type: "server.connected", data: {} }))
          },
          cancel() { state.streams.delete(controller) },
        })
        req.signal.addEventListener("abort", () => state.streams.delete(controller), { once: true })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (url.pathname === `/api/session/${SOURCE}/synthetic` && req.method === "POST") {
        const body = await req.json() as { id?: string, text?: string, description?: string }
        state.syntheticPosts++
        const pending = state.syntheticGate
        if (pending) {
          state.syntheticGate = undefined
          pending.started.resolve()
          await pending.release.promise
        }
        return json({ data: {
          id: body.id, type: "synthetic", sessionID: SOURCE, time: { created: T + 1000 },
          text: body.text ?? "", description: body.description, payload: { text: body.text ?? "" },
        } })
      }
      if (url.pathname === `/api/session/${SOURCE}`) return json(session(SOURCE, "prj_fixture_remote", "/synthetic/project"))
      if (url.pathname === "/api/session/active") return json({ data: {} })
      if (url.pathname === "/api/experimental/job") return json({ data: [] })
      if (url.pathname === `/api/session/${SOURCE}/inbox`) return json({ data: [] })
      if (url.pathname === `/api/session/${SOURCE}/message`) {
        if (url.searchParams.get("type") === "user") return json({
          data: state.latest ? [{ id: state.latest, type: "user", text: "fixture", time: { created: T } }] : [],
          cursor: {},
        })
        return json({ data: [], cursor: {} })
      }
      if (url.pathname === "/api/session") return json({ data: [], cursor: {} })
      return json({ _tag: "NotFound" }, 404)
    }
    localServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler(true) })
    remoteServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler(false) })
    localPort = localServer.port!
    remotePort = remoteServer.port!
    const origin = `http://127.0.0.1:${remotePort}`
    const ownerFile = join(owner, "service.json")
    const serviceFile = (id: string, pid: number, port: number, password: string) =>
      JSON.stringify({ id, pid, url: `http://127.0.0.1:${port}`, version: "1.2.3", password })
    writeFileSync(join(stateDir, "opencode", "service.json"), serviceFile("fixture-local", process.pid, localPort, "fixture-local-secret"), { mode: 0o600 })
    writeFileSync(ownerFile, serviceFile("fixture-owner", remotePid, remotePort, "fixture-remote-secret"), { mode: 0o600 })
    const syncLog = join(root, "sync.log")
    const handoffLog = join(root, "handoff.log")
    const admittedLog = join(root, "admitted.log")
    const coordinator = JSON.stringify({ id: HOME, memory: "fixture memory", worker: null, coordinator: null, projects: [] })
    const exe = join(root, "broski-fixture")
    writeFileSync(exe, `#!${process.execPath}
import { appendFileSync, readFileSync, statSync } from "node:fs"
import { dirname } from "node:path"
const [op, id] = process.argv.slice(2)
const sources = () => {
  const parent = statSync(dirname(${JSON.stringify(ownerFile)}))
  const identity = JSON.stringify([parent.dev + ":" + parent.ino, "fixture-owner", ${T}, "prj_fixture_remote", "/synthetic/project"])
  return JSON.stringify([{
    source: ${JSON.stringify(SOURCE)}, revision: 1, since: ${T - 1000}, generation: 0, identity, pending: 0, follow: 0,
    task: "fixture task",
    owner: JSON.stringify({ file: ${JSON.stringify(ownerFile)}, host: "fixture-owner", created: String(${T}), directory: "/synthetic/project", label: "owner" }),
  }])
}
const reply = op === "--coordinator" ? ${JSON.stringify(coordinator)} : op === "--sources" ? sources() : ""
if (reply) process.stdout.write(reply)
else if (op === "--sync" || op === "--refresh") {
  const input = await Bun.stdin.text()
  appendFileSync(${JSON.stringify(syncLog)}, JSON.stringify({ op, id, input: JSON.parse(input), at: Date.now() }) + "\\n")
  process.stdout.write("{}")
} else if (op === "--handoff-remote") {
  const input = await Bun.stdin.text()
  appendFileSync(${JSON.stringify(handoffLog)}, JSON.stringify({ op, id, input: JSON.parse(input), at: Date.now() }) + "\\n")
  process.stdout.write(JSON.stringify({ revision: 1, assignment: "fixture task" }))
} else if (op === "--admitted" || op === "--notice" || op === "--take" || op === "--follow") {
  const input = await Bun.stdin.text()
  appendFileSync(${JSON.stringify(admittedLog)}, JSON.stringify({ op, id, input, at: Date.now() }) + "\\n")
  process.stdout.write("")
}
`, { mode: 0o755 })
    const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as any) : []
    const syncs = () => lines(syncLog) as SyncEntry[]
    const handoffCalls = () => lines(handoffLog) as HandoffEntry[]
    const emit = (...events: Json[]) => {
      const bytes = encoder.encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""))
      for (const stream of state.streams) try { stream.enqueue(bytes) } catch { state.streams.delete(stream) }
    }
    const emitHint = (id: string) => emit({ id, type: "session.inbox.enqueued", data: { sessionID: SOURCE } })
    const setLatest = (latest: string) => { state.latest = latest }
    const waitLatest = (latest: string) => waitFor(() => syncs().some(entry => entry.input.some(update =>
      update.source === SOURCE && update.coverage === "current" && (update.latest ?? "") === latest)),
      `refresh with latest ${latest}`, 8000)
    const ready = async (latest = state.latest) => {
      await waitFor(() => syncs().some(entry => entry.input.some(update =>
        update.source === SOURCE && update.coverage === "current" && (update.latest ?? "") === latest)),
        "initial remote snapshot")
      await waitFor(() => state.streams.size === 1, "one live stream")
    }
    cleanup = close
    return { root, origin, exe, state, syncs, handoffCalls, emitHint, setLatest, waitLatest, ready }
  } catch (error) {
    close()
    throw error
  }
}

let buildCounter = 0
async function newBuild(root: string, id = "fixture-new", fault?: { file: string, at: string, then: string }): Promise<NewBuild> {
  const dir = join(root, `new-${++buildCounter}`)
  mkdirSync(dir)
  for (const file of ["links.ts", "access.ts", "device.js", "messages.ts", "monitor.ts", "projects.ts", "server.ts", "service.ts", "status.ts"]) {
    copyFileSync(join(PLUGIN, file), join(dir, file))
  }
  mkdirSync(join(dir, "../desktop"), { recursive: true })
  copyFileSync(join(PLUGIN, "../desktop/host.js"), join(dir, "../desktop/host.js"))
  symlinkSync(join(PLUGIN, "node_modules"), join(dir, "node_modules"), "dir")
  // Stands in for the value injected into a packaged build.
  writeFileSync(join(dir, "service.ts"), `const __BROSKI_BUILD__ = ${JSON.stringify(id)}
${readFileSync(join(dir, "service.ts"), "utf8")}`)
  if (fault) {
    const source = readFileSync(join(dir, fault.file), "utf8")
    expect(source.split(fault.at)).toHaveLength(2)
    writeFileSync(join(dir, fault.file), source.replace(fault.at, fault.then))
  }
  const projects = await import(pathToFileURL(join(dir, "monitor.ts")).href) as NewBuild["projects"]
  const service = await import(pathToFileURL(join(dir, "service.ts")).href) as NewBuild["service"]
  return { projects, service }
}

let oldCounter = 0
async function oldBuild(commit: typeof OLD_BUILDS[number]): Promise<OldBuild> {
  const url = pathToFileURL(join(PLUGIN, "fixture", "reload", `${commit}.js`)).href
  return await import(`${url}?instance=${++oldCounter}`) as OldBuild
}

const permutations = [
  ["oldA", "oldB", "new"],
  ["oldA", "new", "oldB"],
  ["oldB", "oldA", "new"],
  ["oldB", "new", "oldA"],
  ["new", "oldA", "oldB"],
  ["new", "oldB", "oldA"],
] as const

describe("plugin reload takeover", () => {
  test("old build fixtures record their source commits", () => {
    for (const commit of OLD_BUILDS)
      expect(readFileSync(join(PLUGIN, "fixture", "reload", `${commit}.js`), "utf8").split("\n")[0]).toContain(`from ${commit}:`)
  })

  for (const commit of OLD_BUILDS) test(`${commit} at two locations hands over with events covered and one stream per origin`, async () => {
    const h = harness()
    const oldA = await oldBuild(commit)
    const oldB = await oldBuild(commit)
    const disposeOldA = oldA.subscribe(h.exe)
    const disposeOldB = oldB.subscribe(h.exe)
    await h.ready()
    const runtime = runtimeOf()!
    const writer = runtime.writer
    const oldPool = poolOf()
    const oldStop = runtime.stop
    expect(runtime.users).toBe(2)
    expect(h.state.streamConnections).toBe(1)
    expect(h.state.streams.size).toBe(1)

    h.setLatest("msg_before")
    h.emitHint("evt_before")
    await h.waitLatest("msg_before")

    const next = await newBuild(h.root)
    expect(poolOf()).toBe(oldPool)
    expect(runtimeOf()).toBe(runtime)
    expect(runtime.writer).toBe(writer)
    expect(runtime.stop).toBe(oldStop)
    expect(runtime.users).toBe(2)
    expect(h.state.streamConnections).toBe(1)
    expect(h.state.streams.size).toBe(1)

    const blocked = gate()
    h.state.streamGate = blocked
    const disposeNew = next.projects.subscribe(h.exe)
    expect(runtimeOf()).toBe(runtime)
    expect(runtime.writer).toBe(writer)
    expect(runtime.users).toBe(3)
    expect(poolOf()).not.toBe(oldPool)
    expect(next.service.build).toBe(poolOf().build)
    expect(next.service.poolBuild()).toBe(next.service.build)
    expect(runtime.stop).not.toBe(oldStop)
    await waitForGate(blocked, "new event stream")
    await waitFor(() => h.state.streams.size === 0, "old stream close")

    h.setLatest("msg_during")
    h.emitHint("evt_during")
    blocked.release.resolve()
    await h.waitLatest("msg_during")
    await waitFor(() => h.state.streams.size === 1, "new stream live")
    expect(h.state.streamConnections).toBe(2)

    h.setLatest("msg_after")
    h.emitHint("evt_after")
    await h.waitLatest("msg_after")
    expect(h.state.streams.size).toBe(1)
    expect(h.state.streamConnections).toBe(2)

    const binding = bindingFor(h.origin)
    expect(next.service.clientFor(binding)).toBeDefined()
    expect(() => oldA.clientFor!(binding)).toThrow()
    expect(() => oldPool.clientFor(binding)).toThrow()

    disposeOldA()
    expect(runtime.users).toBe(2)
    expect(runtime.stop).toBeDefined()
    disposeOldB()
    expect(runtime.users).toBe(1)
    expect(runtime.stop).toBeDefined()
    disposeNew()
    expect(runtime.users).toBe(0)
    expect(runtime.stop).toBeUndefined()
    disposeNew()
    expect(runtime.users).toBe(0)
    await waitFor(() => h.state.streams.size === 0, "zero users stop streams")
    expect(() => next.service.clientFor(binding)).toThrow()
  }, 20000)

  test("takeover drains an old pool that has no monitor", async () => {
    const h = harness()
    const old = await oldBuild("2bb028a")
    const oldPool = poolOf()
    expect(oldPool).toBeDefined()
    old.reconcileServices!(new Map([[h.origin, {
      profile: "",
      roots: new Set([SOURCE]),
      endpoint: { url: h.origin, auth: { type: "basic", username: "opencode", password: "fixture-remote-secret" } },
    }]]), () => {})
    await waitFor(() => h.state.streams.size === 1, "old pool stream")
    expect(runtimeOf()?.stop).toBeUndefined()

    const next = await newBuild(h.root)
    const dispose = next.projects.subscribe(h.exe)
    expect(poolOf()).not.toBe(oldPool)
    expect(runtimeOf()?.users).toBe(1)
    await waitFor(() => h.state.streamConnections === 2 && h.state.streams.size === 1, "new stream after draining old pool")
    dispose()
    await waitFor(() => h.state.streams.size === 0, "zero users stop stream")
  }, 20000)

  test("the same build at two locations shares one pool and monitor", async () => {
    const h = harness()
    const a = await newBuild(h.root)
    const b = await newBuild(h.root)
    expect(a.service.build).toBe(b.service.build)
    const disposeA = a.projects.subscribe(h.exe)
    await h.ready()
    const runtime = runtimeOf()!
    const writer = runtime.writer
    const pool = poolOf()
    const stop = runtime.stop
    expect(runtime.users).toBe(1)
    expect(h.state.streamConnections).toBe(1)

    const disposeB = b.projects.subscribe(h.exe)
    expect(runtimeOf()).toBe(runtime)
    expect(runtime.writer).toBe(writer)
    expect(runtime.stop).toBe(stop)
    expect(runtime.users).toBe(2)
    expect(poolOf()).toBe(pool)
    expect(h.state.streamConnections).toBe(1)

    h.setLatest("msg_shared")
    h.emitHint("evt_shared")
    await h.waitLatest("msg_shared")

    disposeB()
    expect(runtime.users).toBe(1)
    expect(runtime.stop).toBe(stop)
    disposeB()
    expect(runtime.users).toBe(1)
    disposeA()
    expect(runtime.users).toBe(0)
    expect(runtime.stop).toBeUndefined()
    await waitFor(() => h.state.streams.size === 0, "zero users stop stream")
    expect(() => a.service.clientFor(bindingFor(h.origin))).toThrow()
  }, 20000)

  test("a second new build takes over the first and both resolve the current pool", async () => {
    const h = harness()
    const first = await newBuild(h.root)
    const second = await newBuild(h.root, "fixture-second")
    expect(second.service.build).not.toBe(first.service.build)
    const disposeFirst = first.projects.subscribe(h.exe)
    await h.ready()
    const runtime = runtimeOf()!
    const writer = runtime.writer
    const pool1 = poolOf()
    const stop1 = runtime.stop
    const binding = bindingFor(h.origin)
    const client1 = first.service.clientFor(binding)
    expect(first.service.build).toBe(pool1.build)

    h.setLatest("msg_second")
    const disposeSecond = second.projects.subscribe(h.exe)
    expect(runtimeOf()).toBe(runtime)
    expect(runtime.writer).toBe(writer)
    expect(runtime.users).toBe(2)
    expect(poolOf()).not.toBe(pool1)
    expect(poolOf().build).toBe(second.service.build)
    expect(second.service.poolBuild()).toBe(second.service.build)
    expect(runtime.stop).not.toBe(stop1)
    await h.waitLatest("msg_second")
    await waitFor(() => h.state.streamConnections === 2 && h.state.streams.size === 1, "new stream after second build")
    const client2 = second.service.clientFor(binding)
    expect(client2).not.toBe(client1)
    expect(first.service.clientFor(binding)).toBe(client2)
    expect(() => pool1.clientFor(binding)).toThrow()

    disposeFirst()
    expect(runtime.users).toBe(1)
    expect(runtime.stop).toBeDefined()
    expect(h.state.streams.size).toBe(1)
    disposeSecond()
    expect(runtime.users).toBe(0)
    expect(runtime.stop).toBeUndefined()
    await waitFor(() => h.state.streams.size === 0, "zero users stop stream")
  }, 20000)

  test("an older build loaded after a new build shares the running pool and monitor", async () => {
    const h = harness()
    const current = await newBuild(h.root)
    const disposeCurrent = current.projects.subscribe(h.exe)
    await h.ready()
    const runtime = runtimeOf()!
    const pool = poolOf()
    const stop = runtime.stop
    const binding = bindingFor(h.origin)
    for (const commit of OLD_BUILDS) {
      const old = await oldBuild(commit)
      expect(poolOf()).toBe(pool)
      expect(runtimeOf()).toBe(runtime)
      expect(runtime.stop).toBe(stop)
      expect(runtime.users).toBe(1)
      expect(h.state.streamConnections).toBe(1)
      expect(old.clientFor!(binding)).toBe(current.service.clientFor(binding))
      const disposeOld = old.subscribe(h.exe)
      expect(poolOf()).toBe(pool)
      expect(runtime.stop).toBe(stop)
      expect(runtime.users).toBe(2)
      expect(h.state.streamConnections).toBe(1)
      h.setLatest(`msg_old_${commit}`)
      h.emitHint(`evt_old_${commit}`)
      await h.waitLatest(`msg_old_${commit}`)
      disposeOld()
      expect(runtime.users).toBe(1)
      expect(runtime.stop).toBe(stop)
    }
    disposeCurrent()
    expect(runtime.users).toBe(0)
    expect(runtime.stop).toBeUndefined()
    await waitFor(() => h.state.streams.size === 0, "zero users stop stream")
  }, 20000)

  test("old disposers keep users correct in every order and zero users stops the monitor", async () => {
    const h = harness()
    for (const [index, order] of permutations.entries()) {
      resetGlobals()
      await waitFor(() => h.state.streams.size === 0, "streams stopped before permutation")
      h.setLatest(`msg_perm_${index}`)
      const base = h.state.streamConnections
      const oldA = await oldBuild("2bb028a")
      const oldB = await oldBuild("2bb028a")
      const next = await newBuild(h.root)
      const disposers: Record<string, () => void> = {
        oldA: oldA.subscribe(h.exe),
        oldB: oldB.subscribe(h.exe),
      }
      await waitFor(() => h.state.streamConnections === base + 1 && h.state.streams.size === 1, "old monitor stream")
      const runtime = runtimeOf()!
      expect(runtime.users).toBe(2)
      disposers.new = next.projects.subscribe(h.exe)
      expect(runtime.users).toBe(3)
      const stop = runtime.stop
      await waitFor(() => h.state.streamConnections === base + 2 && h.state.streams.size === 1, "new monitor stream")
      let remaining = 3
      for (const name of order) {
        disposers[name]!()
        remaining--
        expect(runtime.users).toBe(remaining)
        if (remaining > 0) {
          expect(runtime.stop).toBe(stop)
          expect(h.state.streams.size).toBe(1)
        } else {
          expect(runtime.stop).toBeUndefined()
          await waitFor(() => h.state.streams.size === 0, "zero users stop stream")
        }
      }
    }
  }, 40000)

  // 5a7dd2e cannot send remote handoffs.
  for (const commit of ["2bb028a", "779a3ad"] as const) test(`a ${commit} handoff in flight across takeover posts once and reserves once`, async () => {
    const h = harness({ latest: "" })
    const old = await oldBuild(commit)
    const disposeOld = old.subscribe(h.exe)
    await h.ready("")
    const runtime = runtimeOf()!
    const writer = runtime.writer
    const oldPool = poolOf()
    const oldStop = runtime.stop
    const synthetic = gate()
    h.state.syntheticGate = synthetic
    const ctx = {
      permission: { assert: async () => {} },
      session: { synthetic: async () => { throw Error("unexpected local synthetic") } },
    }
    const call = {
      sessionID: HOME, agent: "build", messageID: "msg_current", id: "call_fixture",
      signal: new AbortController().signal,
    }
    const pending = old.send!(h.exe, ctx, call, { project: 1 })
    await waitForGate(synthetic, "remote synthetic delivery")
    expect(h.handoffCalls()).toHaveLength(1)
    expect(h.state.syntheticPosts).toBe(1)

    const next = await newBuild(h.root)
    const disposeNew = next.projects.subscribe(h.exe)
    expect(runtimeOf()).toBe(runtime)
    expect(runtime.writer).toBe(writer)
    expect(runtime.users).toBe(2)
    expect(poolOf()).not.toBe(oldPool)
    expect(runtime.stop).not.toBe(oldStop)
    const result = await pending
    expect(result.content).toContain("reserved but delivery is unconfirmed")
    expect(h.handoffCalls()).toHaveLength(1)
    expect(h.state.syntheticPosts).toBe(1)
    synthetic.release.resolve()

    const again = await old.send!(h.exe, ctx, call, { project: 1 })
    expect(again.content).not.toContain("Signal admitted")
    expect(h.handoffCalls()).toHaveLength(1)
    expect(h.state.syntheticPosts).toBe(1)
    await waitFor(() => h.state.streamConnections === 2 && h.state.streams.size === 1, "new monitor after takeover")
    expect(h.handoffCalls()).toHaveLength(1)
    expect(h.state.syntheticPosts).toBe(1)

    disposeNew()
    expect(runtime.users).toBe(1)
    expect(runtime.stop).toBeDefined()
    disposeOld()
    expect(runtime.users).toBe(0)
    expect(runtime.stop).toBeUndefined()
    await waitFor(() => h.state.streams.size === 0, "zero users stop stream")
  }, 30000)

  test("a returning build replaces a monitor that an older build started on its pool", async () => {
    const h = harness()
    const next = await newBuild(h.root)
    next.projects.subscribe(h.exe)()
    const old = await oldBuild("2bb028a")
    const disposeOld = old.subscribe(h.exe)
    await h.ready()
    const runtime = runtimeOf()!
    const oldStop = runtime.stop
    const base = h.state.streamConnections
    const disposeNew = next.projects.subscribe(h.exe)
    expect(runtime.stop).not.toBe(oldStop)
    expect(runtime.users).toBe(2)
    await waitFor(() => h.state.streamConnections === base + 1 && h.state.streams.size === 1, "one replacement stream")
    disposeOld()
    disposeNew()
    expect(runtime.stop).toBeUndefined()
    await waitFor(() => h.state.streams.size === 0, "zero users stop stream")
  }, 20000)

  test("the same plugin with another CLI path stops using the old path", async () => {
    const h = harness()
    const a = await newBuild(h.root)
    const b = await newBuild(h.root)
    const disposeA = a.projects.subscribe(h.exe)
    await h.ready()
    const moved = join(h.root, "broski-moved")
    copyFileSync(h.exe, moved)
    const disposeB = b.projects.subscribe(moved)
    rmSync(h.exe)
    await waitFor(() => h.state.streams.size === 1 && h.state.streamConnections === 2, "one replacement stream")
    h.setLatest("msg_moved")
    h.emitHint("evt_moved")
    await h.waitLatest("msg_moved")
    disposeA()
    disposeB()
    expect(runtimeOf()!.users).toBe(0)
    await waitFor(() => h.state.streams.size === 0, "zero users stop stream")
  }, 20000)

  const faults = [
    { step: "stopping the old monitor", file: "monitor.ts", at: "      stop?.()\n", then: '      stop?.()\n      throw Error("fixture fault")\n' },
    { step: "closing old connections", file: "service.ts", at: "  return registry[registryKey] = pool(build)", then: '  throw Error("fixture fault")' },
    { step: "starting the new monitor", file: "monitor.ts", at: "  try { observeStore() }", then: '  try { observeStore(); throw Error("fixture fault") }' },
  ]
  for (const commit of OLD_BUILDS) for (const { step, ...fault } of faults) test(`${commit} keeps one monitor when the takeover fails while ${step}`, async () => {
    const h = harness()
    const olds = [await oldBuild(commit), await oldBuild(commit)]
    const disposers = olds.map(old => old.subscribe(h.exe))
    await h.ready()
    const runtime = runtimeOf()!
    const broken = await newBuild(h.root, "fixture-broken", fault)
    // OpenCode closes a location's old plugin, loads the new one, and on
    // failure loads the old one again.
    for (const [index, old] of olds.entries()) {
      disposers[index]!()
      expect(() => broken.projects.subscribe(h.exe)).toThrow("could not replace its background monitor")
      expect(runtime.stop).toBeUndefined()
      expect(runtime.users).toBe(1)
      await waitFor(() => h.state.streams.size === 0, "no monitor between failure and restore")
      const base = h.state.streamConnections
      disposers[index] = old.subscribe(h.exe)
      await waitFor(() => h.state.streamConnections === base + 1, "restored stream")
      h.setLatest(`msg_restored_${index}`)
      h.emitHint(`evt_restored_${index}`)
      await h.waitLatest(`msg_restored_${index}`)
      expect(h.state.streams.size).toBe(1)
      expect(h.state.streamConnections).toBe(base + 1)
    }
    const fixed = await newBuild(h.root, "fixture-fixed")
    for (const index of olds.keys()) {
      disposers[index]!()
      disposers[index] = fixed.projects.subscribe(h.exe)
    }
    h.setLatest("msg_fixed")
    await h.waitLatest("msg_fixed")
    await waitFor(() => h.state.streams.size === 1, "one stream after the fixed build")
    for (const dispose of disposers) dispose()
    expect(runtime.users).toBe(0)
    await waitFor(() => h.state.streams.size === 0, "zero users stop stream")
  }, 20000)
})
