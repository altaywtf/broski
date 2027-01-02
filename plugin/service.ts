import { OpenCode } from "@opencode/client"
import { Service, type Endpoint } from "@opencode/client/service"
import { Effect } from "effect"
import { execFile } from "node:child_process"
import { statSync, watchFile, unwatchFile } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

declare const __BROSKI_BUILD__: string
// The package build injects a digest of the plugin sources and lockfile.
export const build = typeof __BROSKI_BUILD__ === "string" ? __BROSKI_BUILD__ : "source"

export type Binding = { origin: string; profile: string; clock?: ServiceClock }

// HTTP Date truncates to seconds. Bun.serve can cache that value for
// another second. Allow both delays, plus the full request round trip.
export class ServiceClock {
  private low = -Infinity
  private high = Infinity
  private lifetime?: AbortSignal
  private problem = ""

  sample(headers: Headers, sent: number, received: number, lifetime: AbortSignal) {
    if (this.lifetime && this.lifetime !== lifetime) {
      this.problem = "Remote connection changed during inspection. Refresh the project."
      return
    }
    this.lifetime = lifetime
    const date = headers.get("date")
    const time = Date.parse(date ?? "")
    if (!Number.isFinite(time) || new Date(time).toUTCString() !== date ||
        received < sent || (headers.get("age") ?? "0") !== "0") {
      this.problem = "Missing or invalid remote clock sample. Check the service and proxy Date headers."
      return
    }
    this.low = Math.max(this.low, time - received)
    this.high = Math.min(this.high, time + 1999 - sent)
    if (this.low > this.high || this.low > 5000 || this.high < -5000)
      this.problem = "Inconsistent remote clock. Check service and proxy time synchronization."
  }

  get reason() {
    if (!this.lifetime) return "No remote clock samples. Check the service and refresh the project."
    if (this.lifetime.aborted) return "Remote connection closed during inspection. Refresh the project."
    return this.problem
  }

  compare(created: number, local: number) {
    if (this.reason) return "unknown"
    if (created < local + this.low) return "before"
    if (created > local + this.high) return "after"
    return "unknown"
  }
}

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

function connect(endpoint: Endpoint, lifetime: AbortSignal, clocks: WeakMap<AbortSignal, ServiceClock>) {
  const origin = new URL(endpoint.url).origin
  const guarded = (async (resource, init) => {
    const url = new URL(typeof resource === "string" || resource instanceof URL ? resource : resource.url)
    if (url.origin !== origin || url.username || url.password || !url.pathname.startsWith("/api/") ||
        (init?.method !== "GET" && !(init?.method === "POST" && /^\/api\/(session\/ses_[\w-]+\/synthetic|rpc\/broski\/(collect|delivered|note))$/.test(url.pathname))))
      throw Error("Unexpected OpenCode route")
    const signals = [lifetime]
    if (init?.signal) signals.push(init.signal)
    if (url.pathname !== "/api/event") signals.push(AbortSignal.timeout(4000))
    const clock = init?.signal && clocks.get(init.signal)
    const sent = Date.now()
    const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.any(signals) })
    if (response.ok) clock?.sample(response.headers, sent, Date.now(), lifetime)
    return response
  }) as typeof fetch
  return OpenCode.make({ baseUrl: origin, headers: Service.headers(endpoint), fetch: guarded })
}

type Client = ReturnType<typeof connect>
type Target = {
  profile: string
  endpoint?: Endpoint
  roots: Set<string>
}
type Connection = Target & {
  stop: AbortController
  client?: Client
  children: Map<string, Set<string>>
  connected: boolean
  attempts: number
  // Set only between attempts. Ends the pause and tries again now.
  retry?: () => void
}
// OpenCode can load the plugin separately for each location. The current
// build's pool is shared through globalThis; a different build replaces it
// only when it subscribes, after draining the previous pool. Older builds
// destructure this object at import, so its methods keep their original shape.
const registryKey = Symbol.for("broski.services.v1")
type Pool = ReturnType<typeof pool>
const registry = globalThis as typeof globalThis & { [registryKey]?: Pool }
const current = () => registry[registryKey] ??= pool(build)
export const poolBuild = () => registry[registryKey]?.build
export function installPool() {
  const previous = registry[registryKey]
  previous?.reconcileServices(new Map(), () => {})
  return registry[registryKey] = pool(build)
}
export function clientFor(binding: Binding) {
  return current().clientFor(binding)
}
export const settled = async (binding: Binding, signal: AbortSignal) => current().settled?.(binding, signal)
export function rememberChildren(binding: Binding, root: string, children: Set<string>) {
  return current().rememberChildren(binding, root, children)
}
export function reconcileServices(targets: Map<string, Target>, changed: (origin: string, root?: string) => void,
  messages: (origin: string) => void = () => {}) {
  return current().reconcileServices(targets, changed, messages)
}

function pool(id: string) {
  const services = new Map<string, Connection>()
  // The stock client forwards the request signal to fetch. Concurrent roots
  // share the client but never contribute samples to each other's scans.
  const clocks = new WeakMap<AbortSignal, ServiceClock>()

  function clientFor(binding: Binding) {
    const service = services.get(binding.origin)
    if (!service?.client || service.profile !== binding.profile || !service.connected)
      throw Error("Service offline")
    return service.client
  }

  // A registration or profile change replaces the connection. Give an explicit
  // request a short wait, and one new attempt if the connection is between
  // attempts, so "offline" means that an attempt failed.
  async function settled(binding: Binding, signal: AbortSignal) {
    const deadline = performance.now() + 2000
    let seen: { service: Connection, attempts: number } | undefined
    while (!signal.aborted && performance.now() < deadline) {
      const service = services.get(binding.origin)
      if (service && (service.profile !== binding.profile || (service.client && service.connected))) return
      if (service && seen?.service !== service) seen = { service, attempts: service.attempts }
      if (service?.retry) {
        // Concurrent requests share the attempt that one of them started.
        if (seen && service.attempts > seen.attempts) return
        service.retry()
      }
      await delay(25, undefined, { signal }).catch(() => {})
    }
  }

  function rememberChildren(binding: Binding, root: string, children: Set<string>) {
    const service = services.get(binding.origin)
    if (service?.profile === binding.profile && service.roots.has(root)) service.children.set(root, children)
  }

  function reconcileServices(targets: Map<string, Target>,
    changed: (origin: string, root?: string) => void, messages: (origin: string) => void = () => {}) {
    for (const [origin, service] of services) {
      const next = targets.get(origin)
      if (next && next.profile === service.profile && next.endpoint?.auth?.username === service.endpoint?.auth?.username &&
          next.endpoint?.auth?.password === service.endpoint?.auth?.password) {
        for (const id of next.roots) if (!service.roots.has(id)) changed(origin, id)
        service.roots = next.roots
        for (const root of service.children.keys()) if (!next.roots.has(root)) service.children.delete(root)
        continue
      }
      services.delete(origin)
      service.stop.abort()
    }
    for (const [origin, target] of targets) {
      if (services.has(origin)) continue
      const service: Connection = { ...target, stop: new AbortController(), connected: false, attempts: 0, children: new Map() }
      services.set(origin, service)
      changed(origin)
      const { signal } = service.stop
      const listen = async () => {
        let backoff = 250
        while (!signal.aborted) {
          service.attempts++
          const attempt = new AbortController()
          const scope = AbortSignal.any([signal, attempt.signal])
          let connectedAt = 0
          let timer = setTimeout(() => attempt.abort(), 8000)
          const file = join(process.env.HOME ?? "/", ".config/fnox/config.toml")
          const version = () => {
            try {
              const stat = statSync(file, { bigint: true })
              return `${stat.ino}:${stat.ctimeNs}`
            } catch { return "" }
          }
          const initial = target.endpoint ? "" : version()
          const checkProfile = () => {
            if (initial !== version()) attempt.abort()
          }
          const activity = () => {
            clearTimeout(timer)
            timer = setTimeout(() => attempt.abort(), 45000)
          }
          try {
            if (!target.endpoint) watchFile(file, { interval: 250, persistent: false }, checkProfile)
            const endpoint = target.endpoint ?? await authenticate({ origin, profile: target.profile }, scope)
            // The profile changed during the lookup, so this password may be the old one.
            if (!target.endpoint && initial !== version()) throw Error("Profile changed")
            if (scope.aborted || !endpoint.auth || endpoint.url !== origin) throw Error("Service unavailable")
            service.client = connect(endpoint, scope, clocks)
            for await (const event of service.client.event.subscribe({ signal: scope, onActivity: activity,
              types: ["session.created","session.deleted","session.moved","session.archived","session.unarchived",
                "session.idle","session.execution.started","session.execution.succeeded","session.execution.failed","session.execution.interrupted",
                "session.inbox.enqueued","session.inbox.delivered","session.inbox.cancelled","session.synthetic",
                "session.revert.staged","session.revert.cleared","session.tool.success","experimental.job.updated","rpc.broski.message"] })) {
              if (scope.aborted) break
              if (event.type === "server.connected") {
                service.connected = true
                connectedAt = Date.now()
                activity()
                changed(origin)
                messages(origin)
              } else if (event.type === "rpc.broski.message") {
                messages(origin)
              } else if (service.connected) {
                const id = event.type === "experimental.job.updated" ? event.data.info.sessionID : event.data.sessionID
                if (service.roots.has(id)) changed(origin, id)
                if (event.type === "session.created" && event.data.parentID && service.roots.has(event.data.parentID))
                  changed(origin, event.data.parentID)
                for (const [root, children] of service.children) if (children.has(id)) changed(origin, root)
              }
            }
          } catch {
            // Never expose provider diagnostics or authenticated request data.
          } finally {
            if (!target.endpoint) unwatchFile(file, checkProfile)
            clearTimeout(timer)
            attempt.abort()
            service.client = undefined
            if (service.connected && !signal.aborted) changed(origin)
            service.connected = false
            if (connectedAt && Date.now() - connectedAt > 30000) backoff = 250
          }
          const pause = new AbortController()
          service.retry = () => { service.retry = undefined; pause.abort() }
          await delay(backoff, undefined, { signal: AbortSignal.any([signal, pause.signal]) }).catch(() => {})
          service.retry = undefined
          backoff = Math.min(30000, backoff * 2)
        }
      }
      void Effect.runPromise(Effect.promise(listen))
    }
  }
  return { clientFor, settled, rememberChildren, reconcileServices, clocks, build: id }
}

export async function readService(binding: Binding, path: string, signal: AbortSignal) {
  const shared = current()
  const client = shared.clientFor(binding)
  if (binding.clock) shared.clocks?.set(signal, binding.clock)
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
