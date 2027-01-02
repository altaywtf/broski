// Keeps connections to other services and devices, and decides when to check
// tracked work and collect messages. One monitor runs per OpenCode process.

import { Service, type Endpoint } from "@opencode/client/service"
import { Effect, Schema } from "effect"
import { watch } from "node:fs"
import { dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import {
  independent, local, ownerSpec, policy, profileName, read, registered, remoteOrigin, run, runtime, source, sources,
} from "./access"
import { collectMessages } from "./messages"
import { dispatchReady, withdrawSuperseded } from "./continuation"
import { executionAt, refreshSnapshot } from "./refresh"
import { build, clientFor, installPool, poolBuild, reconcileServices, type Binding } from "./service"

const bindingOf = (grant: typeof source.Type) => {
  if (!grant.owner) return
  const spec = Schema.decodeUnknownSync(ownerSpec)(grant.owner)
  const origin = spec.endpoint && remoteOrigin(spec.endpoint)
  if (origin && !spec.file && spec.profile && profileName.test(spec.profile)) return { origin, profile: spec.profile }
}

// A device that is offline or has no Broski plugin. Connecting or installing it announces itself.
const unreachable = (device: Binding | undefined, error: unknown) => {
  // Nothing announces this machine's own plugin, which may still be loading.
  if (!device) return false
  try { clientFor(device) } catch { return true }
  const cause = error instanceof Error && error.cause ? error.cause : error
  return typeof cause === "object" && cause !== null && "type" in cause && cause.type === "rpc.unavailable"
}

// From the plugin's options in OpenCode's config: an HTTPS origin and its fnox profile.
export const deviceOptions = (options: Readonly<Record<string, unknown>>) =>
  Object.entries(Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String))(options.devices ?? {})).map(([saved, profile]) => {
    const origin = remoteOrigin(saved)
    if (!origin || !profileName.test(profile)) throw Error(`Broski: "${saved}" in devices needs an HTTPS origin and a profile name.`)
    return { origin, profile }
  })

function monitor(exe: string, connect: readonly Binding[]) {
  const lifetime = new AbortController()
  const { signal } = lifetime
  const dirty = new Set<string>()
  const localDirty = new Set<string>()
  let armed = new Map<string, string>()
  const deferred = new Set<string>()
  let homeSettled = false
  const bindings = new Map<string,string>()
  const devices = new Map<string,string>()
  // One collection per device at a time. True asks for another afterwards.
  const collecting = new Map<string,boolean>()
  const retries = new Map<string,ReturnType<typeof setTimeout>>()
  let assistant: string | undefined
  let watches = new AbortController()
  let invalidated = true
  let watching = false
  let retry = 0
  let busy = false
  let pending = false
  let timer: ReturnType<typeof setTimeout>
  let previous = ""
  const invalidate = () => {
    if (signal.aborted) return
    invalidated = true
    reconcileServices(new Map(), () => {})
    schedule()
  }
  const device = (origin: string) => {
    const profile = devices.get(origin)
    return profile === undefined ? undefined : { origin, profile }
  }
  // Runs beside the status checks, which can be slow. A failure is tried again
  // after a pause, or at once when something else asks.
  const messages = (origin: string) => {
    const home = assistant
    const binding = device(origin)
    clearTimeout(retries.get(origin))
    if (!home || signal.aborted || (origin && !binding)) return
    if (collecting.has(origin)) return void collecting.set(origin, true)
    collecting.set(origin, false)
    void Effect.runPromise(collectMessages(exe, home, binding), { signal }).then(() => false, error => !unreachable(binding, error)).then(failed => {
      const again = collecting.get(origin)
      collecting.delete(origin)
      if (again) messages(origin)
      else if (failed && !signal.aborted) retries.set(origin, setTimeout(() => messages(origin), 30000))
    })
  }
  const drain = async () => {
    if (busy || signal.aborted) return
    busy = true
    try {
      while (pending && !signal.aborted) {
        pending = false
        const config = Schema.decodeUnknownSync(policy)(await Effect.runPromise(run(exe,"--coordinator",""), { signal }))
        const home = config?.id
        const grants = home ? Schema.decodeUnknownSync(sources)(await Effect.runPromise(run(exe,"--sources",home), { signal })) : []
        const external = (grants ?? []).filter(g => g.owner)
        const key = JSON.stringify([home,config?.adopted,config?.active,config?.worker,external.map(g => [g.revision,g.owner,g.attempt,g.receipts?.map(r => r.id)])])
        const changed = previous !== key || invalidated
        if (changed) {
          invalidated = false
          watches.abort()
          watches = new AbortController()
          const observing = watches.signal
          const targets = new Map<string, { profile: string, roots: Set<string>, endpoint?: Endpoint }>()
          bindings.clear()
          const watched = new Set<string>()
          // OpenCode registers before it is ready and doesn't write the file
          // again, so the watch alone would miss a service that is starting.
          const awaited = new Set<string>()
          const awaitReady = async (file: string) => {
            if (awaited.has(file)) return
            awaited.add(file)
            while (!observing.aborted) {
              await delay(1000, undefined, { signal: observing }).catch(() => {})
              if (observing.aborted || !await Service.discover({ file }).catch(() => undefined)) continue
              if (observing.aborted) return
              invalidated = true
              schedule()
              return
            }
          }
          const observeFile = (file: string) => {
            if (watched.has(file)) return
            watched.add(file)
            const changed = () => { if (!observing.aborted) invalidate() }
            try {
              const watcher = watch(dirname(file), { signal: observing }, (_, name) => {
                if (!name || join(dirname(file), name) === file) changed()
              })
              watcher.on("error", changed)
            } catch { /* Missing registrations remain unavailable. */ }
          }
          for (const grant of external) {
            if (signal.aborted) return
            let binding = bindingOf(grant)
            let endpoint: Endpoint | undefined
            if (!binding) {
              const file = Schema.decodeUnknownSync(ownerSpec)(grant.owner!).file
              if (!file) continue
              observeFile(file)
              observeFile(dirname(file))
              const record = await Effect.runPromise(registered(file), { signal }).catch(() => undefined)
              if (!record || record.pid === process.pid) continue
              endpoint = await Service.discover({ file }).catch(() => undefined)
              if (!endpoint) void awaitReady(file)
              if (!endpoint?.auth || endpoint.url !== record.url) continue
              binding = { origin: endpoint.url, profile: "" }
            }
            bindings.set(grant.source, binding.origin)
            const group = targets.get(binding.origin) ?? { profile: binding.profile, roots: new Set<string>(), endpoint }
            if (group.profile === binding.profile) group.roots.add(grant.source)
            targets.set(binding.origin, group)
          }
          for (const { origin, profile } of connect)
            if (!targets.has(origin)) targets.set(origin, { profile, roots: new Set() })
          if (signal.aborted || invalidated) continue
          assistant = home
          devices.clear()
          for (const [origin, { profile }] of targets) devices.set(origin, profile)
          for (const origin of runtime.taken?.keys() ?? []) if (origin && !devices.has(origin)) runtime.taken?.delete(origin)
          reconcileServices(watching ? targets : new Map(), (origin, root) => {
            if (root) dirty.add(root)
            else for (const [source, service] of bindings) if (service === origin) dirty.add(source)
            schedule()
          }, messages)
          for (const origin of ["", ...devices.keys()]) messages(origin)
        }
        // Re-read pinned local sessions on startup as well as on lifecycle hints.
        // A local event must never select an external grant with the same ID.
        const selected = (grants ?? []).filter(g => g.owner ? changed || dirty.has(g.source)
          : g.identity && (!previous || localDirty.has(g.source)))
        const ready = config?.active && home && watching ? (grants ?? []).filter(g => g.ready) : []
        const settled = homeSettled
        const checks = ready.filter(g => (settled && deferred.has(g.source)) || armed.get(g.source) !== g.ready!.request ||
          selected.some(item => item.revision === g.revision))
        homeSettled = false
        armed = new Map(ready.map(g => [g.source, g.ready!.request]))
        for (const id of deferred) if (!armed.has(id)) deferred.delete(id)
        // A completion can precede the store notification that exposes the
        // registration. Reconcile it even if no lifecycle hint survived.
        for (const item of checks)
          if (!selected.includes(item)) selected.push(item)
        previous = key
        const externalIDs = new Set(external.map(g => g.source))
        dirty.clear()
        localDirty.clear()
        if (home && (settled || checks.length) && ready.length)
          await withdrawSuperseded(exe, home, ready, signal).catch(() => {})
        if (!home || (!selected.length && !checks.length)) continue
        const superseded = (source: string) => invalidated || (externalIDs.has(source) ? dirty : localDirty).has(source)
        const running = new Set<string>()
        if (selected.length) {
          const result = await Effect.runPromise(refreshSnapshot(exe,home,selected,true,superseded), { signal })
          if ("reason" in result && result.hold) throw Error("Snapshot changed")
          if ("observations" in result) for (const row of result.observations ?? [])
            if ("execution" in row && row.execution === "running") running.add(row.source)
        }
        if (checks.length) {
          // Registration itself runs inside an assistant turn. Its final refresh
          // can still advance generations. Wait for the assistant to finish.
          const here = await Effect.runPromise(local(), { signal })
          const execution = here && await Effect.runPromise(executionAt(here, home), { signal })
          if (!execution || execution === "unknown") throw Error("Cannot check assistant execution")
          if (execution === "running") {
            for (const item of checks) deferred.add(item.source)
            continue
          }
          // Refresh can revoke a step or change its generation. Never transfer it
          // to another assignment, even if the session ID has been reused.
          const fresh = Schema.decodeUnknownSync(sources)(await Effect.runPromise(run(exe,"--sources",home), { signal }))
          for (const item of checks) {
            deferred.delete(item.source)
            const grant = fresh?.find(g => g.revision === item.revision && g.ready?.request === item.ready!.request)
            if (!grant?.ready || running.has(grant.source) || superseded(grant.source) || signal.aborted) continue
            // A refused or uncertain delivery must not tear down other devices' streams.
            await dispatchReady(exe, home, grant, grant.ready, signal).catch(() => {})
          }
        }
        retry = 0
      }
    } catch {
      // Retry observation only. A consumed claim is absent from --sources.
      armed.clear()
      previous = ""
      if (!signal.aborted) {
        if (++retry >= 3) reconcileServices(new Map(), () => {})
        clearTimeout(timer)
        timer = setTimeout(() => schedule(), Math.min(30000, 100 * 2 ** Math.min(retry, 9)))
      }
    } finally { busy = false }
  }
  function schedule(delay = 25) {
    if (signal.aborted) return
    pending = true
    clearTimeout(timer)
    timer = setTimeout(() => void drain(), delay)
  }
  const directory = join(process.env.XDG_DATA_HOME || `${process.env.HOME}/.local/share`, "broski")
  let restart: ReturnType<typeof setTimeout>
  let failures = 0
  function observeStore() {
    if (signal.aborted) return
    const failed = () => {
      if (signal.aborted) return
      watching = false
      invalidate()
      restart = setTimeout(observeStore, Math.min(30000, 250 * 2 ** Math.min(failures++, 7)))
    }
    try {
      const files = watch(directory, { signal }, (_, name) => {
        // Reads touch -shm too. Reacting to it would make each check start the
        // next one. A commit also changes the database or its -wal file.
        if (!name || (name.startsWith("broski.db") && name !== "broski.db-shm")) {
          failures = 0
          schedule()
        }
      })
      files.once("error", () => { files.close(); failed() })
      watching = true
      invalidated = true
      schedule()
    } catch { failed() }
  }
  const stop = () => {
    lifetime.abort()
    clearTimeout(restart)
    for (const timer of retries.values()) clearTimeout(timer)
    watches.abort()
    clearTimeout(timer)
    reconcileServices(new Map(), () => {})
  }
  try { observeStore() } catch (cause) {
    stop()
    throw cause
  }
  // OpenCode unloads a folder after an hour without activity, and this monitor
  // stops with the last one. Loading the assistant's folder starts it again,
  // unless the plugin was turned off.
  const reload = () => {
    const home = assistant
    if (!home) return
    void Effect.runPromise(Effect.gen(function*() {
      const here = yield* local()
      const data = here && (yield* independent(here, home))
      if (data) yield* read(here, `location?location[directory]=${encodeURIComponent(data.location.directory)}`)
    }).pipe(Effect.timeout("10 seconds"), Effect.ignore))
  }
  const localChange = (id: string, completion = false) => {
    if (completion && id === assistant && armed.size) {
      homeSettled = true
      schedule()
      return
    }
    if (completion && !armed.has(id)) return
    localDirty.add(id)
    schedule()
  }
  return { stop, localChange, collect: () => messages(""), device, devices: () => [...devices].map(([origin, profile]) => ({ origin, profile })), reload }
}

export function subscribe(exe: string, connect: readonly Binding[] = []) {
  const key = JSON.stringify(connect)
  // Older builds only know `stop`, so a monitor they started won't match the
  // recorded one. Changed devices need a new monitor, and so does another CLI
  // path: an upgrade can delete the path that the running monitor calls.
  const running = runtime.monitor
  if (!runtime.stop || running?.stop !== runtime.stop || running.build !== build || running.exe !== exe || running.key !== key) {
    // If a step fails, leave no monitor registered. OpenCode reports this
    // plugin as failed and loads the previous one, which starts its own.
    const stop = runtime.stop
    runtime.stop = undefined
    runtime.monitor = undefined
    try {
      stop?.()
      if (poolBuild() !== build) installPool()
      const started = monitor(exe, connect)
      runtime.stop = started.stop
      runtime.monitor = { build, exe, key, ...started }
    } catch (cause) {
      throw Error("Broski could not replace its background monitor. Restart OpenCode.", { cause })
    }
  }
  runtime.users++
  let active = true
  return () => {
    if (!active) return
    active = false
    if (--runtime.users === 0) {
      runtime.stop?.()
      runtime.stop = undefined
      runtime.monitor?.reload?.()
    }
  }
}
