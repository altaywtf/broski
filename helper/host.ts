import { AbsolutePath, Location, OpenCode, Session } from "@opencode/sdk/effect"
import { Effect, Schema } from "effect"
import { join } from "node:path"
import { inputHeader, kindHeader, matches, pin, select, sessionHeader, synthetic, wireModel } from "./synthetic"
import { control, current, openJournal, propose, send } from "./turns"
import type { Extensions } from "./registry"

const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/))
const version = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
const fields = {
  v: Schema.Literal(1), request: id, instance: id, case: id,
  revision: version, attempt: id, audience: id, evidence: version,
  provider: Schema.optional(id), model: Schema.optional(id),
}
const bound = { ...fields, session: id }
const turn = { ...bound, prompt: id }
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))
const protocol = Schema.Union([
  Schema.Struct({ ...fields, op: Schema.Literal("create"), autoTitle: Schema.optional(Schema.Boolean) }),
  Schema.Struct({ ...bound, op: Schema.Literal("resume") }),
  Schema.Struct({ ...fields, op: Schema.Literal("prepare"), session: Schema.optional(id) }),
  Schema.Struct({ ...turn, op: Schema.Literal("dispatch"), text }),
  Schema.Struct({ ...turn, op: Schema.Literal("steer"), text, input: id }),
  Schema.Struct({ ...turn, op: Schema.Literal("permit"), input: id, ticket: version, route: id }),
  Schema.Struct({ ...turn, op: Schema.Literals(["reserve", "stop", "status"]) }),
  Schema.Struct({ ...turn, op: Schema.Literal("reconcile"), call: id, receipt: id }),
])
export type Frame = typeof protocol.Type
const decode = Schema.decodeUnknownSync(protocol, { onExcessProperty: "error" })

async function* frames() {
  const buffer = Buffer.alloc(4096)
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let size = 0
  for await (const chunk of Bun.stdin.stream()) {
    for (const byte of chunk) {
      if (byte === 10) {
        if (size === 0 || buffer[size - 1] === 13) throw Error()
        yield decode(JSON.parse(utf8.decode(buffer.subarray(0, size))))
        size = 0
      } else {
        if (size === buffer.length) throw Error()
        buffer[size++] = byte
      }
    }
  }
  if (size) throw Error()
}

export function run(state: {
  home: string; instance: string; database: string; directory: string; synthetic: boolean; journal: string; supervised: boolean
  extensions: Extensions
}) {
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = join(state.home, "private")
    const { extensions } = state
    const journal = state.synthetic ? yield* openJournal(state.journal, state.directory, extensions.skills) : undefined
    const permits = new Map<number, (frame: Extract<Frame, { op: "permit" }>) => void>()
    let sequence = 0
    const host = yield* OpenCode.create({
      database: { path: state.database },
      config: { directory, project: false, claude: false },
      instructions: { claude: false },
      fs: { filewatcher: false, fff: false },
      models: { fetch: false, snapshot: false },
      plugins: journal ? [
        synthetic(session => current(journal, session), (session, call) => propose(journal, session, call), extensions),
        ...extensions.plugins.map(({ create, proposal }) => create(proposal
          ? (session, call) => propose(journal, session, call, proposal) : undefined)),
      ] : [],
      fetch: async (url, init) => {
        if (!journal || init?.method !== "POST") throw Error()
        const headers = new Headers(init.headers)
        const session = headers.get(sessionHeader)
        headers.delete(sessionHeader)
        const kind = headers.get(kindHeader)
        const primary = headers.get(inputHeader)
        headers.delete(inputHeader)
        if (!session || !kind || !["primary", "title", "generate", "compaction"].includes(kind)) throw Error()
        const selected = current(journal, session)
        if (!selected || String(url) !== selected.endpoint + "/v1/chat/completions") throw Error()
        if (headers.get("authorization") !== selected.authorization || wireModel(init.body) !== selected.ref.id) throw Error()
        const active = journal.live.get(session)
        if (!active || (kind === "title" && active.titleSent)) throw Error()
        if (kind === "title") active.titleSent = true
        const signal = kind === "primary" ? init.signal :
          init.signal ? AbortSignal.any([init.signal, active.transport.signal]) : active.transport.signal
        if (state.supervised) {
          const frame = active.frame
          const input = kind === "primary" ? primary : frame.prompt
          if (!input || input !== active.intent || permits.size >= 64) throw Error()
          const ticket = ++sequence
          const abort = AbortSignal.any([active.transport.signal, AbortSignal.timeout(10000), ...(signal ? [signal] : [])])
          try {
            const route = await new Promise<string>((resolve, reject) => {
              abort.throwIfAborted()
              abort.addEventListener("abort", () => reject(Error()), { once: true })
              permits.set(ticket, permit => {
                if (permit.request !== frame.request || permit.instance !== frame.instance || permit.case !== frame.case ||
                    permit.revision !== frame.revision || permit.attempt !== frame.attempt || permit.audience !== frame.audience ||
                    permit.evidence !== frame.evidence || permit.session !== frame.session || permit.prompt !== frame.prompt ||
                    permit.input !== input || pin(permit) !== pin(frame)) return reject(Error())
                if (!permit.route.startsWith(`${ticket}_`)) return reject(Error())
                resolve(permit.route)
              })
              send(frame, { event: "admit", ticket, input, kind })
            })
            url = `http://127.0.0.1:18475/${route}`
          } finally {
            permits.delete(ticket)
          }
          abort.throwIfAborted()
          if (journal.live.get(session) !== active || active.intent !== input || !current(journal, session)) throw Error()
        }
        const response = await fetch(url, { ...init, headers, signal, redirect: "error" })
        if (!response.ok && kind !== "title") {
          active.failure = response.status === 429 ? "quota" : "unavailable"
        }
        return response
      },
      log: { emit: () => {} },
    })
    const location = Location.Ref.make({ directory: AbsolutePath.make(state.directory) })
    const entries = yield* host.config.get({ location })
    if (entries.length !== 1 || entries[0].type !== "directory" || entries[0].path !== directory) throw Error()
    if ((yield* host.plugin.list({ location })).data.some(p => !journal ||
      (p.id !== "broski.synthetic" && !extensions.plugins.some(plugin => plugin.id === p.id)))) throw Error()
    const input = frames()
    while (true) {
      const next = yield* Effect.promise(() => input.next())
      if (next.done) return
      const frame = next.value
      if (frame.op === "permit") {
        if (!state.supervised) throw Error()
        permits.get(frame.ticket)?.(frame)
        continue
      }
      const selected = select(frame)
      const local = frame.op === "resume" || (frame.op === "create" && !frame.autoTitle)
      if (journal ? !selected : !local || frame.provider || frame.model) {
        send(frame, { event: "rejected" })
        continue
      }
      if (frame.instance !== state.instance) {
        if (journal) {
          send(frame, { event: "rejected" })
          continue
        }
        throw Error()
      }
      const binding = JSON.stringify([
        frame.instance, frame.case, frame.revision, frame.attempt, frame.audience, frame.evidence,
      ])
      if ("prompt" in frame) {
        if (!journal) throw Error()
        yield* control(host, journal, frame, binding)
        continue
      }
      const session = frame.op === "create"
        ? yield* host.sessions.create({
          location, metadata: { binding, synthetic: state.synthetic, ...(selected ? { pin: pin(frame) } : {}) },
          ...(selected ? { model: selected.ref, title: frame.autoTitle ? undefined : "Synthetic turn" } : {}),
        })
        : !frame.session ? undefined : yield* host.sessions.get({ sessionID: Session.ID.make(frame.session) }).pipe(
          Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)),
        )
      if (!session || session.metadata?.binding !== binding || session.location.directory !== state.directory ||
          (session.metadata.synthetic ?? false) !== state.synthetic ||
          session.parentID || (frame.op !== "create" && session.id !== frame.session) ||
          (journal && (!matches(session.model, frame) || session.metadata.pin !== pin(frame)))) {
        if (!journal) throw Error()
        send(frame, { event: "rejected" })
        continue
      }
      if (frame.op === "prepare") {
        if (!journal) throw Error()
        yield* control(host, journal, frame, binding)
      } else send(frame, { session: session.id })
    }
  })))
}
