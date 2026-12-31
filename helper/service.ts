import { OpenCode } from "@opencode/client"
import { Service, type Endpoint } from "@opencode/client/service"
import { Effect } from "effect"
import { execFile } from "node:child_process"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

export type Binding = { origin: string; profile: string }

const authenticate = (binding: Binding, signal: AbortSignal) => new Promise<Endpoint>((resolve, reject) => {
  const home = process.env.HOME
  if (!home?.startsWith("/")) return reject(Error("Missing home"))
  const env = { ...process.env }
  delete env.OPENCODE_PASSWORD
  delete env.OPENCODE_SERVER_PASSWORD
  env.FNOX_NON_INTERACTIVE = "1"
  execFile("fnox", ["-c", join(home, ".config/fnox/config.toml"), "-P", binding.profile,
    "--no-defaults", "get", "OPENCODE_PASSWORD"], {
    env, cwd: "/", signal, timeout: 4000, maxBuffer: 16384,
  }, (error, out) => {
    const password = out.replace(/\r?\n$/, "")
    if (error || !password || /[\r\n]/.test(password)) return reject(Error("Profile unavailable"))
    resolve({ url: binding.origin, auth: { type: "basic", username: "opencode", password } })
  }).stdin?.end()
})

function connect(endpoint: Endpoint, lifetime: AbortSignal) {
  const origin = new URL(endpoint.url).origin
  const guarded = (async (resource, init) => {
    const url = new URL(typeof resource === "string" || resource instanceof URL ? resource : resource.url)
    if (url.origin !== origin || url.username || url.password || !url.pathname.startsWith("/api/") ||
        (init?.method !== "GET" && !(init?.method === "POST" && /^\/api\/session\/ses_[\w-]+\/synthetic$/.test(url.pathname))))
      throw Error("Unexpected OpenCode route")
    const signals = [lifetime]
    if (init?.signal) signals.push(init.signal)
    if (url.pathname !== "/api/event") signals.push(AbortSignal.timeout(4000))
    return fetch(url, { ...init, redirect: "error", signal: AbortSignal.any(signals) })
  }) as typeof fetch
  return OpenCode.make({ baseUrl: origin, headers: Service.headers(endpoint), fetch: guarded })
}

type Client = ReturnType<typeof connect>
type Connection = {
  profile: string
  stop: AbortController
  client?: Client
  roots: Set<string>
  connected: boolean
}
const services = new Map<string, Connection>()

export function clientFor(binding: Binding) {
  const service = services.get(binding.origin)
  if (!service?.client || service.profile !== binding.profile || !service.connected)
    throw Error("Service offline")
  return service.client
}

export function reconcileServices(targets: Map<string, { profile: string, roots: Set<string> }>,
  changed: (origin: string, connected: boolean) => void) {
  for (const [origin, service] of services) {
    const next = targets.get(origin)
    if (next && next.profile === service.profile) {
      if ([...next.roots].some(id => !service.roots.has(id))) changed(origin, service.connected)
      service.roots = next.roots
      continue
    }
    services.delete(origin)
    service.stop.abort()
  }
  for (const [origin, target] of targets) {
    if (services.has(origin)) continue
    const service: Connection = { ...target, stop: new AbortController(), connected: false }
    services.set(origin, service)
    changed(origin, false)
    const { signal } = service.stop
    const listen = async () => {
      let backoff = 250
      while (!signal.aborted) {
        const attempt = new AbortController()
        const scope = AbortSignal.any([signal, attempt.signal])
        let timer: ReturnType<typeof setTimeout>
        const activity = () => {
          clearTimeout(timer)
          timer = setTimeout(() => attempt.abort(), 45000)
        }
        activity()
        try {
          const endpoint = await authenticate({ origin, profile: target.profile }, scope)
          service.client = connect(endpoint, scope)
          for await (const event of service.client.event.subscribe({ signal: scope, onActivity: activity,
            types: ["session.created","session.deleted","session.moved","session.archived","session.unarchived",
              "session.execution.started","session.execution.succeeded","session.execution.failed","session.execution.interrupted",
              "session.inbox.enqueued","session.inbox.delivered","session.inbox.cancelled","session.synthetic",
              "session.revert.staged","session.revert.cleared","session.tool.success","experimental.job.updated"] })) {
            if (scope.aborted) break
            if (event.type === "server.connected") {
              service.connected = true
              backoff = 250
              changed(origin, true)
            } else if ("sessionID" in event.data && service.roots.has(event.data.sessionID)) changed(origin, true)
          }
        } catch {
          // Never expose provider diagnostics or authenticated request data.
        } finally {
          clearTimeout(timer!)
          attempt.abort()
          service.client = undefined
          service.connected = false
          if (!signal.aborted) changed(origin, false)
        }
        await delay(backoff, undefined, { signal }).catch(() => {})
        backoff = Math.min(30000, backoff * 2)
      }
    }
    void Effect.runPromise(Effect.promise(listen))
  }
}

export async function readService(binding: Binding, path: string, signal: AbortSignal) {
  const client = clientFor(binding)
  const [route, query] = path.split("?")
  const params = new URLSearchParams(query)
  const cursor = params.get("cursor") ?? undefined
  const opts = { signal }
  if (route === "info") return client.server.info(opts)
  if (route === "session/active") return { data: await client.session.active(opts) }
  if (route === "location") return client.location.get({ location: { directory: params.get("location[directory]")! } }, opts)
  if (route === "worktree") return client.worktree.list({ projectID: params.get("projectID")! }, opts)
  if (route === "experimental/job") return { data: await client.experimental.job.list({ sessionID: params.get("sessionID")! }, opts) }
  if (route === "session") return client.session.list({ parentID: params.get("parentID")!, limit: 50, cursor }, opts)
  const [, sessionID, operation] = route.split("/")
  if (!operation) return { data: await client.session.get({ sessionID }, opts) }
  if (operation === "inbox") return { data: await client.session.inbox.list({ sessionID }, opts) }
  if (operation === "message") return client.message.list({ sessionID, limit: 50, cursor,
    order: cursor ? undefined : "desc", type: params.has("type") ? "user" : undefined }, opts)
  throw Error("Unexpected OpenCode read")
}
