import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Service } from "@opencode/client/service"
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { errorReason, refusalMessage, run as runCommand, send, type RefusalReason } from "./projects"
import { reconcileServices } from "./service"

const T = 1_900_000_000_000
const HOME = "ses_fixture_home"
const TARGET = "ses_fixture_target"
const REMOTE = "ses_fixture_remote"
const CALL = "msg_fixture"
const ENV = ["HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME"] as const
type Json = Record<string, unknown>
type Call = { op: string; id: string; input?: unknown }
type State = {
  scenario: Json
  inbox: unknown
  jobs: Json[]
  userMessages: Json[]
  assistantId: string
  history?: Json[]
  sessions: Record<string, Json | "missing">
  remoteInbox: unknown
  remoteJobs: Json[]
  remoteUserMessages: Json[]
  remoteSessions: Record<string, Json | "missing">
  remoteSynthetics: Json[]
}

const localIdentity = JSON.stringify(["local", "fixture-local", T, "prj_target", "/synthetic/project"])
const localSources = (extra: Json = {}) => [{
  source: TARGET, revision: 1, since: T - 1000, generation: 0, identity: localIdentity,
  task: "Target task", title: "Target", acknowledged: null, pending: 0, follow: 0, ...extra,
}]
const localRoute = (extra: Json = {}) => ({
  home: HOME, source: TARGET, revision: 1, since: T - 1000, generation: 0, identity: localIdentity,
  task: "Target task", title: "Target", acknowledged: null, handoff: null, ...extra,
})

const fakeCli = `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const home = process.env.HOME
const read = name => JSON.parse(readFileSync(join(home, name), "utf8"))
const log = entry => appendFileSync(join(home, "calls.log"), JSON.stringify(entry) + "\\n")
const fail = reason => { if (reason) process.stderr.write("broski-reason: " + reason + "\\n"); process.exit(2) }
const [op, id] = process.argv.slice(2)
const scenario = read("scenario.json")
if (op === "--sources") {
  log({ op, id })
  if (scenario.sourcesFailure) fail(scenario.sourcesFailure)
  process.stdout.write(readFileSync(join(home, "sources.json")))
} else if (op === "--route") {
  log({ op, id })
  if (scenario.routeFailure) fail(scenario.routeFailure)
  if (scenario.sourcesAfterRoute) writeFileSync(join(home, "sources.json"), JSON.stringify(scenario.sourcesAfterRoute))
  process.stdout.write(readFileSync(join(home, "route.json")))
} else if (op === "--notice") {
  const input = JSON.parse(await Bun.stdin.text())
  log({ op, id, input })
  const mode = scenario.noticeFailure
  if (scenario.noticeDelay) await Bun.sleep(scenario.noticeDelay)
  if (mode === "legacy") { process.stdout.write("Duplicate, stale or unavailable.\\n"); process.exit(2) }
  if (mode) fail(mode)
  process.stdout.write("saved\\n")
} else if (op === "--handoff-remote") {
  const input = JSON.parse(await Bun.stdin.text())
  log({ op, id, input })
  const mode = scenario.handoffFailure
  if (scenario.handoffDelay) await Bun.sleep(scenario.handoffDelay)
  if (mode === "legacy") { process.stdout.write("Remote handoff not authorized, used, held or unavailable.\\n"); process.exit(2) }
  if (mode) fail(mode)
  process.stdout.write(JSON.stringify({ revision: input.revision, assignment: input.assignment }))
} else if (op === "--admitted") {
  const input = JSON.parse(await Bun.stdin.text())
  log({ op, id, input })
  process.stdout.write("accepted\\n")
} else if (op === "--reported") {
  const input = JSON.parse(await Bun.stdin.text())
  log({ op, id, input })
  process.stdout.write(scenario.reported ?? "none")
} else {
  process.exit(2)
}
`

let cleanup: (() => void) | undefined
const reset = () => { cleanup?.(); cleanup = undefined }
afterEach(reset)

async function harness(options: { local?: boolean; remote?: boolean; connectRemote?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "broski-refusal-"))
  const previous = Object.fromEntries(ENV.map(key => [key, process.env[key]])) as Record<typeof ENV[number], string | undefined>
  let localServer: ReturnType<typeof Bun.serve> | undefined
  let remoteServer: ReturnType<typeof Bun.serve> | undefined
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const close = () => {
    reconcileServices(new Map(), () => {})
    for (const stream of streams) try { stream.close() } catch {}
    streams.clear()
    localServer?.stop(true)
    remoteServer?.stop(true)
    for (const key of ENV) {
      const value = previous[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  }
  try {
    const home = join(root, "home"), data = join(root, "data"), stateDir = join(root, "state")
    const config = join(root, "config"), owner = join(root, "owner")
    for (const dir of [home, join(data, "broski"), join(stateDir, "opencode"), config, owner]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    Object.assign(process.env, { HOME: home, XDG_DATA_HOME: data, XDG_STATE_HOME: stateDir, XDG_CONFIG_HOME: config })
    const localAuth = `Basic ${Buffer.from("opencode:fixture-local-secret").toString("base64")}`
    const remoteAuth = `Basic ${Buffer.from("opencode:fixture-remote-secret").toString("base64")}`
    const json = (value: unknown, status = 200) => Response.json(value, { status })
    const session = (id: string, projectID: string, directory: string) => ({
      data: { id, projectID, location: { directory }, time: { created: T } },
    })
    const state: State = {
      scenario: {},
      inbox: [], jobs: [], userMessages: [], assistantId: CALL, sessions: {},
      remoteInbox: [], remoteJobs: [], remoteUserMessages: [], remoteSessions: {}, remoteSynthetics: [],
    }
    const counts = new Map<string, number>()
    let remoteReads = 0
    const handler = (local: boolean) => async (req: Request) => {
      const url = new URL(req.url)
      if (req.headers.get("authorization") !== (local ? localAuth : remoteAuth)) return json({ _tag: "Unauthorized" }, 401)
      if (!local && url.pathname !== "/api/event") {
        remoteReads++
        const match = /^\/api\/session\/(ses_[^/]+)/.exec(url.pathname)
        if (match) counts.set(match[1]!, (counts.get(match[1]!) ?? 0) + 1)
      }
      if (url.pathname === "/api/info") return json({
        version: "2.7.0", pid: local ? process.pid : process.pid + 1000,
        hostname: local ? "fixture-local" : "fixture-owner",
        urls: [`http://127.0.0.1:${local ? localServer?.port : remoteServer?.port}`], paths: { tmp: "/tmp" },
      })
      if (!local && url.pathname === "/api/event") {
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const stream = new ReadableStream<Uint8Array>({
          start(value) {
            controller = value
            streams.add(value)
            value.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`))
          },
          cancel() { streams.delete(controller) },
        })
        req.signal.addEventListener("abort", () => streams.delete(controller), { once: true })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (url.pathname === "/api/session/active") return json({ data: {} })
      if (!local && req.method === "POST" && url.pathname === `/api/session/${REMOTE}/synthetic`) {
        const body = await req.json() as Json
        state.remoteSynthetics.push(body)
        return json({ data: {
          id: body.id, sessionID: REMOTE, time: { created: T }, type: "synthetic",
          payload: { text: body.text }, delivery: "steer",
        } })
      }
      if (!local && req.method !== "GET") return json({ _tag: "MethodNotAllowed" }, 405)
      const sessionMatch = /^\/api\/session\/(ses_[^/]+)$/.exec(url.pathname)
      if (sessionMatch) {
        const id = sessionMatch[1]!
        const override = local ? state.sessions[id] : state.remoteSessions[id]
        if (override === "missing") return json({ _tag: "NotFound" }, 404)
        if (override) return json({ data: override })
        if (local && id === HOME) return json(session(HOME, "prj_home", "/synthetic/home"))
        if (local && id === TARGET) return json(session(TARGET, "prj_target", "/synthetic/project"))
        if (!local && id === REMOTE) return json(session(REMOTE, "prj_remote", "/synthetic/remote"))
        return json({ _tag: "NotFound" }, 404)
      }
      const inboxMatch = /^\/api\/session\/(ses_[^/]+)\/inbox$/.exec(url.pathname)
      if (inboxMatch) return json({ data: local ? state.inbox : state.remoteInbox })
      const messageMatch = /^\/api\/session\/(ses_[^/]+)\/message$/.exec(url.pathname)
      if (messageMatch) {
        const type = url.searchParams.get("type")
        if (type === "assistant" && url.searchParams.get("limit") === "1" && url.searchParams.get("order") === "desc") {
          return json({ data: [{ id: state.assistantId, type: "assistant", time: { created: T } }], cursor: {} })
        }
        if (type === "user") return json({ data: local ? state.userMessages : state.remoteUserMessages, cursor: {} })
        if (!type && url.searchParams.get("limit") === "50" && url.searchParams.get("order") === "desc") {
          return json({ data: state.history ?? [
            { id: state.assistantId, type: "assistant", time: { created: T } },
            { id: "msg_old_user", type: "user", text: "go", time: { created: T - 1000 } },
          ], cursor: {} })
        }
        return json({ data: [], cursor: {} })
      }
      if (url.pathname === "/api/experimental/job") return json({ data: local ? state.jobs : state.remoteJobs })
      return json({ _tag: "NotFound" }, 404)
    }
    if (options.local !== false) localServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler(true) })
    if (options.remote) remoteServer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler(false) })
    const serviceFile = (id: string, pid: number, port: number, password: string) =>
      JSON.stringify({ id, pid, url: `http://127.0.0.1:${port}`, version: "2.7.0", password })
    if (localServer) {
      writeFileSync(join(stateDir, "opencode", "service.json"),
        serviceFile("fixture-local", process.pid, localServer.port!, "fixture-local-secret"), { mode: 0o600 })
    }
    const ownerFile = join(owner, "service.json")
    if (remoteServer) {
      writeFileSync(ownerFile, serviceFile("fixture-owner", process.pid + 1000, remoteServer.port!, "fixture-remote-secret"), { mode: 0o600 })
    }
    const write = (name: string, value: unknown) => writeFileSync(join(home, name), JSON.stringify(value))
    const setSources = (value: Json[]) => write("sources.json", value)
    const setRoute = (value: Json | null) => write("route.json", value)
    const setScenario = (patch: Json) => { state.scenario = { ...state.scenario, ...patch }; write("scenario.json", state.scenario) }
    setSources(localSources())
    setRoute(localRoute())
    write("scenario.json", {})
    const exe = join(root, "broski-fixture")
    writeFileSync(exe, fakeCli, { mode: 0o755 })
    const calls = (): Call[] => {
      try {
        return readFileSync(join(home, "calls.log"), "utf8").split("\n").filter(Boolean)
          .map(line => JSON.parse(line) as Call)
      } catch { return [] }
    }
    const ownerStat = lstatSync(owner)
    const remoteIdentity = JSON.stringify([`${ownerStat.dev}:${ownerStat.ino}`, "fixture-owner", T, "prj_remote", "/synthetic/remote"])
    const remoteSources = (extra: Json = {}) => [{
      source: REMOTE, revision: 1, since: T - 1000, generation: 0, identity: remoteIdentity,
      owner: JSON.stringify({ file: ownerFile, host: "fixture-owner", created: String(T),
        directory: "/synthetic/remote", label: "owner" }),
      task: "Remote task", title: "Remote", acknowledged: null, pending: 0, follow: 0, remote_handoff: "", ...extra,
    }]
    const reconnect = async (changed = () => {}) => {
      const endpoint = await Service.discover({ file: ownerFile })
      if (!endpoint) throw Error("Fixture remote service unavailable")
      reconcileServices(new Map([[endpoint.url, { profile: "", roots: new Set([REMOTE]), endpoint }]]), changed)
    }
    if (options.remote && options.connectRemote !== false) {
      const connected = Promise.withResolvers<void>()
      let changed = 0
      await reconnect(() => { if (++changed >= 2) connected.resolve() })
      await Promise.race([
        connected.promise,
        Bun.sleep(2000).then(() => { throw Error("Fixture remote did not connect") }),
      ])
    }
    cleanup = close
    return {
      exe, state, calls, setSources, setRoute, setScenario, remoteSources, remoteIdentity,
      ownerFile, localPort: localServer?.port ?? 0,
      defaultConversation: options.remote ? REMOTE : TARGET,
      reconnect,
      reads: () => remoteReads,
      resetReads: () => { remoteReads = 0; counts.clear() },
      stopRemote: () => { remoteServer?.stop(true); remoteServer = undefined },
    }
  } catch (error) {
    close()
    throw error
  }
}

type Harness = Awaited<ReturnType<typeof harness>>

async function run(h: Harness, options: {
  action?: { conversation: string } | { kind: "milestone" | "blocker" | "decision" | "critical"; topic?: string }
  onPermission?: () => Promise<void> | void
  deny?: boolean
  messageID?: string
} = {}) {
  const permissions: Json[] = []
  const synthetics: Json[] = []
  const messageID = options.messageID ?? CALL
  const ctx = {
    permission: {
      assert: async (request: Json) => {
        permissions.push(request)
        if (options.deny) throw Error("Denied")
        await options.onPermission?.()
      },
    },
    session: {
      synthetic: async (input: Json) => {
        synthetics.push(input)
        return { type: "synthetic", sessionID: input.sessionID, id: input.id ?? "msg_local_synth",
          payload: { text: input.text } }
      },
    },
  }
  const call = { sessionID: HOME, agent: "build", messageID, id: "call_fixture",
    signal: new AbortController().signal }
  const result = await send(h.exe, ctx as never, call as never,
    (options.action ?? { conversation: h.defaultConversation }) as never)
  return { result: { ...result, content: result.content ?? "" }, permissions, synthetics }
}

const expectRefusal = (content: string, name: string, fragment: string) => {
  expect(content).toContain(name)
  expect(content.toLowerCase()).toContain(fragment.toLowerCase())
  expect(content).toContain("Do not dispatch a worker.")
  expect(content).not.toMatch(/\/synthetic|fixture-|ses_|msg_/)
}

describe("refusal wording", () => {
  const reasons: RefusalReason[] = [
    "inbox", "background", "pending", "review", "cancelled", "completed", "archived", "moved", "changed",
    "untracked", "retracked", "paused", "already-reserved", "already-admitted", "reservation-unknown",
    "service-unavailable", "history-unreadable", "history-incomplete", "clock",
    "store-busy", "store-unreadable", "invalid-data", "store-changed", "store-generic",
    "assistant-unavailable", "stale-step", "remote-target", "remote-registration",
    "remote-same-service", "remote-unverified", "remote-changed", "timeout", "aborted",
  ]
  test("each reason is short, names the conversation only, says nothing was sent and keeps worker guidance", () => {
    for (const reason of reasons) {
      const text = refusalMessage(reason, "Nightly build")
      expect(text.startsWith("Broski:")).toBe(true)
      expect(text).toContain("Do not dispatch a worker.")
      expect(text.toLowerCase()).toMatch(/no (handoff|message) was sent|was not sent/)
      expect(text).not.toMatch(/[0-9]|\/|fixture-|hostname|Error|ses_|msg_/)
      expect(text.length).toBeLessThan(240)
    }
    expect(refusalMessage("store-busy", "Nightly build")).toContain("owner can ask again later")
    expect(refusalMessage("store-busy", "Nightly build")).not.toContain("Wait for it to finish")
  })
})

describe("local refusal reasons", () => {
  const cases: { name: string; fragment: string; setup: (h: Harness) => void }[] = [
    { name: "inbox", fragment: "waiting in its inbox", setup: h => { h.state.inbox = [{ id: "msg_inbox" }] } },
    { name: "background", fragment: "background job is running", setup: h => { h.state.jobs = [{ sessionID: TARGET }] } },
    { name: "pending", fragment: "pending inbox input or background work", setup: h => {
      h.state.inbox = [{ id: "msg_inbox" }]
      h.state.jobs = [{ sessionID: TARGET }]
    } },
    { name: "review", fragment: "has newer input", setup: h => {
      h.state.userMessages = [{ id: "msg_review", type: "user", text: "look", time: { created: T + 1 } }]
    } },
    { name: "cancelled", fragment: "was cancelled", setup: h => {
      h.state.userMessages = [{ id: "msg_cancel", type: "user", text: "broski: cancel", time: { created: T + 1 } }]
    } },
    { name: "archived", fragment: "is archived", setup: h => {
      h.state.sessions[TARGET] = { id: TARGET, projectID: "prj_target",
        location: { directory: "/synthetic/project" }, time: { created: T, archived: T + 1 } }
    } },
    { name: "moved", fragment: "moved to another directory", setup: h => {
      h.state.sessions[TARGET] = { id: TARGET, projectID: "prj_target",
        location: { directory: "/synthetic/moved" }, time: { created: T } }
    } },
    { name: "changed", fragment: "changed or was replaced", setup: h => {
      h.state.sessions[TARGET] = { id: TARGET, projectID: "prj_other",
        location: { directory: "/synthetic/project" }, time: { created: T } }
    } },
    { name: "history unreadable", fragment: "could not be read", setup: h => { h.state.inbox = "malformed" } },
    { name: "history incomplete", fragment: "history for Target is incomplete", setup: h => {
      h.setSources(localSources({ acknowledged: "msg_ack" }))
      h.setRoute(localRoute({ acknowledged: "msg_ack" }))
    } },
    { name: "assistant unavailable", fragment: "adopted assistant session is unavailable", setup: h => {
      h.state.sessions[HOME] = { id: HOME, projectID: "prj_home",
        location: { directory: "/synthetic/home" }, time: { created: T, archived: T + 1 } }
    } },
  ]
  for (const item of cases) {
    test(`early check refuses ${item.name} before permission`, async () => {
      const h = await harness()
      item.setup(h)
      const { result, permissions, synthetics } = await run(h)
      expectRefusal(result.content, "Target", item.fragment)
      expect(permissions).toHaveLength(0)
      expect(synthetics).toHaveLength(0)
      expect(h.calls().filter(call => call.op === "--notice")).toHaveLength(0)
    })
  }

  test("service unavailable is refused before permission", async () => {
    const h = await harness({ local: false })
    const { result, permissions } = await run(h)
    expectRefusal(result.content, "Target", "service for Target is unavailable")
    expect(permissions).toHaveLength(0)
  })

  test("duplicate local handoffs are refused before permission as reserved or admitted", async () => {
    const reserved = await harness()
    reserved.setRoute(localRoute({ handoff: "Target task", attempt: "msg_old", receipt: null }))
    const first = await run(reserved)
    expectRefusal(first.result.content, "Target", "already reserved")
    expect(first.permissions).toHaveLength(0)
    reset()
    const admitted = await harness()
    admitted.setRoute(localRoute({ handoff: "Target task", attempt: "msg_old", receipt: "msg_receipt" }))
    const second = await run(admitted)
    expectRefusal(second.result.content, "Target", "already admitted")
    expect(second.permissions).toHaveLength(0)
  })

  test("untracked and re-tracked targets are refused before permission", async () => {
    // The conversation is untracked between listing and looking it up.
    const untracked = await harness()
    untracked.setRoute(null)
    untracked.setScenario({ sourcesAfterRoute: [] })
    const first = await run(untracked)
    expectRefusal(first.result.content, "Target", "no longer an active tracked")
    expect(first.permissions).toHaveLength(0)
    reset()
    const retracked = await harness()
    retracked.setRoute(localRoute({ revision: 2 }))
    const second = await run(retracked)
    expectRefusal(second.result.content, "Target", "re-tracked")
    expect(second.permissions).toHaveLength(0)
  })

  test("store busy and unreadable are refused before permission", async () => {
    const busy = await harness()
    busy.setScenario({ sourcesFailure: "busy" })
    const first = await run(busy)
    expect(first.result.content).toContain("another Broski process is using the store")
    expect(first.result.content).toContain("Do not dispatch a worker.")
    expect(first.permissions).toHaveLength(0)
    reset()
    const unreadable = await harness()
    unreadable.setScenario({ routeFailure: "store-unreadable" })
    const second = await run(unreadable)
    expect(second.result.content).toContain("private Broski store cannot be opened or read")
    expect(second.permissions).toHaveLength(0)
  })

  test("invalid store data and changed project lists use their own reasons", async () => {
    const invalid = await harness()
    invalid.setScenario({ sourcesFailure: "invalid-data" })
    const first = await run(invalid)
    expect(first.result.content).toContain("contains invalid data")
    expect(first.permissions).toHaveLength(0)
    reset()
    const changed = await harness()
    changed.setScenario({ sourcesFailure: "project-changed" })
    const second = await run(changed)
    expect(second.result.content).toContain("tracked conversations changed during the check")
    expect(second.permissions).toHaveLength(0)
  })

  for (const [hold, fragment] of [["review", "has newer input"], ["completed", "already has a verified outcome"], [undefined, "changed or was replaced"]] as const) {
    test(`a tracked conversation on ${hold ?? "an unnamed"} hold is never called untracked`, async () => {
      const held = () => localSources().map(item => ({ ...item, ...(hold ? { hold } : {}) }))
      const early = await harness()
      early.setRoute(null)
      early.setSources(held())
      const first = await run(early)
      expectRefusal(first.result.content, "Target", fragment)
      expect(first.permissions).toHaveLength(0)
      reset()
      const late = await harness()
      const second = await run(late, { onPermission: () => { late.setRoute(null); late.setSources(held()) } })
      expectRefusal(second.result.content, "Target", fragment)
      expect(second.permissions).toHaveLength(1)
      expect(late.calls().filter(call => call.op === "--notice")).toHaveLength(0)
      if (!hold) return
      reset()
      const remote = await harness({ remote: true })
      remote.setSources(remote.remoteSources({ hold }))
      remote.resetReads()
      const third = await run(remote)
      expectRefusal(third.result.content, "Remote", fragment)
      expect(third.permissions).toHaveLength(0)
      expect(remote.reads()).toBe(0)
    })
  }
  test("state changing while the prompt is open gives the new reason and reserves nothing", async () => {
    const h = await harness()
    const { result, permissions, synthetics } = await run(h, {
      onPermission: () => {
        h.state.userMessages = [{ id: "msg_review", type: "user", text: "new owner input", time: { created: T + 1 } }]
      },
    })
    expectRefusal(result.content, "Target", "has newer input")
    expect(permissions).toHaveLength(1)
    expect(synthetics).toHaveLength(0)
    expect(h.calls().filter(call => call.op === "--notice")).toHaveLength(0)
  })

  test("store state changing while the prompt is open gives the new reason and reserves nothing", async () => {
    const h = await harness()
    const { result, permissions } = await run(h, {
      onPermission: () => h.setRoute(localRoute({ revision: 2 })),
    })
    expectRefusal(result.content, "Target", "re-tracked")
    expect(permissions).toHaveLength(1)
    expect(h.calls().filter(call => call.op === "--notice")).toHaveLength(0)
  })

  test("stale assistant step is refused after permission without reserving", async () => {
    const h = await harness()
    const { result, permissions, synthetics } = await run(h, {
      onPermission: () => { h.state.assistantId = "msg_other" },
    })
    expectRefusal(result.content, "Target", "current assistant step")
    expect(permissions).toHaveLength(1)
    expect(synthetics).toHaveLength(0)
    expect(h.calls().filter(call => call.op === "--notice")).toHaveLength(0)
  })

  test("notice CLI failures use their machine reason and legacy failures use an honest general text", async () => {
    const h = await harness()
    h.setScenario({ noticeFailure: "busy" })
    const busy = await run(h)
    expect(busy.result.content).toContain("another Broski process is using the store")
    expect(h.calls().filter(call => call.op === "--notice")).toHaveLength(1)
    expect(busy.synthetics).toHaveLength(0)
    reset()
    const legacy = await harness()
    legacy.setScenario({ noticeFailure: "legacy" })
    const old = await run(legacy)
    expectRefusal(old.result.content, "Target", "may already be reserved")
    expect(old.synthetics).toHaveLength(0)
    reset()
    const unknown = await harness()
    unknown.setScenario({ noticeFailure: "reservation-unknown" })
    const explicit = await run(unknown)
    expectRefusal(explicit.result.content, "Target", "may already be reserved")
    expect(explicit.synthetics).toHaveLength(0)
  })

  test("a killed local reservation CLI is uncertain, not a timeout", async () => {
    const h = await harness()
    h.setScenario({ noticeDelay: 5000 })
    const { result, synthetics } = await run(h)
    expectRefusal(result.content, "Target", "may already be reserved")
    expect(synthetics).toHaveLength(0)
    expect(h.calls().filter(call => call.op === "--notice")).toHaveLength(1)
  })

  test("local CLI classification reasons map to their own refusals", async () => {
    const cases: [string, string][] = [
      ["cancelled", "was cancelled"],
      ["review", "has newer input"],
      ["completed", "verified outcome"],
      ["changed", "changed or was replaced"],
    ]
    for (const [failure, fragment] of cases) {
      const h = await harness()
      h.setScenario({ noticeFailure: failure })
      const { result, synthetics } = await run(h)
      expectRefusal(result.content, "Target", fragment)
      expect(synthetics).toHaveLength(0)
      expect(h.calls().filter(call => call.op === "--notice")).toHaveLength(1)
      reset()
    }
  })

  test("success asks once, reserves once and sends once", async () => {
    const h = await harness()
    const { result, permissions, synthetics } = await run(h)
    expect(result.content).toBe("Signal admitted. Receipt and action unconfirmed.")
    expect(permissions).toHaveLength(1)
    expect(h.calls().filter(call => call.op === "--notice")).toHaveLength(1)
    expect(synthetics).toHaveLength(1)
    expect(synthetics[0]).toMatchObject({ sessionID: TARGET, id: `${CALL}_handoff_1`, text: "Automated Broski handoff. Consult the current project guidance. This grants no permissions." })
    expect(h.calls().filter(call => call.op === "--admitted")).toHaveLength(1)
  })

  test("permission denial reserves and sends nothing", async () => {
    const h = await harness()
    const { permissions, synthetics } = await run(h, { deny: true }).catch(error => ({
      permissions: [] as Json[], synthetics: [] as Json[], result: { content: String(error) },
    }))
    expect(permissions).toHaveLength(0)
    expect(synthetics).toHaveLength(0)
    expect(h.calls().filter(call => call.op === "--notice")).toHaveLength(0)
  })
})

describe("remote refusal reasons", () => {
  test("saved paused and attempted targets are refused without remote reads or permission", async () => {
    const h = await harness({ remote: true, connectRemote: false })
    h.setSources(h.remoteSources({ remote_handoff: "paused" }))
    const paused = await run(h)
    expectRefusal(paused.result.content, "Remote", "handoffs are paused")
    expect(paused.permissions).toHaveLength(0)
    expect(h.reads()).toBe(0)
    reset()
    const second = await harness({ remote: true, connectRemote: false })
    second.setSources(second.remoteSources({ remote_handoff: "attempted" }))
    const attempted = await run(second)
    expectRefusal(attempted.result.content, "Remote", "already reserved")
    expect(attempted.permissions).toHaveLength(0)
    expect(second.reads()).toBe(0)
    reset()
    const third = await harness({ remote: true, connectRemote: false })
    third.setSources(third.remoteSources({
      remote_handoff: "attempted",
      receipts: [{ id: "msg_receipt", kind: "handoff", observed: null }],
    }))
    const admitted = await run(third)
    expectRefusal(admitted.result.content, "Remote", "already admitted")
    expect(admitted.permissions).toHaveLength(0)
    expect(third.reads()).toBe(0)
  })

  test("a remote target without an assignment is refused before permission", async () => {
    const h = await harness({ remote: true, connectRemote: false })
    const grant: Json = { ...h.remoteSources()[0]! }
    delete grant.task
    h.setSources([grant])
    const { result, permissions } = await run(h)
    expectRefusal(result.content, "Remote", "no verified external target")
    expect(permissions).toHaveLength(0)
    expect(h.reads()).toBe(0)
  })

  const live: { name: string; fragment: string; setup: (h: Harness) => void }[] = [
    { name: "inbox", fragment: "waiting in its inbox", setup: h => { h.state.remoteInbox = [{ id: "msg_inbox" }] } },
    { name: "background", fragment: "background job is running", setup: h => { h.state.remoteJobs = [{ sessionID: REMOTE }] } },
    { name: "review", fragment: "has newer input", setup: h => {
      h.state.remoteUserMessages = [{ id: "msg_review", type: "user", text: "look", time: { created: T + 1 } }]
    } },
    { name: "cancelled", fragment: "was cancelled", setup: h => {
      h.state.remoteUserMessages = [{ id: "msg_cancel", type: "user", text: "broski: cancel", time: { created: T + 1 } }]
    } },
    { name: "history unreadable", fragment: "could not be read", setup: h => { h.state.remoteInbox = "malformed" } },
    { name: "archived", fragment: "is archived", setup: h => {
      h.state.remoteSessions[REMOTE] = { id: REMOTE, projectID: "prj_remote",
        location: { directory: "/synthetic/remote" }, time: { created: T, archived: T + 1 } }
    } },
  ]
  for (const item of live) {
    test(`live check refuses remote ${item.name} after permission`, async () => {
      const h = await harness({ remote: true })
      h.setSources(h.remoteSources())
      item.setup(h)
      const { result, permissions } = await run(h)
      expectRefusal(result.content, "Remote", item.fragment)
      expect(permissions).toHaveLength(1)
      expect(h.calls().filter(call => call.op === "--handoff-remote")).toHaveLength(0)
      expect(h.state.remoteSynthetics).toHaveLength(0)
    })
  }

  test("remote service unavailable and registration mismatch are refused after permission", async () => {
    const h = await harness({ remote: true })
    h.setSources(h.remoteSources())
    h.stopRemote()
    const { result, permissions } = await run(h)
    expectRefusal(result.content, "Remote", "service for Remote is unavailable")
    expect(permissions).toHaveLength(1)
    expect(h.calls().filter(call => call.op === "--handoff-remote")).toHaveLength(0)
  })

  test("remote registration mismatch and same-service registration use their own reasons", async () => {
    const mismatch = await harness({ remote: true })
    mismatch.setSources(mismatch.remoteSources())
    chmodSync(mismatch.ownerFile, 0o644)
    const first = await run(mismatch)
    expectRefusal(first.result.content, "Remote", "service registration for Remote")
    expect(first.permissions).toHaveLength(1)
    expect(mismatch.calls().filter(call => call.op === "--handoff-remote")).toHaveLength(0)
    reset()
    const same = await harness({ remote: true })
    same.setSources(same.remoteSources())
    writeFileSync(same.ownerFile, JSON.stringify({
      id: "fixture-local", pid: process.pid, url: `http://127.0.0.1:${same.localPort}`, version: "2.7.0", password: "x",
    }))
    const second = await run(same)
    expectRefusal(second.result.content, "Remote", "same service")
    expect(second.permissions).toHaveLength(1)
    expect(same.calls().filter(call => call.op === "--handoff-remote")).toHaveLength(0)
  })

  test("remote CLI failures use their machine reasons and legacy failures use an honest general text", async () => {
    const h = await harness({ remote: true })
    h.setSources(h.remoteSources())
    h.setScenario({ handoffFailure: "paused" })
    const paused = await run(h)
    expectRefusal(paused.result.content, "Remote", "handoffs are paused")
    expect(h.calls().filter(call => call.op === "--handoff-remote")).toHaveLength(1)
    expect(h.state.remoteSynthetics).toHaveLength(0)
    h.setScenario({ handoffFailure: "reserved" })
    const reserved = await run(h)
    expectRefusal(reserved.result.content, "Remote", "already reserved")
    h.setScenario({ handoffFailure: "busy" })
    const busy = await run(h)
    expect(busy.result.content).toContain("another Broski process is using the store")
    h.setScenario({ handoffFailure: "reservation-unknown" })
    const unknown = await run(h)
    expectRefusal(unknown.result.content, "Remote", "may already be reserved")
    expect(h.state.remoteSynthetics).toHaveLength(0)
    h.setScenario({ handoffFailure: "legacy" })
    const legacy = await run(h)
    expectRefusal(legacy.result.content, "Remote", "may already be reserved")
    expect(h.state.remoteSynthetics).toHaveLength(0)
  })

  test("a killed remote reservation CLI is uncertain, not a timeout", async () => {
    const h = await harness({ remote: true })
    h.setSources(h.remoteSources())
    h.setScenario({ handoffDelay: 5000 })
    const { result } = await run(h)
    expectRefusal(result.content, "Remote", "may already be reserved")
    expect(h.calls().filter(call => call.op === "--handoff-remote")).toHaveLength(1)
    expect(h.state.remoteSynthetics).toHaveLength(0)
  })

  test("remote CLI classification reasons map to their own refusals", async () => {
    const h = await harness({ remote: true })
    h.setSources(h.remoteSources())
    const cases: [string, string][] = [
      ["cancelled", "was cancelled"],
      ["review", "has newer input"],
      ["completed", "verified outcome"],
      ["changed", "changed or was replaced"],
    ]
    for (const [failure, fragment] of cases) {
      h.setScenario({ handoffFailure: failure })
      const { result } = await run(h)
      expectRefusal(result.content, "Remote", fragment)
      expect(h.state.remoteSynthetics).toHaveLength(0)
    }
    expect(h.calls().filter(call => call.op === "--handoff-remote")).toHaveLength(cases.length)
  })

  test("reservation precondition failure is aborted or remote-changed, never history-unreadable", async () => {
    const h = await harness()
    let error: unknown
    try {
      await Effect.runPromise(runCommand(h.exe, "--handoff-remote", REMOTE, "", () => false))
    } catch (failure) {
      error = failure
    }
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe("Reservation precondition changed")
    expect(errorReason(error)).toBe("remote-changed")
    expect(errorReason(error, true)).toBe("aborted")
    expect(errorReason({ _tag: "TimeoutError" })).toBe("timeout")
    expect(h.calls().filter(call => call.op === "--handoff-remote")).toHaveLength(0)
  })

  test("remote success asks once, reserves once and sends once", async () => {
    const h = await harness({ remote: true })
    h.setSources(h.remoteSources())
    const { result, permissions, synthetics } = await run(h)
    expect(result.content).toBe("Signal admitted. Receipt and action unconfirmed.")
    expect(permissions).toHaveLength(1)
    expect(h.calls().filter(call => call.op === "--handoff-remote")).toHaveLength(1)
    expect(h.state.remoteSynthetics).toHaveLength(1)
    expect(h.state.remoteSynthetics[0]).toMatchObject({
      id: `${CALL}_handoff_1`, description: "Broski · handoff", delivery: "steer",
    })
    expect(synthetics).toHaveLength(0)
  })

  test("remote permission denial reserves and sends nothing", async () => {
    const h = await harness({ remote: true })
    h.setSources(h.remoteSources())
    const { synthetics } = await run(h, { deny: true }).catch(error => ({
      permissions: [] as Json[], synthetics: [] as Json[], result: { content: String(error) },
    }))
    expect(synthetics).toHaveLength(0)
    expect(h.calls().filter(call => call.op === "--handoff-remote")).toHaveLength(0)
    expect(h.state.remoteSynthetics).toHaveLength(0)
  })

  test("a handoff during a reconnection waits for it and is sent once", async () => {
    const h = await harness({ remote: true })
    h.setSources(h.remoteSources())
    const { result } = await run(h, {
      onPermission: () => {
        reconcileServices(new Map(), () => {})
        setTimeout(() => void h.reconnect(), 200)
      },
    })
    expect(result.content).toContain("Signal admitted")
    expect(h.calls().filter(call => call.op === "--handoff-remote")).toHaveLength(1)
    expect(h.state.remoteSynthetics).toHaveLength(1)
  })

  test("remote state changing while the prompt is open gives the new reason and reserves nothing", async () => {
    const h = await harness({ remote: true })
    h.setSources(h.remoteSources())
    const { result, permissions } = await run(h, {
      onPermission: () => { h.setScenario({ handoffFailure: "changed" }) },
    })
    // The live check still passes, then the CLI reports the changed state.
    expectRefusal(result.content, "Remote", "changed or was replaced")
    expect(permissions).toHaveLength(1)
    expect(h.state.remoteSynthetics).toHaveLength(0)
  })
})
