// Temporary CI proof: one real OpenCode 2.7.0 process reloads Broski plugins.
import { Effect, Schema } from "effect"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, watch } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"

const EXPECTED_ERROR = "Broski could not replace its background monitor. Restart OpenCode."
const PROFILE = "proof-owner"
const opencodePath = Bun.which("opencode")
if (!opencodePath) throw Error("opencode not found on PATH")
const opencode: string = opencodePath

const Registration = Schema.Struct({
  id: Schema.String, pid: Schema.Int, url: Schema.String, version: Schema.String, password: Schema.String,
})
const Info = Schema.Struct({ pid: Schema.Int, hostname: Schema.String, version: Schema.String })
const PluginState = Schema.Struct({
  status: Schema.String, error: Schema.optional(Schema.String), ref: Schema.optional(Schema.String),
})
const PluginResponse = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.optional(Schema.String), state: PluginState })),
})
const Created = Schema.Struct({
  data: Schema.Struct({ id: Schema.String, time: Schema.Struct({ created: Schema.Int }) }),
})
const Prompted = Schema.Struct({ data: Schema.Struct({ id: Schema.String }) })
const Messages = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String, type: Schema.String })) })
const Brief = Schema.Struct({
  responsibilities: Schema.Array(Schema.Struct({
    session: Schema.optional(Schema.String), state: Schema.String, evidence: Schema.optional(Schema.NullOr(Schema.String)),
  })),
})

const decode = <A>(schema: Schema.ConstraintDecoder<A>, value: unknown): A => Schema.decodeUnknownSync(schema)(value)
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)
const shq = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

type Package = { label: string; bin: string; real: string; server: string }
type Service = {
  label: string; dir: string; url: string; password: string; pid: number; child: ChildProcess
  output: () => string; env: Record<string, string>
}
type Gate = { started: Promise<void>; release: () => void }
type ProxyState = {
  openStreams: number; totalStreams: number; pending: number
  gateNext?: { started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }
}
type Call = { label: string; source: string; ppid: number; op: string; id: string; index: number }

const sleep = (ms: number) => Bun.sleep(ms)
const tail = (text: string, limit = 6000) => text.length > limit ? text.slice(-limit) : text
const sanitize = (text: string, root: string, secrets: string[] = []) => {
  let out = text
  for (const secret of [root, tmpdir(), hostname(), ...secrets]) {
    if (secret) out = out.split(secret).join(secret === root ? "<work>" : secret === tmpdir() ? "<tmp>" : "<redacted>")
  }
  out = out.replace(/\b(?:ses|msg)_[A-Za-z0-9_-]+/g, match => `${match.slice(0, 3)}_<id>`)
  out = out.replace(/Basic [A-Za-z0-9+/=]+/g, "Basic <redacted>")
  out = out.replace(/(password["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, "$1<redacted>")
  out = out.replace(/(authorization["']?\s*[:=]\s*["']?)[^\n"']+/gi, "$1<redacted>")
  return out
}

async function waitFor<T>(label: string, timeout: number, check: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(100)
  }
  throw Error(`Timed out waiting for ${label}`)
}

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = server.port
  if (port === undefined) throw Error("failed to reserve a loopback port")
  server.stop(true)
  return port
}

function startStub() {
  let calls = 0
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/chat/completions")
        return new Response(null, { status: 404 })
      await req.arrayBuffer()
      calls++
      const reply = {
        id: "chatcmpl-proof", object: "chat.completion.chunk", created: 1, model: "dummy",
        choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }
      return new Response(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } })
    },
  })
  return { port: server.port, calls: () => calls, stop: () => server.stop(true) }
}

function forwardHeaders(source: Headers) {
  const headers = new Headers(source)
  headers.delete("host"); headers.delete("connection"); headers.delete("content-length")
  headers.delete("accept-encoding")
  return headers
}
function responseHeaders(source: Headers) {
  const headers = new Headers(source)
  headers.delete("content-encoding"); headers.delete("content-length"); headers.delete("transfer-encoding")
  headers.delete("age")
  headers.set("date", new Date().toUTCString())
  return headers
}

function startProxy(ownerUrl: string) {
  const state: ProxyState = { openStreams: 0, totalStreams: 0, pending: 0 }
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/api/event") {
        const gate = state.gateNext
        if (gate) {
          state.gateNext = undefined
          state.pending++
          gate.started.resolve()
          await Promise.race([
            gate.release.promise,
            new Promise<void>(resolve => {
              if (req.signal.aborted) resolve()
              else req.signal.addEventListener("abort", () => resolve(), { once: true })
            }),
          ])
          state.pending--
          if (req.signal.aborted) return new Response(null, { status: 499 })
        }
        const upstream = await fetch(`${ownerUrl}${url.pathname}${url.search}`, {
          method: "GET", headers: forwardHeaders(req.headers), signal: req.signal, redirect: "error",
        })
        if (!upstream.ok || !upstream.body)
          return new Response(await upstream.arrayBuffer(), { status: upstream.status, headers: responseHeaders(upstream.headers) })
        state.openStreams++
        state.totalStreams++
        const reader = upstream.body.getReader()
        let closed = false
        const finish = () => { if (!closed) { closed = true; state.openStreams-- } }
        req.signal.addEventListener("abort", () => { finish(); void reader.cancel().catch(() => {}) }, { once: true })
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const next = await reader.read()
              if (next.done) { finish(); controller.close() }
              else controller.enqueue(next.value)
            } catch (error) {
              finish(); controller.error(error)
            }
          },
          cancel() { finish(); return reader.cancel().catch(() => {}) },
        })
        return new Response(stream, { status: upstream.status, headers: responseHeaders(upstream.headers) })
      }
      const method = req.method
      const body = method === "GET" || method === "HEAD" ? undefined : await req.arrayBuffer()
      const upstream = await fetch(`${ownerUrl}${url.pathname}${url.search}`, {
        method, headers: forwardHeaders(req.headers), body, redirect: "error", signal: AbortSignal.timeout(10000),
      })
      return new Response(await upstream.arrayBuffer(), {
        status: upstream.status, headers: responseHeaders(upstream.headers),
      })
    },
  })
  const url = `http://127.0.0.1:${server.port}`
  return {
    url, state,
    gate(): Gate {
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      state.gateNext = { started, release }
      return { started: started.promise, release: () => release.resolve() }
    },
    stop: () => server.stop(true),
  }
}

function spawnOpencode(label: string, cwd: string, env: Record<string, string>, port: number) {
  const child: ChildProcess = spawn(opencode, ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd, env, stdio: ["ignore", "pipe", "pipe"],
  })
  let output = ""
  const append = (chunk: Buffer) => { output = tail(output + chunk.toString(), 200_000) }
  child.stdout?.on("data", append)
  child.stderr?.on("data", append)
  return { label, child, output: () => output }
}

async function waitRegistration(dir: string, child: ChildProcess, port: number, timeout = 20000) {
  const file = join(dir, "state/opencode/service.json")
  const url = `http://127.0.0.1:${port}`
  return waitFor("OpenCode service registration", timeout, () => {
    if (child.exitCode !== null) throw Error(`OpenCode exited early with code ${child.exitCode}`)
    try {
      const registration = decode(Registration, JSON.parse(readFileSync(file, "utf8")))
      if (registration.pid === child.pid && registration.url.replace(/\/$/, "") === url) return registration
    } catch {}
    return undefined
  })
}

function readRegistration(dir: string) {
  return decode(Registration, JSON.parse(readFileSync(join(dir, "state/opencode/service.json"), "utf8")))
}

async function startService(label: string, dir: string, env: Record<string, string>,
  cleanups: Array<() => unknown>): Promise<Service> {
  const port = freePort()
  const spawned = spawnOpencode(label, dir, env, port)
  cleanups.push(() => stopChild(spawned.child))
  const registration = await waitRegistration(dir, spawned.child, port)
  const service: Service = {
    label, dir, url: registration.url.replace(/\/$/, ""), password: registration.password,
    pid: registration.pid, child: spawned.child, output: spawned.output, env,
  }
  // OpenCode registers before it is ready and answers 503 until then.
  await waitFor(`${label} service to be ready`, 30000, () => request(service, "info").then(() => true, () => false))
  return service
}

async function stopChild(child: ChildProcess) {
  await new Promise<void>(resolve => {
    if (child.exitCode !== null) return resolve()
    child.once("exit", () => resolve())
    try { child.kill("SIGKILL") } catch { resolve() }
  })
}

const basic = (password: string) => `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`

async function request(service: Service, path: string, options: {
  method?: string; body?: unknown; directory?: string; timeout?: number
} = {}) {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST")
  const headers: Record<string, string> = { authorization: basic(service.password), "content-type": "application/json" }
  if (options.directory) headers["x-opencode-directory"] = options.directory
  const response = await fetch(`${service.url}/api/${path}`, {
    method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: "error", signal: AbortSignal.timeout(options.timeout ?? 15000),
  })
  if (!response.ok) throw Error(`${service.label} ${method} /api/${path} returned ${response.status}`)
  if (response.status === 204) return undefined
  return await response.json() as unknown
}

async function pluginEntries(service: Service, directory: string, timeout = 15000) {
  return decode(PluginResponse, await request(service, "plugin", { directory, timeout })).data
}
async function pluginEntry(service: Service, directory: string, id: string, timeout = 15000) {
  return (await pluginEntries(service, directory, timeout)).find(entry => entry.id === id)
}
async function waitPlugin(service: Service, directory: string, id: string, predicate: (state: typeof PluginState.Type) => boolean,
  label: string, timeout = 20000) {
  return waitFor(label, timeout, async () => {
    const entry = await pluginEntry(service, directory, id)
    return entry && predicate(entry.state) ? entry : undefined
  })
}
async function waitActive(service: Service, directory: string, id: string, label: string, timeout = 20000, failOnFailed = false) {
  return waitPlugin(service, directory, id, state => {
    if (state.status === "failed" && failOnFailed) throw Error(`${label}: plugin failed: ${state.error ?? ""}`)
    return state.status === "active"
  }, label, timeout)
}
async function waitFailed(service: Service, directory: string, label: string, timeout = 20000) {
  return waitPlugin(service, directory, "broski", state => {
    if (state.status !== "failed") return false
    if (!(state.error ?? "").includes(EXPECTED_ERROR))
      throw Error(`${label}: unexpected plugin failure: ${state.error ?? ""}`)
    return true
  }, label, timeout)
}

async function createSession(service: Service, directory: string, title: string) {
  const result = decode(Created, await request(service, "session", {
    directory,
    body: { title, model: { providerID: "fixture", id: "dummy" }, location: { directory } },
  }))
  return { id: result.data.id, created: result.data.time.created }
}
async function promptSession(service: Service, sessionID: string, directory: string, text: string) {
  const result = decode(Prompted, await request(service, `session/${sessionID}/prompt`, {
    directory, body: { text },
  }))
  await request(service, `experimental/session/${sessionID}/wait`, { directory, body: {}, timeout: 20000 })
  return result.data.id
}
async function messages(service: Service, sessionID: string, directory: string) {
  return decode(Messages, await request(service, `session/${sessionID}/message?limit=100&order=asc`, { directory })).data
}

const loaderPath = (env: Record<string, string>) => join(env.XDG_CONFIG_HOME, "opencode/plugins/broski/index.js")

function unpackPackage(root: string, archives: string, key: string, label: string): Package {
  const dir = join(root, "packages", label)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  execFileSync("tar", ["-xzf", join(archives, `${key}.tar.gz`), "-C", dir])
  const bin = join(dir, "bin/broski")
  return { label, bin, real: `${bin}.real`, server: join(dir, "share/broski/server.js") }
}

function installShim(pkg: Package) {
  try { linkSync(pkg.bin, pkg.real) }
  catch { copyFileSync(pkg.bin, pkg.real); chmodSync(pkg.real, 0o755) }
  const temp = `${pkg.bin}.shim`
  const source = `#!/bin/sh
if [ -n "$BROSKI_PROOF_ADMIN" ]; then source=admin; else source=plugin; fi
printf '%s\\t%s\\t%s\\t%s\\t%s\\n' ${shq(pkg.label)} "$source" "$PPID" "$1" "$2" >> "$HOME/cli-calls.log"
exec ${shq(pkg.real)} "$@"
`
  writeFileSync(temp, source, { mode: 0o755 })
  renameSync(temp, pkg.bin)
  chmodSync(pkg.bin, 0o755)
}

function setupPackage(pkg: Package, env: Record<string, string>) {
  try {
    execFileSync(pkg.bin, ["setup"], {
      env: { ...env, BROSKI_PROOF_ADMIN: "1" }, cwd: env.HOME, encoding: "utf8", timeout: 15000,
      stdio: ["ignore", "pipe", "pipe"],
    })
  } catch (error) {
    throw Error(`setup failed for ${pkg.label}: ${errorMessage(error)}`)
  }
  installShim(pkg)
  const loader = readFileSync(loaderPath(env), "utf8")
  if (!loader.includes(JSON.stringify(pkg.server)) || !loader.includes(JSON.stringify(pkg.bin)))
    throw Error(`loader does not point to ${pkg.label}`)
}

function adminCli(pkg: Package, env: Record<string, string>, args: string[], input?: string) {
  try {
    return execFileSync(pkg.bin, args, {
      env: { ...env, BROSKI_PROOF_ADMIN: "1" }, cwd: env.HOME, encoding: "utf8", input,
      timeout: 10000, stdio: ["pipe", "pipe", "pipe"],
    })
  } catch (error) {
    throw Error(`CLI ${args[0]} failed for ${pkg.label}: ${errorMessage(error)}`)
  }
}

function readCalls(env: Record<string, string>): Call[] {
  const file = join(env.HOME, "cli-calls.log")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line, index) => {
    const [label, source, ppid, op, id] = line.split("\t")
    return { label, source, ppid: Number(ppid), op, id: id ?? "", index }
  })
}
const since = (calls: Call[], mark: number) => calls.slice(mark)
// Reads CLI calls, store file events and streams while nothing changes.
async function idle(label: string, env: Record<string, string>, pid: number, state: ProxyState, ms: number) {
  let touches = 0
  const watcher = watch(join(env.XDG_DATA_HOME!, "broski"), () => { touches++ })
  await sleep(2000)
  touches = 0
  const mark = readCalls(env).length, total = state.totalStreams, started = Date.now()
  await sleep(ms)
  const seconds = (Date.now() - started) / 1000
  const calls = pluginCalls(since(readCalls(env), mark), pid).length
  watcher.close()
  console.log(`CONTROL [${label}] idle ${seconds.toFixed(1)}s: CLI calls=${calls} (${(calls / seconds).toFixed(2)}/s), store events=${touches} (${(touches / seconds).toFixed(2)}/s), open streams=${state.openStreams}, streams opened=${state.totalStreams - total}`)
  return calls / seconds
}
const pluginCalls = (calls: Call[], pid: number) => calls.filter(call => call.source === "plugin" && call.ppid === pid)
const monitorCalls = (calls: Call[], pid: number, label: string, home: string) =>
  pluginCalls(calls, pid).filter(call => call.label === label && call.id === home &&
    (call.op === "--sources" || call.op === "--sync" || call.op === "--refresh"))
const probeCalls = (calls: Call[], pid: number, label: string, probe: string) =>
  pluginCalls(calls, pid).filter(call => call.label === label && call.op === "--sources" && call.id === probe)

async function probeUntilNew(service: Service, env: Record<string, string>, pid: number, label: string,
  locA: string, probeA: string, locB: string, probeB: string, mark: number, timeout = 20000) {
  return waitFor(`new probe calls from both locations for ${label}`, timeout, async () => {
    const calls = since(readCalls(env), mark)
    const a = probeCalls(calls, pid, label, probeA).length
    const b = probeCalls(calls, pid, label, probeB).length
    if (a > 0 && b > 0) return true
    try {
      if (a === 0) await promptSession(service, probeA, locA, "reload probe A")
      if (b === 0) await promptSession(service, probeB, locB, "reload probe B")
    } catch {}
    return false
  })
}

function briefRow(pkg: Package, env: Record<string, string>, sessionID: string) {
  try {
    const output = adminCli(pkg, env, ["brief"])
    const line = output.split("\n").find(value => value.trim().startsWith("{"))
    if (!line) return undefined
    // Only one conversation is tracked. Builds before f3f4a8b omit its session.
    const rows = decode(Brief, JSON.parse(line)).responsibilities
    if (rows.length !== 1 || (rows[0].session !== undefined && rows[0].session !== sessionID)) return undefined
    return rows[0]
  } catch { return undefined }
}

function writeFnox(home: string, password: string) {
  mkdirSync(join(home, ".config/fnox"), { recursive: true, mode: 0o700 })
  writeFileSync(join(home, ".config/fnox/config.toml"), JSON.stringify({ profiles: { [PROFILE]: password } }), { mode: 0o600 })
  mkdirSync(join(home, "bin"), { recursive: true, mode: 0o700 })
  const shim = `#!/bin/sh
set -e
[ "$#" -eq 7 ] || exit 90
[ "$1" = "-c" ] || exit 91
config="$2"
[ "$3" = "-P" ] || exit 92
profile="$4"
[ "$5" = "--no-defaults" ] || exit 93
[ "$6" = "get" ] || exit 94
[ "$7" = "OPENCODE_PASSWORD" ] || exit 95
[ -z "$OPENCODE_PASSWORD" ] || exit 89
pw=$(sed -n "s/.*\\"$profile\\"[[:space:]]*:[[:space:]]*\\"\\([^\\"]*\\)\\".*/\\1/p" "$config")
[ -n "$pw" ] || exit 1
printf '%s\\n' "$pw"
`
  writeFileSync(join(home, "bin/fnox"), shim, { mode: 0o755 })
}

const stubPlugin = `export default {
  id: "proof-stub",
  async setup(ctx) {
    await ctx.provider.transform(p => {
      for (const id of ["fixture"]) {
        p.update(id, v => {
          v.name = id
          v.activation = "enabled"
          v.package = "@opencode/ai/providers/openai-compatible"
          v.settings = { baseURL: "http://127.0.0.1:" + process.env.STUB + "/v1" }
        })
        p.models.update(id, "dummy", m => {
          m.name = "dummy"
          m.variants = ["captain","lead","craft","other","override"].map(id => ({ id }))
        })
      }
    })
    await ctx.session.hook("title", e => { e.result = "Test" })
    await ctx.session.hook("compaction", e => { e.result = { summary: "checkpoint-stub" } })
    await ctx.session.hook("retry", e => { e.decision = { retry: false } })
  },
}`

// Loaded after Broski in loc-b only, so it closes first and keeps the old
// Broski plugin running there while loc-a already loads the new one.
const slowPlugin = `import { appendFileSync } from "node:fs"
export default {
  id: "proof-slow",
  async setup() {
    return async () => {
      appendFileSync(process.env.HOME + "/slow.log", "start\\n")
      await new Promise(resolve => setTimeout(resolve, 4000))
      appendFileSync(process.env.HOME + "/slow.log", "end\\n")
    }
  },
}`
const slowLog = (home: string) => {
  try { return readFileSync(join(home, "slow.log"), "utf8").split("\n").filter(Boolean) } catch { return [] }
}

type Scenario = {
  root: string; home: string; peer: string; locA: string; locB: string; peerProject: string; observer: string
  localEnv: Record<string, string>; peerEnv: Record<string, string>
  local?: Service; owner?: Service; proxy?: ReturnType<typeof startProxy>; stub?: ReturnType<typeof startStub>
  old?: Package; newPkg?: Package; broken?: Package; assistant?: string; external?: string
  secrets: string[]
}

async function runScenario(archives: string, options: {
  oldKey: string; oldLabel: string; newKey: string; newLabel: string; broken?: boolean; negative?: boolean
}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "broski-takeover-")))
  const home = join(root, "home"), peer = join(root, "peer")
  const locA = join(home, "loc-a"), locB = join(home, "loc-b")
  const peerProject = join(peer, "project"), observer = join(root, "observer")
  const dirs = [
    home, peer, locA, locB, peerProject, observer,
    join(home, "config/opencode/plugins/stub"), join(peer, "config/opencode/plugins/stub"),
    join(home, "data"), join(home, "state/opencode"), join(home, "cache"),
    join(home, "bin"), join(home, ".config/fnox"),
    join(peer, "data"), join(peer, "state/opencode"), join(peer, "cache"),
  ]
  for (const dir of dirs) mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const dir of [home, peer, observer, join(home, "state/opencode"), join(peer, "state/opencode")]) chmodSync(dir, 0o700)
  for (const base of [home, peer]) {
    writeFileSync(join(base, "config/opencode/opencode.json"), JSON.stringify({ model: "fixture/dummy" }))
    writeFileSync(join(base, "config/opencode/plugins/stub/index.js"), stubPlugin)
  }
  mkdirSync(join(locB, ".opencode/plugins/slow"), { recursive: true })
  writeFileSync(join(locB, ".opencode/plugins/slow/index.js"), slowPlugin)
  const scenario: Scenario = {
    root, home, peer, locA, locB, peerProject, observer,
    localEnv: {
      HOME: home, TMPDIR: root, PATH: `${home}/bin:/usr/bin:/bin`,
      XDG_CONFIG_HOME: `${home}/config`, XDG_DATA_HOME: `${home}/data`,
      XDG_STATE_HOME: `${home}/state`, XDG_CACHE_HOME: `${home}/cache`,
      OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", STUB: "",
    },
    peerEnv: {
      HOME: peer, TMPDIR: root, PATH: "/usr/bin:/bin",
      XDG_CONFIG_HOME: `${peer}/config`, XDG_DATA_HOME: `${peer}/data`,
      XDG_STATE_HOME: `${peer}/state`, XDG_CACHE_HOME: `${peer}/cache`,
      OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", STUB: "",
    },
    secrets: [],
  }
  const cleanups: Array<() => unknown> = []
  try {
    const stub = startStub()
    scenario.stub = stub
    cleanups.push(() => stub.stop())
    scenario.localEnv.STUB = String(stub.port)
    scenario.peerEnv.STUB = String(stub.port)

    const old = unpackPackage(root, archives, options.oldKey, options.oldLabel)
    scenario.old = old
    setupPackage(old, scenario.localEnv)

    scenario.owner = await startService("owner", peer, scenario.peerEnv, cleanups)
    const ownerInfo = decode(Info, await request(scenario.owner, "info"))
    if (ownerInfo.pid !== scenario.owner.pid) throw Error("owner info pid mismatch")
    scenario.secrets.push(scenario.owner.password)

    const proxy = startProxy(scenario.owner.url)
    scenario.proxy = proxy
    cleanups.push(() => proxy.stop())
    const ownerFile = join(observer, "service.json")
    writeFileSync(ownerFile, JSON.stringify({ ...readRegistration(peer), url: proxy.url }), { mode: 0o600 })
    writeFnox(home, scenario.owner.password)

    scenario.local = await startService("local", home, scenario.localEnv, cleanups)
    const localPid = scenario.local.pid
    scenario.secrets.push(scenario.local.password)
    if (localPid === scenario.owner.pid) throw Error("local and owner share a process")
    const external = await createSession(scenario.owner, peerProject, "External")
    scenario.external = external.id
    const assistant = await createSession(scenario.local, locA, "Assistant")
    scenario.assistant = assistant.id
    const probeA = await createSession(scenario.local, locA, "Probe A")
    const probeB = await createSession(scenario.local, locB, "Probe B")

    await waitActive(scenario.local, locA, "broski", "initial broski plugin in loc-a", 20000, true)
    await waitActive(scenario.local, locB, "broski", "initial broski plugin in loc-b", 20000, true)
    await waitActive(scenario.local, locA, "proof-stub", "initial stub plugin in loc-a", 20000, true)
    await waitActive(scenario.local, locB, "proof-stub", "initial stub plugin in loc-b", 20000, true)
    await waitActive(scenario.local, locB, "proof-slow", "initial slow plugin in loc-b", 20000, true)
    await waitActive(scenario.owner, peerProject, "proof-stub", "stub plugin in owner", 20000, true)
    console.log(`PASS [${options.oldLabel}] old plugin active in both locations (active=2, pid=${localPid})`)

    adminCli(old, scenario.localEnv, ["adopt", assistant.id])
    adminCli(old, scenario.localEnv, [
      "track", external.id, "proof task", ownerFile, ownerInfo.hostname,
      String(external.created), peerProject, "proof-owner",
    ])
    const initial = await waitFor("initial remote snapshot in store", 20000, () => {
      const row = briefRow(old, scenario.localEnv, external.id)
      return row && row.state === "active" ? row : undefined
    })
    if (initial.state !== "active") throw Error("initial row not active")
    await waitFor("initial remote event stream", 20000, () => proxy.state.openStreams === 1)
    await waitFor("old monitor CLI calls", 20000, () => {
      const calls = readCalls(scenario.localEnv)
      return monitorCalls(calls, localPid, old.label, assistant.id).length > 0
    })
    const initialOldCalls = monitorCalls(readCalls(scenario.localEnv), localPid, old.label, assistant.id)
    console.log(`PASS [${options.oldLabel}] old monitor running in OpenCode pid=${localPid} (old monitor calls=${initialOldCalls.length}, open streams=${proxy.state.openStreams})`)

    // Nothing in this script touches the store here, so calls are the monitor's own.
    const idleTime = options.oldLabel === "779a3ad" ? 60000 : 3000
    await idle(`${options.oldLabel} before`, scenario.localEnv, localPid, proxy.state, idleTime)

    await promptSession(scenario.local, probeA.id, locA, "initial probe A")
    await promptSession(scenario.local, probeB.id, locB, "initial probe B")
    await waitFor("old probe call in loc-a", 15000, () =>
      probeCalls(readCalls(scenario.localEnv), localPid, old.label, probeA.id).length > 0)
    await waitFor("old probe call in loc-b", 15000, () =>
      probeCalls(readCalls(scenario.localEnv), localPid, old.label, probeB.id).length > 0)
    const oldProbeA = probeCalls(readCalls(scenario.localEnv), localPid, old.label, probeA.id).length
    const oldProbeB = probeCalls(readCalls(scenario.localEnv), localPid, old.label, probeB.id).length
    console.log(`PASS [${options.oldLabel}] both locations loaded old plugin (probes=2, old calls=${oldProbeA + oldProbeB})`)

    let failedChange: string | undefined
    if (!options.negative && options.broken) {
      const broken = unpackPackage(root, archives, "broken", "broken")
      scenario.broken = broken
      const failedMark = readCalls(scenario.localEnv).length
      setupPackage(broken, scenario.localEnv)
      await waitFailed(scenario.local, locA, "failed state in loc-a")
      await waitFailed(scenario.local, locB, "failed state in loc-b")
      console.log(`PASS [${options.oldLabel}] broken takeover failed in both locations with required error (failed=2, text=${JSON.stringify(EXPECTED_ERROR)})`)

      await waitFor("old monitor restored after failed takeover", 20000, () => {
        const calls = since(readCalls(scenario.localEnv), failedMark)
        return proxy.state.openStreams === 1 &&
          monitorCalls(calls, localPid, old.label, assistant.id).length > 0 &&
          pluginCalls(calls, localPid).filter(call => call.label === broken.label && call.id === assistant.id).length === 0
      })
      await probeUntilNew(scenario.local, scenario.localEnv, localPid, old.label, locA, probeA.id, locB, probeB.id, failedMark)
      const failedCalls = since(readCalls(scenario.localEnv), failedMark)
      const oldRestored = monitorCalls(failedCalls, localPid, old.label, assistant.id).length
      const brokenMonitor = pluginCalls(failedCalls, localPid).filter(call =>
        call.label === broken.label && (call.op === "--sources" || call.op === "--sync" || call.op === "--refresh")).length
      if (brokenMonitor !== 0) throw Error(`broken CLI was called by a monitor (${brokenMonitor})`)
      console.log(`PASS [${options.oldLabel}] old build restored in both locations after failure (old monitor calls=${oldRestored}, broken monitor calls=${brokenMonitor}, probes=2)`)

      failedChange = await promptSession(scenario.owner, external.id, peerProject, "change after failed restore")
      await waitFor("failed-restore change in store", 20000, () => {
        const row = briefRow(old, scenario.localEnv, external.id)
        return row && row.evidence === failedChange ? row : undefined
      })
      if (proxy.state.openStreams !== 1) throw Error(`streams after failed restore: ${proxy.state.openStreams}`)
      console.log(`PASS [${options.oldLabel}] exactly one stream and store updated after failed restore (open streams=${proxy.state.openStreams}, total=${proxy.state.totalStreams}, change=${failedChange})`)

      const failedMessages = await messages(scenario.owner, external.id, peerProject)
      const failedUser = failedMessages.filter(message => message.type === "user")
      const failedSynthetic = failedMessages.filter(message => message.type === "synthetic")
      if (failedUser.filter(message => message.id === failedChange).length !== 1 || failedSynthetic.length !== 0)
        throw Error(`duplicate messages after failed restore: user=${failedUser.length} synthetic=${failedSynthetic.length}`)
      console.log(`PASS [${options.oldLabel}] no duplicate messages on external conversation after failed restore (user=${failedUser.length}, synthetic=${failedSynthetic.length})`)
    }

    const good = unpackPackage(root, archives, options.newKey, options.newLabel)
    scenario.newPkg = good
    const beforeGoodPid = readRegistration(home).pid
    if (beforeGoodPid !== scenario.local.pid) throw Error("local registration pid changed before switch")
    const slowMark = slowLog(home).length
    const goodMark = readCalls(scenario.localEnv).length
    const totalBeforeGood = proxy.state.totalStreams
    const gate = options.negative ? undefined : proxy.gate()
    setupPackage(good, scenario.localEnv)

    if (options.negative) {
      await waitFor("new plugin in loc-a while loc-b is held", 20000, async () => {
        const seen = probeCalls(since(readCalls(scenario.localEnv), goodMark), localPid, good.label, probeA.id).length > 0
        if (!seen) await promptSession(scenario.local!, probeA.id, locA, "overlap probe A").catch(() => {})
        return seen
      })
      const slow = slowLog(home).slice(slowMark)
      if (slow.join() !== "start") throw Error(`reloads did not overlap: ${slow.join() || "not started"}`)
      console.log("PASS [control] loc-a loaded the new package while loc-b still ran the old one")
      await waitActive(scenario.local, locA, "broski", "main plugin in loc-a")
      await waitActive(scenario.local, locB, "broski", "main plugin in loc-b")
      await waitActive(scenario.local, locA, "proof-stub", "stub plugin in loc-a after switch")
      await waitActive(scenario.local, locB, "proof-stub", "stub plugin in loc-b after switch")
      await probeUntilNew(scenario.local, scenario.localEnv, localPid, good.label, locA, probeA.id, locB, probeB.id, goodMark)
      const change = await promptSession(scenario.owner, external.id, peerProject, "negative control change")
      await waitFor("negative control change in store", 20000, () => {
        const row = briefRow(old, scenario.localEnv, external.id)
        return row && row.evidence === change ? row : undefined
      })
      const after = since(readCalls(scenario.localEnv), goodMark)
      const oldMonitor = monitorCalls(after, localPid, old.label, assistant.id).length
      const newMonitor = monitorCalls(after, localPid, good.label, assistant.id).length
      const newProbe = probeCalls(after, localPid, good.label, probeA.id).length +
        probeCalls(after, localPid, good.label, probeB.id).length
      const oldProbe = probeCalls(after, localPid, old.label, probeA.id).length +
        probeCalls(after, localPid, old.label, probeB.id).length
      console.log(`PASS [control] both locations loaded main package (probes=2, new probe calls=${newProbe}, old probe calls=${oldProbe})`)
      console.log(`CONTROL [control] old monitor calls=${oldMonitor}, new monitor calls=${newMonitor}, open streams=${proxy.state.openStreams}, total streams=${proxy.state.totalStreams} (before=${totalBeforeGood})`)
      const controlPid = readRegistration(home).pid
      console.log(`CONTROL [control] change reached store=${change}, pid before=${beforeGoodPid} after=${controlPid}`)
      const controlMessages = await messages(scenario.owner, external.id, peerProject)
      const controlUser = controlMessages.filter(message => message.type === "user")
      const controlSynthetic = controlMessages.filter(message => message.type === "synthetic")
      console.log(`CONTROL [control] external messages user=${controlUser.length}, synthetic=${controlSynthetic.length}`)
      if (controlSynthetic.length !== 0 || controlUser.filter(message => message.id === change).length !== 1)
        throw Error(`negative control duplicate messages: user=${controlUser.length}, synthetic=${controlSynthetic.length}`)
      if (!(oldMonitor > 0 && newMonitor === 0 && proxy.state.openStreams === 1 && controlPid === beforeGoodPid))
        throw Error(`negative control differed: old monitor=${oldMonitor}, new monitor=${newMonitor}, open streams=${proxy.state.openStreams}, pid=${controlPid}`)
      console.log(`PASS [control] expected old monitor kept running; takeover assertion would fail (old monitor calls=${oldMonitor}, new monitor calls=${newMonitor})`)
      return
    }

    let gateOpened = false
    gate!.started.then(() => { gateOpened = true })
    await waitFor("new monitor event request during switch", 20000, () => gateOpened && proxy.state.openStreams === 0)
    const held = slowLog(home).slice(slowMark)
    if (held.join() !== "start") throw Error(`reloads did not overlap: ${held.join() || "not started"}`)
    console.log(`PASS [${options.oldLabel}] new monitor took over while loc-b still ran the old plugin`)
    console.log(`PASS [${options.oldLabel}] new monitor requested stream while old stream closed (open streams=0, pid=${localPid})`)

    const during = await promptSession(scenario.owner, external.id, peerProject, "change during switch")
    gate!.release()
    await waitFor("new stream after switch", 20000, () => proxy.state.openStreams === 1)
    await waitActive(scenario.local, locA, "broski", "broski plugin active in loc-a after takeover")
    await waitActive(scenario.local, locB, "broski", "broski plugin active in loc-b after takeover")
    await waitActive(scenario.local, locA, "proof-stub", "stub plugin in loc-a after takeover")
    await waitActive(scenario.local, locB, "proof-stub", "stub plugin in loc-b after takeover")
    console.log(`PASS [${options.oldLabel}] loader rewrite alone reloaded both locations (active=2, no config touch or API call)`)
    await waitFor("during-switch change in store", 20000, () => {
      const row = briefRow(good, scenario.localEnv, external.id)
      return row && row.evidence === during ? row : undefined
    })
    console.log(`PASS [${options.oldLabel}] change during switch reached store (change=${during}, open streams=${proxy.state.openStreams})`)

    await probeUntilNew(scenario.local, scenario.localEnv, localPid, good.label, locA, probeA.id, locB, probeB.id, goodMark)
    const probeWindow = since(readCalls(scenario.localEnv), goodMark)
    const newProbeA = probeCalls(probeWindow, localPid, good.label, probeA.id).length
    const newProbeB = probeCalls(probeWindow, localPid, good.label, probeB.id).length
    const oldProbeAfter = probeCalls(probeWindow, localPid, old.label, probeA.id).length +
      probeCalls(probeWindow, localPid, old.label, probeB.id).length
    if (oldProbeAfter !== 0) throw Error(`old CLI still called by probes after takeover (${oldProbeAfter})`)
    console.log(`PASS [${options.oldLabel}] both locations loaded new plugin after reload (probes=2, new calls=${newProbeA + newProbeB}, old calls=${oldProbeAfter})`)

    const postMark = readCalls(scenario.localEnv).length
    const after = await promptSession(scenario.owner, external.id, peerProject, "change after switch")
    await waitFor("after-switch change in store", 20000, () => {
      const row = briefRow(good, scenario.localEnv, external.id)
      return row && row.evidence === after ? row : undefined
    })
    const afterCalls = since(readCalls(scenario.localEnv), postMark)
    const oldAfter = monitorCalls(afterCalls, localPid, old.label, assistant.id).length
    const newAfter = monitorCalls(afterCalls, localPid, good.label, assistant.id).length
    if (oldAfter !== 0 || newAfter === 0)
      throw Error(`CLI attribution failed: old=${oldAfter}, new=${newAfter}`)
    console.log(`PASS [${options.oldLabel}] old CLI no longer called and new CLI used after switch (old monitor calls=${oldAfter}, new monitor calls=${newAfter}, ppid=${localPid})`)
    console.log(`PASS [${options.oldLabel}] change after switch reached store (change=${after}, open streams=${proxy.state.openStreams})`)

    if (proxy.state.openStreams !== 1 || proxy.state.totalStreams <= totalBeforeGood)
      throw Error(`stream assertion failed: open=${proxy.state.openStreams}, total=${proxy.state.totalStreams}, before=${totalBeforeGood}`)
    console.log(`PASS [${options.oldLabel}] exactly one remote event stream after takeover (open=${proxy.state.openStreams}, total=${proxy.state.totalStreams}, delta=${proxy.state.totalStreams - totalBeforeGood})`)

    const externalMessages = await messages(scenario.owner, external.id, peerProject)
    const expected = [failedChange, during, after].filter((value): value is string => !!value)
    const userMessages = externalMessages.filter(message => message.type === "user")
    const syntheticMessages = externalMessages.filter(message => message.type === "synthetic")
    const unique = new Set(userMessages.map(message => message.id))
    if (syntheticMessages.length !== 0 || userMessages.length !== expected.length || unique.size !== expected.length ||
        expected.some(id => userMessages.filter(message => message.id === id).length !== 1))
      throw Error(`external conversation duplicates: expected=${expected.length}, user=${userMessages.length}, unique=${unique.size}, synthetic=${syntheticMessages.length}`)
    console.log(`PASS [${options.oldLabel}] no duplicate handoff receipts or messages on external conversation (user=${userMessages.length}, unique=${unique.size}, synthetic=${syntheticMessages.length})`)

    const rate = await idle(`${options.oldLabel} after`, scenario.localEnv, localPid, proxy.state, idleTime)
    if (rate >= 1) throw Error(`the idle monitor still calls the CLI ${rate.toFixed(2)} times a second`)

    const activeA = await pluginEntry(scenario.local, locA, "broski")
    const activeB = await pluginEntry(scenario.local, locB, "broski")
    if (activeA?.state.status !== "active" || activeB?.state.status !== "active")
      throw Error(`plugin not active in both locations: ${activeA?.state.status}/${activeB?.state.status}`)
    console.log(`PASS [${options.oldLabel}] plugin reported active in both locations (active=2)`)

    const afterPid = readRegistration(home).pid
    const currentInfo = decode(Info, await request(scenario.local, "info"))
    if (scenario.local.pid !== beforeGoodPid || afterPid !== beforeGoodPid || currentInfo.pid !== beforeGoodPid)
      throw Error(`OpenCode pid changed: before=${beforeGoodPid}, after=${afterPid}/${currentInfo.pid}`)
    console.log(`PASS [${options.oldLabel}] same OpenCode process across reload (pid before=${beforeGoodPid}, after=${afterPid})`)
  } catch (error) {
    await dumpDiagnostics(scenario, error)
    throw error
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup() } catch {}
    }
    rmSync(root, { recursive: true, force: true })
  }
}

async function dumpDiagnostics(scenario: Scenario, error: unknown) {
  const secrets = scenario.secrets
  console.error(`FAIL diagnostics: ${sanitize(errorMessage(error), scenario.root, secrets)}`)
  try {
    if (scenario.local) {
      console.error("--- local OpenCode log (tail) ---")
      console.error(sanitize(tail(scenario.local.output()), scenario.root, secrets))
      for (const dir of [scenario.locA, scenario.locB]) {
        try {
          const entries = await pluginEntries(scenario.local, dir, 2000)
          const broski = entries.find(entry => entry.id === "broski")
          console.error(`plugin ${sanitize(dir, scenario.root, secrets)}: ${sanitize(JSON.stringify(broski?.state ?? null), scenario.root, secrets)}`)
        } catch {}
      }
    }
    if (scenario.owner) {
      console.error("--- owner OpenCode log (tail) ---")
      console.error(sanitize(tail(scenario.owner.output()), scenario.root, secrets))
    }
    if (scenario.proxy) {
      console.error(`proxy: open=${scenario.proxy.state.openStreams} total=${scenario.proxy.state.totalStreams} pending=${scenario.proxy.state.pending}`)
    }
    if (scenario.localEnv) {
      const calls = readCalls(scenario.localEnv).slice(-80)
      console.error("--- CLI calls (tail) ---")
      console.error(sanitize(calls.map(call => `${call.label}\t${call.source}\t${call.ppid}\t${call.op}\t${call.id}`).join("\n"), scenario.root, secrets))
    }
  } catch {}
}

const main = Effect.gen(function*() {
  const archives = process.argv[2]
  if (!archives) throw Error("usage: bun plugin/monitor-takeover-proof.ts ARCHIVES_DIR")
  const version = execFileSync(opencode, ["--version"], { encoding: "utf8" }).trim()
  if (version !== "opencode v2.7.0" && version !== "2.7.0") throw Error(`Expected OpenCode 2.7.0, found ${version}`)
  const failures: string[] = []
  const run = (label: string, scenario: Parameters<typeof runScenario>[1]) =>
    Effect.tryPromise({
      try: () => runScenario(archives, scenario),
      catch: error => error instanceof Error ? error : Error(String(error)),
    }).pipe(Effect.catch(error => Effect.sync(() => {
      failures.push(label)
      console.error(`FAIL [${label}]: ${errorMessage(error)}`)
    })))
  for (const [key, label] of [["5a7dd2e", "5a7dd2e"], ["2bb028a", "2bb028a"], ["779a3ad", "779a3ad"]] as const) {
    console.log(`== ${label} -> broken -> new ==`)
    yield* run(label, { oldKey: key, oldLabel: label, newKey: "new", newLabel: "new", broken: true })
  }
  console.log("== 2bb028a -> main f3f4a8b negative control ==")
  yield* run("control", { oldKey: "2bb028a", oldLabel: "2bb028a", newKey: "f3f4a8b", newLabel: "f3f4a8b", negative: true })
  if (failures.length > 0) return yield* Effect.fail(new Error(`scenario failures: ${failures.join(", ")}`))
  console.log("PASS: monitor takeover proof completed")
})

Effect.runPromise(main).catch(error => {
  console.error(`FAIL: ${errorMessage(error)}`)
  process.exitCode = 1
})
