import { Service, type Endpoint } from "@opencode/client/service"
import { strict as assert } from "node:assert"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, hostname, networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import {
  createReadOnlyClient, observeRemote, RemoteReconciler, subscribeRemoteEvents,
  type RemoteBinding, type RemoteGrant, type RemoteObservation, type RemoteTransport,
} from "../remote"

const opencode = Bun.which("opencode")
const darwin = process.platform === "darwin" && Bun.which("sandbox-exec")
const isolatedLinux = process.platform === "linux" && process.getuid?.() !== 0 &&
  Object.keys(networkInterfaces()).join() === "lo" && process.env.BROSKI_LAB_NETNS === "1"
if (!opencode || !(darwin || isolatedLinux)) {
  console.error("Requires OpenCode 2.7.0 and macOS sandbox-exec or an isolated Linux lab with loopback only")
  process.exit(2)
}
const version = Buffer.from(Bun.spawnSync([opencode, "--version"]).stdout).toString("utf8").trim()
assert(version.includes("2.7.0"), `Expected OpenCode 2.7.0, found ${version}`)

const T = Date.now()
const blocked = (name: string) =>
  `touch ${name}.started; i=0; while test ! -f ${name}.release && test $i -lt 600; do sleep 0.05; i=$((i+1)); done; touch ${name}.done`

const provider = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 })
    const body = await req.json() as { messages: Array<{ role?: string }> }
    const messages = body.messages ?? []
    const hasTool = messages.some(message => message.role === "tool")
    const last = JSON.stringify(messages.at(-1))
    const args = !hasTool && last.includes("start-background-shell")
      ? { name: "shell", arguments: JSON.stringify({ command: blocked("remote-shell"), background: true }) }
      : undefined
    const delta = args
      ? { role: "assistant", tool_calls: [{ index: 0, id: "call_fixture_shell", type: "function", function: args }] }
      : { role: "assistant", content: "ok" }
    const reply = {
      id: "chatcmpl-remote-fixture", object: "chat.completion.chunk", created: 123, model: "dummy",
      choices: [{ index: 0, delta, finish_reason: args ? "tool_calls" : "stop" }],
    }
    return new Response(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    })
  },
})

const plugin = `export default {
  id: "remote-fixture",
  async setup(ctx) {
    await ctx.provider.transform(p => {
      p.update("fixture", v => {
        v.name = "fixture"
        v.activation = "enabled"
        v.package = "@opencode/ai/providers/openai-compatible"
        v.settings = { baseURL: "http://127.0.0.1:" + process.env.STUB + "/v1" }
      })
      p.models.update("fixture", "dummy", m => {
        m.name = "dummy"
        m.variants = ["default"].map(id => ({ id }))
      })
    })
    await ctx.session.hook("title", e => { e.result = "Fixture" })
    await ctx.session.hook("compaction", e => { e.result = { summary: "fixture-checkpoint" } })
    await ctx.session.hook("retry", e => { e.decision = { retry: false } })
    await ctx.session.hook("context", e => {
      if (e.model.providerID !== "fixture") throw Error("Unexpected provider")
    })
  },
}`

const waitFor = async (condition: () => boolean | Promise<boolean>, label: string) => {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return
    await Bun.sleep(25)
  }
  throw Error(`Timed out waiting for ${label}`)
}

type Running = {
  dir: string
  child: ReturnType<typeof Bun.spawn>
  endpoint: Endpoint
  api: (path: string, body?: object, method?: string) => Promise<any>
}

const services: Running[] = []
const directories: string[] = []
const startService = async (name: string, env: Record<string, string>): Promise<Running> => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `remote-fixture-${name}-`)))
  directories.push(dir)
  mkdirSync(`${dir}/config/opencode/plugins/remote-fixture`, { recursive: true })
  mkdirSync(`${dir}/other`, { recursive: true })
  writeFileSync(`${dir}/config/opencode/plugins/remote-fixture/index.js`, plugin)
  writeFileSync(`${dir}/config/opencode/opencode.json`, JSON.stringify({ model: "fixture/dummy" }))
  const localEnv = Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value.replaceAll("$DIR", dir)]))
  localEnv.HOME = dir
  localEnv.XDG_CONFIG_HOME = `${dir}/config`
  localEnv.XDG_DATA_HOME = `${dir}/data`
  localEnv.XDG_STATE_HOME = `${dir}/state`
  localEnv.XDG_CACHE_HOME = `${dir}/cache`
  localEnv.TMPDIR = dir
  localEnv.PATH = "/usr/bin:/bin"
  localEnv.STUB = String(provider.port)
  localEnv.OPENCODE_DISABLE_MODELS_FETCH = "1"
  localEnv.OPENCODE_DISABLE_AUTOUPDATE = "1"
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = socket.port!
  await socket.stop(true)
  const policy = `(version 1)(allow default)(deny network*)
    (allow network-inbound network-bind (local ip "localhost:${port}"))
    (allow network-outbound (remote ip "localhost:${port}") (remote ip "localhost:${localEnv.STUB}"))
    (deny file-read* (subpath (param "USER_HOME")))
    (deny file-write*)(allow file-write* (subpath (param "LAB")) (literal "/dev/null"))`
  const sandbox = darwin ? [
    "/usr/bin/sandbox-exec", "-D", `LAB=${dir}`, "-D", `USER_HOME=${homedir()}`, "-p", policy,
  ] : []
  const child = Bun.spawn([
    ...sandbox, opencode!, "serve", "--service", "--hostname", "127.0.0.1", "--port", String(port),
  ], { env: localEnv, cwd: dir, stdout: "ignore", stderr: "ignore" })
  const file = `${dir}/state/opencode/service.json`
  let endpoint: Endpoint | undefined
  await waitFor(async () => {
    const record = await Bun.file(file).json().catch(() => undefined)
    if (record?.pid !== child.pid || record?.url !== `http://127.0.0.1:${port}`) return false
    endpoint = await Service.discover({ file, version: "2.7.0" })
    return !!endpoint
  }, `${name} service registration`)
  const resolved = endpoint
  if (!resolved) throw Error(`${name} service discovery failed`)
  const api = async (path: string, body?: object, method = body ? "POST" : "GET") => {
    const response = await fetch(`${resolved.url}/api/${path}`, {
      method,
      headers: { ...Service.headers(resolved), "Content-Type": "application/json", "x-opencode-directory": dir },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000), redirect: "error",
    })
    assert(response.ok, `${method} ${path}: ${response.status}`)
    if (response.status === 204) return undefined
    const parsed = await response.json() as { data?: unknown }
    return parsed.data ?? parsed
  }
  const running: Running = { dir, child, endpoint: resolved, api }
  services.push(running)
  return running
}

const credentialFree = (endpoint: Endpoint): RemoteTransport => async (input, init) => {
  const headers = new Headers(init?.headers)
  for (const [key, value] of Object.entries(Service.headers(endpoint) ?? {})) headers.set(key, String(value))
  return fetch(input, { ...init, headers })
}

const turn = async (service: Running, id: string, text: string) => {
  await service.api(`session/${id}/prompt`, { text })
  await service.api(`experimental/session/${id}/wait`, {})
}

const createSession = async (service: Running, title: string) => {
  const created = await service.api("session", {
    title, model: { providerID: "fixture", id: "dummy" }, location: { directory: service.dir },
  }) as { id: string; projectID: string; time: { created: number }; location: { directory: string } }
  return created
}

const bind = (service: Running, info: { hostname: string; pid: number; version: string },
  session: { id: string; projectID: string; time: { created: number }; location: { directory: string } }): RemoteBinding => ({
  service: { origin: service.endpoint.url, hostname: info.hostname, pid: info.pid, version: info.version },
  session: {
    source: session.id, created: session.time.created, projectID: session.projectID, directory: session.location.directory,
  },
})

const grant = (source: string, since: number, identity?: string): RemoteGrant => ({
  source, revision: 1, generation: 0, since, ...(identity ? { identity } : {}),
})

const main = async () => {
  const env = { HOME: "", XDG_CONFIG_HOME: "", XDG_DATA_HOME: "", XDG_STATE_HOME: "", XDG_CACHE_HOME: "", TMPDIR: "" }
  const a = await startService("a", env)
  const b = await startService("b", env)
  const infoA = await a.api("info") as { version: string; pid: number; hostname: string }
  const infoB = await b.api("info") as { version: string; pid: number; hostname: string }
  assert.equal(infoA.version, "2.7.0")
  assert.equal(infoB.version, "2.7.0")
  assert.notEqual(infoA.pid, infoB.pid)

  const sessionA = await createSession(a, "Pending work")
  const sessionB = await createSession(b, "Active shell")
  const bindingA = bind(a, infoA, sessionA)
  const bindingB = bind(b, infoB, sessionB)
  const clientA = createReadOnlyClient({
    origin: a.endpoint.url, sessions: [sessionA.id], transport: credentialFree(a.endpoint),
  })
  const clientB = createReadOnlyClient({
    origin: b.endpoint.url, sessions: [sessionB.id], transport: credentialFree(b.endpoint),
  })

  // Service A: completed turn with pending input; idle execution is not complete.
  await turn(a, sessionA.id, "completed turn")
  const pending = await a.api(`session/${sessionA.id}/synthetic`, {
    text: "pending work", resume: false, delivery: "queue",
  }) as { id: string }
  const sinceA = Date.now() + 5
  const grantA = grant(sessionA.id, sinceA)
  const observedA = await observeRemote({ binding: bindingA, grant: grantA, client: clientA })
  assert.equal(observedA.coverage, "pending")
  assert.equal(observedA.execution, "idle")
  assert.equal(observedA.latest, "")
  assert.equal(observedA.action, "")
  assert(!JSON.stringify(observedA).includes("complete"))
  const activeA = await a.api("session/active") as Record<string, unknown>
  assert(!Object.hasOwn(activeA, sessionA.id))
  console.log("PASS: stock 2.7.0 completed turn with pending inbox is idle/pending, not complete")

  // Service B: idle execution with a real stock background shell job.
  await turn(b, sessionB.id, "start-background-shell")
  await waitFor(() => existsSync(`${b.dir}/remote-shell.started`), "background shell start")
  const jobsB = await b.api(`experimental/job?sessionID=${encodeURIComponent(sessionB.id)}`) as Array<{
    kind: string; status: string; sessionID: string; command?: string
  }>
  assert(jobsB.some(job => job.kind === "shell" && job.status === "running" && job.sessionID === sessionB.id))
  const activeB = await b.api("session/active") as Record<string, unknown>
  assert(!Object.hasOwn(activeB, sessionB.id))
  const sinceB = Date.now() + 5
  const grantB = grant(sessionB.id, sinceB)
  const observedB = await observeRemote({ binding: bindingB, grant: grantB, client: clientB })
  assert.equal(observedB.execution, "idle")
  assert.equal(observedB.coverage, "pending")
  assert(!JSON.stringify(observedB).includes("complete"))
  const identityB = observedB.identity
  assert(identityB.length > 0 && identityB.length <= 2048)
  console.log("PASS: stock 2.7.0 idle session with a running background shell is pending, not complete")

  // Stock /api/event is only a volatile hint; release the shell and reconcile.
  const abort = new AbortController()
  const iterator = subscribeRemoteEvents(clientB, abort.signal)[Symbol.asyncIterator]()
  const eventPromise = iterator.next()
  const updates: RemoteObservation[] = []
  const reconciler = new RemoteReconciler(async () => {
    updates.push(await observeRemote({
      binding: bindingB, grant: grant(sessionB.id, sinceB, identityB), client: clientB,
    }))
  }, [sessionB.id])
  writeFileSync(`${b.dir}/remote-shell.release`, "")
  const event = await Promise.race([
    eventPromise,
    Bun.sleep(4000).then(() => { throw Error("stock /api/event did not yield a matching signal") }),
  ])
  assert(event.done === false)
  assert.deepEqual(Object.keys(event.value).sort(), ["id", "sessionID", "type"])
  assert.equal(event.value.sessionID, sessionB.id)
  await reconciler.signal(event.value)
  await waitFor(async () => {
    const jobs = await b.api(`experimental/job?sessionID=${encodeURIComponent(sessionB.id)}`) as unknown[]
    const active = await b.api("session/active") as Record<string, unknown>
    return jobs.length === 0 && !Object.hasOwn(active, sessionB.id)
  }, "background shell completion")
  const afterShell = await observeRemote({
    binding: bindingB, grant: grant(sessionB.id, sinceB, identityB), client: clientB,
  })
  assert.equal(afterShell.execution, "idle")
  assert.equal(afterShell.coverage, "current")
  abort.abort()
  await iterator.return?.()
  console.log("PASS: stock 2.7.0 /api/event yielded a minimal hint; current metadata reconciled shell completion")

  // Disconnect/gap: a pending input arrives without a delivered event; reconnect reconciles it.
  const gapAbort = new AbortController()
  const gapEvents = subscribeRemoteEvents(clientB, gapAbort.signal)[Symbol.asyncIterator]()
  const opening = gapEvents.next().catch(() => undefined)
  await Bun.sleep(150) // open the stream, then disconnect before the mutation
  gapAbort.abort()
  await opening
  await b.api(`session/${sessionB.id}/synthetic`, { text: "gap pending", resume: false, delivery: "queue" })
  await reconciler.reconnect()
  const gapObserved = updates.at(-1)!
  assert.equal(gapObserved.execution, "idle")
  assert.equal(gapObserved.coverage, "pending")
  assert.equal(gapObserved.identity, identityB)
  console.log("PASS: stock 2.7.0 event gap missed the mutation; reconnect reconciled current metadata")

  // Denied and wrong-service identity fail closed without exposing data.
  const noAuth = createReadOnlyClient({ origin: b.endpoint.url, sessions: [sessionB.id], transport: fetch })
  const denied = await observeRemote({ binding: bindingB, grant: grant(sessionB.id, sinceB, identityB), client: noAuth })
  assert.deepEqual(
    { coverage: denied.coverage, execution: denied.execution, identity: denied.identity },
    { coverage: "unavailable", execution: "unknown", identity: "" },
  )
  const remappedBinding: RemoteBinding = {
    service: { ...bindingB.service, pid: infoA.pid }, session: bindingB.session,
  }
  const remapped = await observeRemote({
    binding: remappedBinding, grant: grant(sessionB.id, sinceB, identityB), client: clientB,
  })
  assert.equal(remapped.coverage, "unavailable")
  assert.equal(remapped.execution, "unknown")
  console.log("PASS: stock 2.7.0 denied auth and changed service identity fail closed")

  assert(observedA.identity !== observedB.identity)
  assert(observedA.deliveries.length === 0 && observedB.deliveries.length === 0)
  console.log(`PASS: remote observation fixture (${version})`)
}

try {
  await main()
} finally {
  for (const service of services) {
    writeFileSync(`${service.dir}/remote-shell.release`, "")
    if (service.child.exitCode === null) service.child.kill("SIGKILL")
    await service.child.exited.catch(() => {})
  }
  await provider.stop(true)
  for (const dir of directories) rmSync(dir, { recursive: true, force: true })
}
