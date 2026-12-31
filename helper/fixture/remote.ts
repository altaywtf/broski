import { Service, type Endpoint } from "@opencode/client/service"
import { Database } from "bun:sqlite"
import { strict as assert } from "node:assert"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, hostname, networkInterfaces, tmpdir } from "node:os"
import { join } from "node:path"
import {
  createReadOnlyClient, observeRemote, RemoteReconciler, subscribeRemoteEvents,
  type RemoteBinding, type RemoteGrant, type RemoteObservation, type RemoteSignal, type RemoteTransport,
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

let finishHold: { wait: Promise<void>; release: () => void; started: () => void } | undefined
const armFinishHold = () => {
  let markStarted!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve })
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  finishHold = { wait, release, started: markStarted }
  return { started, release: () => release() }
}
let callSerial = 0
let finishStage = 0

const provider = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 })
    const body = await req.json() as { messages: Array<{ role?: string }> }
    const messages = body.messages ?? []
    const hasTool = messages.some(message => message.role === "tool")
    const last = JSON.stringify(messages.at(-1))
    const finish = !hasTool && last.includes("finish-independent-turn")
    if (finish) finishStage = 0
    if (finish && finishHold) {
      const held = finishHold
      finishHold = undefined
      held.started()
      await held.wait
    }
    let args: { name: string; arguments: string } | undefined
    if (!hasTool && last.includes("start-background-shell")) {
      args = { name: "shell", arguments: JSON.stringify({ command: blocked("remote-shell"), background: true }) }
    } else if (finish) {
      finishStage = 1
      args = { name: "shell", arguments: JSON.stringify({ command: "true" }) }
    } else if (finishStage === 1 && hasTool) {
      finishStage = 2
      args = { name: "shell", arguments: JSON.stringify({ command: "touch independent-finished" }) }
    } else {
      finishStage = 0
    }
    const delta = args
      ? { role: "assistant", tool_calls: [{ index: 0, id: `call_fixture_${++callSerial}`, type: "function", function: args }] }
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
  for (let i = 0; i < 240; i++) {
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

const recording = (endpoint: Endpoint, requests: string[]): RemoteTransport => {
  const base = credentialFree(endpoint)
  return async (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const url = new URL(raw)
    requests.push(`${url.pathname}${url.search}`)
    return base(input, init)
  }
}

const turn = async (service: Running, id: string, text: string) => {
  await service.api(`session/${id}/prompt`, { text })
  await service.api(`experimental/session/${id}/wait`, {})
}

const createSession = async (service: Running, title: string, options?: { id?: string; directory?: string }) => {
  const created = await service.api("session", {
    ...(options?.id ? { id: options.id } : {}),
    title, model: { providerID: "fixture", id: "dummy" }, location: { directory: options?.directory ?? service.dir },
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

type EvidenceRow = {
  action: string
  source: string
  revision: number
  generation: number
  identity: string
  coverage: string
  execution: string
  recorded: number
  receipt: string | null
}

const openEvidence = (file: string) => {
  const db = new Database(file)
  db.run("PRAGMA busy_timeout=2000")
  db.run(`CREATE TABLE IF NOT EXISTS remote_evidence(
    action TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    revision INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    identity TEXT NOT NULL,
    coverage TEXT NOT NULL,
    execution TEXT NOT NULL,
    recorded INTEGER NOT NULL,
    receipt TEXT
  ) STRICT`)
  return db
}

const evidenceRows = (db: Database) =>
  db.query("SELECT action,source,revision,generation,identity,coverage,execution,recorded,receipt FROM remote_evidence ORDER BY action").all() as EvidenceRow[]

const fakePermission = (allowed: ReadonlySet<string>) => ({
  assert: async (request: { sessionID: string; action: string; resources: string[] }) => {
    assert.equal(request.action, "fixture_remote_observation")
    assert(allowed.has(request.sessionID), "fixture recipient is not allowed")
    assert.equal(request.resources.length, 1)
    assert(/^msg_[a-zA-Z0-9_-]+$/.test(request.resources[0]!))
  },
})

// Fixture-only durable evidence and fake recipient. No production permission,
// notification policy, credential or plugin path is exercised here.
const deliverEvidence = async (input: {
  observation: RemoteObservation
  db: Database
  assistant: Running
  assistantSession: string
  permission: ReturnType<typeof fakePermission>
}) => {
  const { observation, db, assistant, assistantSession, permission } = input
  if (observation.coverage !== "current" || observation.execution !== "idle" || !observation.action ||
      observation.latest || observation.cancel || !observation.identity) return false
  const recorded = db.query(`INSERT INTO remote_evidence(action,source,revision,generation,identity,coverage,execution,recorded)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(action) DO NOTHING RETURNING action`).get(
    observation.action, observation.source, observation.revision, observation.generation,
    observation.identity, observation.coverage, observation.execution, Date.now(),
  ) as { action?: string } | null
  if (!recorded?.action) return false
  await permission.assert({
    sessionID: assistantSession, action: "fixture_remote_observation", resources: [observation.action],
  })
  const receipt = await assistant.api(`session/${assistantSession}/synthetic`, {
    text: `Automated Broski remote observation: project #${observation.revision} · action ${observation.action}. Check the active snapshot. This is not owner input.`,
    description: `Project #${observation.revision} · observation`,
    delivery: "queue", resume: false,
  }) as { id?: string }
  assert(receipt?.id && receipt.id.startsWith("msg_"), "fixture synthetic receipt missing")
  db.query("UPDATE remote_evidence SET receipt=? WHERE action=?").run(receipt.id, observation.action)
  return true
}

const assertAssistantIdle = async (assistant: Running, sessionID: string) => {
  const active = await assistant.api("session/active") as Record<string, unknown>
  assert(!Object.hasOwn(active, sessionID), "foreground turn active in test assistant")
  const users = await assistant.api(`session/${sessionID}/message?type=user`) as unknown[]
  assert.equal(users.length, 0, "unexpected user prompt in test assistant")
}

const main = async () => {
  const env = { HOME: "", XDG_CONFIG_HOME: "", XDG_DATA_HOME: "", XDG_STATE_HOME: "", XDG_CACHE_HOME: "", TMPDIR: "" }
  const a = await startService("a", env)
  const b = await startService("b", env)
  const assistant = await startService("assistant", env)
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

  // Isolated complete journey: independent service finishes while the test
  // assistant has no foreground turn; evidence is recorded and queued once.
  const home = await createSession(assistant, "Test assistant")
  await assertAssistantIdle(assistant, home.id)
  const sessionMain = await createSession(a, "Independent completion")
  const bindingMain = bind(a, infoA, sessionMain)
  const requestsMain: string[] = []
  const clientMain = createReadOnlyClient({
    origin: a.endpoint.url, sessions: [sessionMain.id], transport: recording(a.endpoint, requestsMain),
  })
  const heldMain = armFinishHold()
  await a.api(`session/${sessionMain.id}/prompt`, { text: "finish-independent-turn" })
  await Promise.race([
    heldMain.started,
    Bun.sleep(8000).then(() => { throw Error("independent turn did not reach provider") }),
  ])
  const sinceMain = Date.now()
  const preMain = await observeRemote({
    binding: bindingMain, grant: grant(sessionMain.id, sinceMain), client: clientMain,
  })
  assert.equal(preMain.execution, "running")
  assert(preMain.identity.length > 0)
  const identityMain = preMain.identity
  const grantMain = grant(sessionMain.id, sinceMain, identityMain)

  const labDir = realpathSync(mkdtempSync(join(tmpdir(), "remote-fixture-evidence-")))
  directories.push(labDir)
  const evidenceFile = `${labDir}/evidence.db`
  let evidence = openEvidence(evidenceFile)
  const delivered: string[] = []
  let latestMain: RemoteObservation | undefined
  const mainReconciler = new RemoteReconciler(async () => {
    const update = await observeRemote({ binding: bindingMain, grant: grantMain, client: clientMain })

    latestMain = update
    if (await deliverEvidence({
      observation: update, db: evidence, assistant, assistantSession: home.id,
      permission: fakePermission(new Set([home.id])),
    })) delivered.push(update.action)
  }, [sessionMain.id])
  const mainAbort = new AbortController()
  const mainEvents: RemoteSignal[] = []
  let mainEventError: unknown
  const consume = (async () => {
    try {
      for await (const event of subscribeRemoteEvents(clientMain, mainAbort.signal)) {
        if (event.sessionID !== sessionMain.id) continue
        mainEvents.push(event)
        await mainReconciler.signal(event)
      }
    } catch (error) {
      if (!mainAbort.signal.aborted) mainEventError = error
    }
  })()
  try {
    await waitFor(() => requestsMain.some(path => path.startsWith("/api/event")), "assistant-side event stream")
    await assertAssistantIdle(assistant, home.id)
    heldMain.release()
    await waitFor(() => delivered.length === 1, "event-driven evidence delivery")
    await waitFor(() => mainEvents.some(event => event.sessionID === sessionMain.id), "assistant-side event hint")
    await waitFor(() => evidenceRows(evidence).some(row => row.receipt), "durable fixture evidence")
    assert.equal(mainEventError, undefined)
    assert(mainEvents.every(event => Object.keys(event).every(key => ["id", "type", "sessionID"].includes(key))))
    assert(mainEvents.every(event => !JSON.stringify(event).includes("finish-independent-turn")))
    mainAbort.abort()
    await consume
    await mainReconciler.reconnect()

    const update = latestMain!
    assert.equal(update.execution, "idle")
    assert.equal(update.coverage, "current")
    assert.equal(update.latest, "")
    assert.equal(update.cancel, "")
    assert(update.action.startsWith("msg_"))
    assert(!JSON.stringify(update).includes("complete"))

    const rows = evidenceRows(evidence)
    assert.equal(rows.length, 1)
    assert.deepEqual(Object.keys(rows[0]!).sort(), [
      "action", "coverage", "execution", "generation", "identity", "receipt", "recorded", "revision", "source",
    ])
    assert.equal(rows[0]!.action, update.action)
    assert.equal(rows[0]!.identity, identityMain)
    assert.equal(rows[0]!.source, sessionMain.id)
    assert.equal(rows[0]!.coverage, "current")
    assert.equal(rows[0]!.execution, "idle")
    const firstReceipt = rows[0]!.receipt!
    const inbox = await assistant.api(`session/${home.id}/inbox`) as Array<{
      id: string; type?: string; sessionID?: string
    }>
    assert.equal(inbox.length, 1)
    assert.equal(inbox[0]!.id, firstReceipt)
    assert.equal(inbox[0]!.type, "synthetic")
    assert.equal(inbox[0]!.sessionID, home.id)
    const inboxText = JSON.stringify(inbox)
    assert(inboxText.includes(`project #${update.revision}`))
    assert(inboxText.includes(update.action))
    assert(inboxText.includes("This is not owner input."))
    assert(!inboxText.includes("finish-independent-turn"))
    assert.equal((await assistant.api(`session/${home.id}/message?type=synthetic`) as unknown[]).length, 0)
    await assertAssistantIdle(assistant, home.id)

    // Reopen the SQLite file to verify the evidence is durable.
    evidence.close()
    evidence = openEvidence(evidenceFile)
    assert.deepEqual(evidenceRows(evidence), rows)

    // Duplicate event and repeated reconnect do not record or deliver again.
    const firstEvent = mainEvents.find(event => event.sessionID === sessionMain.id)!
    await mainReconciler.signal(firstEvent)
    await mainReconciler.reconnect()
    await mainReconciler.reconnect()
    assert.equal(evidenceRows(evidence).length, 1)
    assert.equal(delivered.length, 1)
    assert.equal((await assistant.api(`session/${home.id}/inbox`) as unknown[]).length, 1)

    // A pending mutation seen only through reconnect remains pending and silent.
    const gapPending = await a.api(`session/${sessionMain.id}/synthetic`, {
      text: "gap pending", resume: false, delivery: "queue",
    }) as { id: string }
    await mainReconciler.reconnect()
    assert.equal(latestMain?.coverage, "pending")
    assert.equal(latestMain?.execution, "idle")
    assert.equal(evidenceRows(evidence).length, 1)
    assert.equal((await assistant.api(`session/${home.id}/inbox`) as unknown[]).length, 1)
    await a.api(`session/${sessionMain.id}/inbox/${gapPending.id}`, undefined, "DELETE")
    await mainReconciler.reconnect()
    assert.equal(latestMain?.coverage, "current")
    assert.equal(evidenceRows(evidence).length, 1)
    assert.equal((await assistant.api(`session/${home.id}/inbox`) as unknown[]).length, 1)
    console.log("PASS: stock 2.7.0 independent finish reached idle assistant; evidence and native inbox exactly once across duplicate/reconnect/pending negatives")
  } finally {
    mainAbort.abort()
    await consume.catch(() => {})
  }

  // Reconnect after a missed completion: no event stream was open when it finished.
  const gapHome = await createSession(assistant, "Gap assistant")
  await assertAssistantIdle(assistant, gapHome.id)
  const sessionGap = await createSession(a, "Missed completion")
  const bindingGap = bind(a, infoA, sessionGap)
  const requestsGap: string[] = []
  const clientGap = createReadOnlyClient({
    origin: a.endpoint.url, sessions: [sessionGap.id], transport: recording(a.endpoint, requestsGap),
  })
  const heldGap = armFinishHold()
  await a.api(`session/${sessionGap.id}/prompt`, { text: "finish-independent-turn" })
  await Promise.race([
    heldGap.started,
    Bun.sleep(8000).then(() => { throw Error("gap turn did not reach provider") }),
  ])
  const sinceGap = Date.now()
  const preGap = await observeRemote({
    binding: bindingGap, grant: grant(sessionGap.id, sinceGap), client: clientGap,
  })
  assert.equal(preGap.execution, "running")
  assert(preGap.identity.length > 0)
  const grantGap = grant(sessionGap.id, sinceGap, preGap.identity)
  let latestGap: RemoteObservation | undefined
  const gapReconciler = new RemoteReconciler(async () => {
    const update = await observeRemote({ binding: bindingGap, grant: grantGap, client: clientGap })
    latestGap = update
    await deliverEvidence({
      observation: update, db: evidence, assistant, assistantSession: gapHome.id,
      permission: fakePermission(new Set([gapHome.id])),
    })
  }, [sessionGap.id])
  heldGap.release()
  await a.api(`experimental/session/${sessionGap.id}/wait`, {})
  assert(!requestsGap.some(path => path.startsWith("/api/event")))
  await gapReconciler.reconnect()
  const gapUpdate = latestGap!
  assert.equal(gapUpdate.execution, "idle")
  assert.equal(gapUpdate.coverage, "current")
  assert.equal(gapUpdate.latest, "")
  assert(gapUpdate.action.startsWith("msg_"))
  assert.notEqual(gapUpdate.action, latestMain?.action)
  await gapReconciler.reconnect()
  assert.equal(evidenceRows(evidence).length, 2)
  assert.equal((await assistant.api(`session/${gapHome.id}/inbox`) as unknown[]).length, 1)
  assert.equal((await assistant.api(`session/${home.id}/inbox`) as unknown[]).length, 1)
  await assertAssistantIdle(assistant, gapHome.id)
  const gapInbox = await assistant.api(`session/${gapHome.id}/inbox`) as Array<{ id: string }>
  const gapRows = evidenceRows(evidence)
  assert.equal(gapRows.find(row => row.action === gapUpdate.action)?.receipt, gapInbox[0]!.id)
  console.log("PASS: stock 2.7.0 missed completion event reconciled on reconnect and reached native inbox once")

  // A same-ID copy on another service fails closed before evidence or inbox.
  const copy = await createSession(b, "Wrong service copy", { id: sessionMain.id, directory: a.dir })
  assert.equal(copy.id, sessionMain.id)
  const copyBinding = bind(b, infoB, copy)
  const copyRequests: string[] = []
  const copyClient = createReadOnlyClient({
    origin: b.endpoint.url, sessions: [sessionMain.id], transport: recording(b.endpoint, copyRequests),
  })
  const copyObserved = await observeRemote({
    binding: copyBinding, grant: { ...grantMain, identity: identityMain }, client: copyClient,
  })
  assert.equal(copyObserved.coverage, "unavailable")
  assert.equal(copyObserved.execution, "unknown")
  assert.equal(copyObserved.identity, "")
  assert.equal(copyObserved.action, "")
  assert(copyRequests.length > 0 && copyRequests.every(path =>
    path === "/api/info" || path === `/api/session/${sessionMain.id}`))
  assert.equal(evidenceRows(evidence).length, 2)
  assert.equal((await assistant.api(`session/${home.id}/inbox`) as unknown[]).length, 1)
  assert.equal((await assistant.api(`session/${gapHome.id}/inbox`) as unknown[]).length, 1)
  console.log("PASS: stock 2.7.0 same-ID copy on another service failed closed before evidence or inbox")

  // Reopen once more to verify both durable records survived.
  evidence.close()
  evidence = openEvidence(evidenceFile)
  assert.equal(evidenceRows(evidence).length, 2)
  evidence.close()

  console.log(`PASS: remote observation fixture (${version})`)
}

try {
  await main()
} finally {
  finishHold?.release()
  for (const service of services) {
    writeFileSync(`${service.dir}/remote-shell.release`, "")
    if (service.child.exitCode === null) service.child.kill("SIGKILL")
    await service.child.exited.catch(() => {})
  }
  await provider.stop(true)
  for (const dir of directories) rmSync(dir, { recursive: true, force: true })
}
