import { AbsolutePath, Location, OpenCode, Session } from "@opencode/sdk/effect"
import { Effect, Schema } from "effect"
import { join } from "node:path"
import { endpoint, model, sessionHeader, synthetic } from "./synthetic"
import { control, openJournal, propose, running, send } from "./turns"

const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/))
const version = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
const fields = {
  v: Schema.Literal(1), request: id, instance: id, case: id,
  revision: version, attempt: id, audience: id, evidence: version,
}
const bound = { ...fields, session: id }
const turn = { ...bound, prompt: id }
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))
const protocol = Schema.Union([
  Schema.Struct({ ...fields, op: Schema.Literal("create") }),
  Schema.Struct({ ...bound, op: Schema.Literal("resume") }),
  Schema.Struct({ ...fields, op: Schema.Literal("prepare"), session: Schema.optional(id) }),
  Schema.Struct({ ...turn, op: Schema.Literal("dispatch"), text }),
  Schema.Struct({ ...turn, op: Schema.Literal("steer"), text, input: id }),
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
  home: string; instance: string; database: string; directory: string; synthetic: boolean; journal: string
}) {
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = join(state.home, "private")
    const journal = state.synthetic ? yield* openJournal(state.journal, state.directory) : undefined
    const host = yield* OpenCode.create({
      database: { path: state.database },
      config: { directory, project: false, claude: false },
      instructions: { claude: false },
      fs: { filewatcher: false, fff: false },
      models: { fetch: false, snapshot: false },
      plugins: journal ? [synthetic((session, call) => propose(journal, session, call))] : [],
      fetch: async (url, init) => {
        if (!journal || String(url) !== endpoint + "/v1/chat/completions" || init?.method !== "POST") throw Error()
        const headers = new Headers(init.headers)
        const session = headers.get(sessionHeader)
        headers.delete(sessionHeader)
        if (!session || !running(journal, session)) throw Error()
        return fetch(url, { ...init, headers, redirect: "error" })
      },
      log: { emit: () => {} },
    })
    const location = Location.Ref.make({ directory: AbsolutePath.make(state.directory) })
    const entries = yield* host.config.get({ location })
    if (entries.length !== 1 || entries[0].type !== "directory" || entries[0].path !== directory) throw Error()
    if ((yield* host.plugin.list({ location })).data.some(p => !journal || p.id !== "broski.synthetic")) throw Error()
    const input = frames()
    while (true) {
      const next = yield* Effect.promise(() => input.next())
      if (next.done) return
      const frame = next.value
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
          location, metadata: { binding, synthetic: state.synthetic },
          ...(journal ? { model, title: "Synthetic turn" } : {}),
        })
        : !frame.session ? undefined : yield* host.sessions.get({ sessionID: Session.ID.make(frame.session) }).pipe(
          Effect.catchTag("Session.NotFoundError", () => Effect.succeed(undefined)),
        )
      if (!session || session.metadata?.binding !== binding || session.location.directory !== state.directory ||
          (session.metadata.synthetic ?? false) !== state.synthetic ||
          session.parentID || (frame.op !== "create" && session.id !== frame.session) ||
          (journal && (session.model?.id !== model.id || session.model.providerID !== model.providerID))) {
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
