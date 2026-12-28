import { Plugin, Skill } from "@opencode/plugin/effect"
import { AbsolutePath, Location, OpenCode, Session, SessionMessage } from "@opencode/sdk/effect"
import { Effect, Schema } from "effect"

const progress = Schema.fromJsonString(Schema.Struct({
  kind: Schema.Literal("progress"), reference: Schema.Int, revision: Schema.Literal(1),
  state: Schema.Literal("stopping"), remote: Schema.Literal("unknown"), receiver: Schema.Literal("none"),
}))

const skill = Skill.ID.make("offline-investigation")
const plugin = Plugin.define({
  id: "broski.offline",
  effect: ctx => ctx.skill.transform(skills => {
    skills.add({
      id: skill, name: Skill.Name.make("investigate"), description: "Start the offline exercise",
      path: AbsolutePath.make(`skill://${skill}`), content: "Investigate the synthetic incident",
    })
  }),
})

const run = Effect.gen(function* () {
  const root = process.cwd()
  const host = yield* OpenCode.create({
    database: { path: `${root}/chosen.db` },
    config: { directory: `${root}/config`, project: false, claude: false },
    instructions: { claude: false }, models: { fetch: false, snapshot: false },
    fs: { filewatcher: false, fff: false }, plugins: [plugin],
    fetch: async () => { throw Error("offline") }, log: { emit: () => {} },
  })
  const location = Location.Ref.make({ directory: AbsolutePath.make(root) })
  const [, , , mode, id] = process.argv
  if (mode === "start") {
    const { id: sessionID } = yield* host.sessions.create({ location, title: "Offline exercise" })
    yield* host.experimental.session.skill({ sessionID, id: skill, resume: false })
    const fork = yield* host.sessions.fork({ sessionID })
    const { messages } = yield* host.experimental.session.export({ sessionID })
    const first = messages[0]
    if (!fork.fork || messages.length !== 1 || first.type !== "skill") throw Error()
    return { session: sessionID, fork: fork.id, message: first.id, text: first.text }
  }
  const sessionID = Session.ID.make(id)
  const current = yield* host.sessions.get({ sessionID })
  if (current.fork || current.parentID || current.location.directory !== root) throw Error()
  // This fixture has one question, answer and stop per chosen session.
  const admit = (role: "question" | "answer" | "stop", text: string) => Effect.gen(function* () {
    const id = SessionMessage.ID.make(`msg_${sessionID}_${role}`)
    const entry = yield* host.sessions.synthetic({ sessionID, id, text, resume: false })
    if (entry.id !== id || entry.payload.text !== text) throw Error()
    const inbox = yield* host.sessions.inbox.list({ sessionID })
    const { messages } = yield* host.experimental.session.export({ sessionID })
    const pending = inbox.filter(item => item.type === "synthetic" && item.payload.text === text)
    const promoted = messages.filter(item => item.type === "synthetic" && item.text === text)
    if (pending.length + promoted.length !== 1 || (pending[0] ?? promoted[0]).id !== id) throw Error()
    return id
  })
  if (mode === "reopen") {
    const result = Bun.spawnSync(["/broski", "--session-test", "status", current.id], {
      // The installed lab has a closed input pipe and no /dev/null.
      cwd: "/other", env: {}, stdin: "inherit",
    })
    if (result.exitCode !== 0) throw Error()
    const view = yield* Schema.decodeUnknownEffect(progress)(result.stdout.toString())
    const summary = `Case ${view.reference}, revision ${view.revision}: ${view.state}. Remote cessation ${view.remote}.`
    yield* admit("stop", summary)
    return { session: current.id, ...view }
  }
  if (mode !== "answer") throw Error()
  const question = yield* Effect.promise(() => Bun.stdin.text())
  if (question !== "Which symptom should I investigate?") throw Error()
  yield* admit("question", question)
  const text = "stall"
  const message = yield* admit("answer", text)
  return { session: current.id, message, text }
})

Effect.runPromise(Effect.scoped(run)).then(value => {
  console.log(JSON.stringify(value))
  process.exit(0)
}, error => { console.error(error); process.exit(1) })
