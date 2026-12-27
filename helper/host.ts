import { AbsolutePath, Location, OpenCode, Session } from "@opencode/sdk/effect"
import { Effect, Schema } from "effect"
import { writeSync } from "node:fs"
import { join } from "node:path"

const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/))
const version = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
const fields = {
  v: Schema.Literal(1), request: id, instance: id, case: id,
  revision: version, attempt: id, audience: id, evidence: version,
}
const decode = Schema.decodeUnknownSync(Schema.Union([
  Schema.Struct({ ...fields, op: Schema.Literal("create") }),
  Schema.Struct({ ...fields, op: Schema.Literal("resume"), session: id }),
]), { onExcessProperty: "error" })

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

export function run(state: { home: string; instance: string; database: string; directory: string }) {
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = join(state.home, "private")
    const host = yield* OpenCode.create({
      database: { path: state.database },
      config: { directory, project: false, claude: false },
      instructions: { claude: false },
      fs: { filewatcher: false, fff: false },
      models: { fetch: false, snapshot: false },
      fetch: async () => { throw Error() },
      log: { emit: () => {} },
    })
    const location = Location.Ref.make({ directory: AbsolutePath.make(state.directory) })
    const entries = yield* host.config.get({ location })
    if (entries.length !== 1 || entries[0].type !== "directory" || entries[0].path !== directory) throw Error()
    if ((yield* host.plugin.list({ location })).data.length) throw Error()
    const input = frames()
    while (true) {
      const next = yield* Effect.promise(() => input.next())
      if (next.done) return
      const frame = next.value
      if (frame.instance !== state.instance) throw Error()
      const binding = JSON.stringify([
        frame.instance, frame.case, frame.revision, frame.attempt, frame.audience, frame.evidence,
      ])
      const session = frame.op === "create"
        ? yield* host.sessions.create({ location, metadata: { binding } })
        : yield* host.sessions.get({ sessionID: Session.ID.make(frame.session) })
      if (session.metadata?.binding !== binding || session.location.directory !== state.directory ||
          session.parentID || (frame.op === "resume" && session.id !== frame.session)) throw Error()
      const reply = Buffer.from(JSON.stringify({ v: 1, request: frame.request, session: session.id }) + "\n")
      if (reply.length > 4096 || writeSync(1, reply) !== reply.length) throw Error()
    }
  })))
}
