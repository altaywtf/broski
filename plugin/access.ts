// What the rest of the plugin stands on: the private store, reached through
// Broski's CLI, and conversations, read from an OpenCode service.

import { Service, type Endpoint } from "@opencode/client/service"
import type { Plugin } from "@opencode/plugin"
import { Effect, Schema, Semaphore } from "effect"
import { execFile } from "node:child_process"
import { lstat, readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import type { Workers } from "./device"
import { readService, type Binding } from "./service"

export const sessionID = Schema.String.check(Schema.isPattern(/^ses_[a-zA-Z0-9_-]+$/))
export const messageID = Schema.String.check(Schema.isPattern(/^msg_[a-zA-Z0-9_-]+$/))
export const receipt = Schema.Struct({ id: messageID, kind: Schema.String, observed: Schema.NullOr(Schema.Int) })
export const source = Schema.Struct({
  source: sessionID, revision: Schema.Int, since: Schema.Int, generation: Schema.Int,
  task: Schema.optional(Schema.String), title: Schema.optional(Schema.NullOr(Schema.String)),
  attempt: Schema.optional(Schema.NullOr(messageID)),
  identity: Schema.String, owner: Schema.optional(Schema.String),
  remote_handoff: Schema.optional(Schema.String), hold: Schema.optional(Schema.String),
  receipts: Schema.optional(Schema.Array(receipt)),
})
export const sources = Schema.fromJsonString(Schema.NullOr(Schema.Array(Schema.Struct({ ...source.fields, follow: Schema.Int }))))
export const info = Schema.Struct({ pid: Schema.Int, hostname: Schema.String, version: Schema.String })
export const session = Schema.Struct({
  data: Schema.Struct({
    id: sessionID, title: Schema.optional(Schema.NullOr(Schema.String)), fork: Schema.optional(Schema.Unknown), parentID: Schema.optional(Schema.Unknown),
    projectID: Schema.String, location: Schema.Struct({ directory: Schema.String }),
    revert: Schema.optional(Schema.Unknown), time: Schema.Struct({ created: Schema.Int, archived: Schema.optional(Schema.Number) }),
  }),
})
export type StoreProblem = "busy" | "project-list-changed" | "project-changed" | "store-unreadable" | "invalid-data"
const storeProblems = new Set<StoreProblem>([
  "busy", "project-list-changed", "project-changed", "store-unreadable", "invalid-data",
])
type CliReason = StoreProblem | "reserved" | "admitted" | "paused" | "changed"
  | "cancelled" | "review" | "completed" | "reservation-unknown"
const cliReasons = new Set<CliReason>([...storeProblems, "reserved", "admitted", "paused", "changed",
  "cancelled", "review", "completed", "reservation-unknown"])
const parseReason = (stderr: string): CliReason | undefined => {
  const match = /^broski-reason: ([a-z-]+)$/m.exec(stderr)
  return match && cliReasons.has(match[1] as CliReason) ? match[1] as CliReason : undefined
}
const parseProblem = (stderr: string): StoreProblem | undefined => {
  const reason = parseReason(stderr)
  return reason && storeProblems.has(reason as StoreProblem) ? reason as StoreProblem : undefined
}
export class CliFailure extends Error {
  constructor(readonly problem: StoreProblem | undefined, readonly reason: CliReason | undefined = problem) {
    super("Broski CLI failed")
  }
}
// The CLI waits briefly for an exclusive writer lock. Concurrent tools can
// share an assistant message and must not contend with each other or refresh.
const runtimeKey = Symbol.for("broski.coordination.v1")
type Runtime = {
  writer: Semaphore.Semaphore, users: number, stop?: () => void
  // Devices that answer to another machine's assistant, and that machine's name.
  taken?: Map<string, string>
  monitor?: { build: string, exe: string, key?: string, stop: () => void, collect?: () => void, reload?: () => void, device?: (origin: string) => Binding | undefined, devices?: () => Binding[] }
}
const host = globalThis as typeof globalThis & { [runtimeKey]?: Runtime }
export const runtime: Runtime = host[runtimeKey] ??= { writer: Semaphore.makeUnsafe(1), users: 0 }
const writer = runtime.writer
export const run = (exe: string, op: string, id: string, input = "", ready?: () => boolean, args: readonly string[] = []) => {
  const command = Effect.tryPromise({
    try: signal => new Promise<string>((resolve, reject) => {
      if (ready && !ready()) return reject(Error("Reservation precondition changed"))
      const { HOME, XDG_DATA_HOME, XDG_CONFIG_HOME } = process.env
      const child = execFile(exe, [op, id, ...args], {
        env: { HOME, XDG_DATA_HOME, XDG_CONFIG_HOME }, cwd: "/", signal, timeout: 1500, maxBuffer: Infinity,
      }, (error, out, err) => error ? reject(new CliFailure(parseProblem(err), parseReason(err))) : resolve(out.trim()))
      child.stdin?.on("error", reject).end(input)
    }),
    catch: error => error instanceof Error ? error : new Error("Broski CLI failed"),
  })
  return op === "--sources" || op === "--route" || op === "--coordinator" ? command : writer.withPermits(1)(command)
}

export type Target = Endpoint & { remote?: Binding }
export type ReadTrace = { operation: string; started: number }
export class RemoteReadError extends Error {
  constructor(readonly category: string, readonly operation: string, readonly elapsedMs: number) {
    super("OpenCode remote request failed")
  }
}
export class ReadFailure extends Error {
  constructor(readonly status?: number) {
    super("OpenCode read failed")
  }
}
const readLabel = (path: string) => {
  if (path === "info") return "service info"
  if (path === "session/active") return "active sessions"
  if (/^session\/[^/]+$/.test(path)) return "session identity"
  if (/^session\/[^/]+\/inbox$/.test(path)) return "session inbox"
  if (/^session\/[^/]+\/message\?type=user/.test(path)) return "session messages"
  if (/^session\/[^/]+\/message\?/.test(path) || /^session\/[^/]+\/message\/[^/?]+$/.test(path)) return "session evidence"
  if (path.startsWith("experimental/job")) return "session jobs"
  if (path.startsWith("session?parentID=")) return "child sessions"
  if (path.startsWith("session?")) return "sessions"
  if (path.startsWith("location?")) return "location"
  if (path.startsWith("worktree?")) return "worktrees"
  return "remote read"
}
export const profileName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const remoteOrigin = (value: string) => {
  if (!value || value.length > 512 || !value.startsWith("https://")) return
  const authority = value.slice("https://".length)
  if (!authority || authority.includes("/") || authority.includes("@") ||
      authority.includes("?") || authority.includes("#")) return
  try {
    const url = new URL(value)
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        url.pathname !== "/") return
    // URL omits the default HTTPS port; accept an explicitly written :443.
    if (value !== url.origin && !(url.port === "" && value === `${url.origin}:443`)) return
    return url.origin
  } catch {}
}
// The remote service owns the spelling of its paths. Never resolve them on this host.
export const projectDirectory = (path: string, service?: string) =>
  service && remoteOrigin(service)
    ? /^\/(?![\\/])|^[A-Za-z]:[\\/]/.test(path)
    : path.startsWith("/")

export const read = (endpoint: Target, path: string, trace?: ReadTrace) => Effect.tryPromise({
  try: async signal => {
    if (trace) { trace.operation = readLabel(path); trace.started = Date.now() }
    if (endpoint.remote) {
      const started = Date.now()
      try { return await readService(endpoint.remote, path, signal) } catch {
        const elapsed = Date.now() - started
        throw new RemoteReadError(elapsed >= 4000 ? "timeout" : "offline", readLabel(path), elapsed)
      }
    }
    const response = await fetch(new URL(`/api/${path}`, endpoint.url), {
      headers: Service.headers(endpoint), signal, redirect: "error",
    })
    if (!response.ok) throw new ReadFailure(response.status)
    return await response.json() as unknown
  },
  catch: error => error instanceof RemoteReadError ? error : error instanceof Error ? error : Error("OpenCode read failed"),
})

export const sessionProblem = Effect.fnUntraced(function*(endpoint: Target, id: string, trace?: ReadTrace, observing = false):
  Effect.fn.Return<{ data: typeof session.Type["data"] } | { reason: "changed" | "archived" }, unknown> {
  const { data } = yield* Schema.decodeUnknownEffect(session)(yield* read(endpoint, `session/${id}`, trace))
  if (data.id !== id || data.fork !== undefined || data.parentID !== undefined || (!observing && data.revert !== undefined) ||
      !(data.time.created > 0 && data.projectID && projectDirectory(data.location.directory, endpoint.remote?.origin))) return { reason: "changed" }
  if (data.time.archived !== undefined) return { reason: "archived" }
  return { data }
})
export const independent = Effect.fnUntraced(function*(endpoint: Target, id: string, trace?: ReadTrace, observing = false) {
  const result = yield* sessionProblem(endpoint, id, trace, observing)
  return "data" in result ? result.data : undefined
})
export const ownerSpec = Schema.fromJsonString(Schema.Struct({
  file: Schema.optional(Schema.String), endpoint: Schema.optional(Schema.String),
  profile: Schema.optional(Schema.String), host: Schema.String, created: Schema.String,
  directory: Schema.String, label: Schema.optional(Schema.String),
}))
const registration = Schema.fromJsonString(Schema.Struct({
  id: Schema.String, pid: Schema.Int, url: Schema.String, version: Schema.String,
}))
// Only the native client handles authentication. Never persist the endpoint
// or transfer the assistant service's headers to a different owner.
export const registered = Effect.fnUntraced(function*(file: string) {
  if (!file.startsWith("/") || !file.endsWith("/service.json") || resolve(file) !== file) return
  const parent = yield* Effect.tryPromise(() => lstat(dirname(file)))
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || parent.mode & 0o022) return
  const st = yield* Effect.tryPromise(() => lstat(file))
  if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.mode & 0o077 || st.size > 8192) return
  const record = yield* Schema.decodeUnknownEffect(registration)(yield* Effect.tryPromise(() => readFile(file, "utf8")))
  if (!record.id || record.pid < 1 || !/^http:\/\/(127\.0\.0\.1|\[::1\]):\d+\/?$/.test(record.url)) return
  return { ...record, directory: `${parent.dev}:${parent.ino}` }
})
export const local = Effect.fnUntraced(function*() {
  const endpoint = yield* Effect.tryPromise(() => Service.discover())
  if (!endpoint || !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\/?$/.test(endpoint.url)) return
  const server = yield* Schema.decodeUnknownEffect(info)(yield* read(endpoint, "info"))
  if (server.pid === process.pid) return endpoint
})

export const policy = Schema.fromJsonString(Schema.NullOr(Schema.Struct({
  id: sessionID, active: Schema.optional(Schema.Boolean),
  adopted: Schema.optional(Schema.Int),
  worker: Schema.NullOr(Schema.String), coordinator: Schema.NullOr(Schema.String),
  projects: Schema.Array(Schema.Struct({ source: sessionID, identity: Schema.String })),
})))
export type Policy = NonNullable<typeof policy.Type>
/** What devices need to choose a model for the workers of `leads`. */
export const workersOf = (p: Policy, leads: readonly string[]): Workers =>
  p.active !== false && p.worker ? { leads, model: p.worker } : { leads }
type Editor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0]
export type Call = Parameters<Parameters<Editor["add"]>[0]["execute"]>[1]
