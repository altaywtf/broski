import { Effect, Schema } from "effect"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import { createInterface } from "node:readline"

const binary = Schema.decodeUnknownSync(Schema.String)(process.env.BROSKI)
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  v: Schema.Number, kind: Schema.String, id: Schema.Number, owner: Schema.Number,
  attempt: Schema.Number, revision: Schema.Number, text: Schema.String,
})))
const delivery = { source: "pipe", account: "a", deadline: 42, text: "inspect" }

export function intake(cwd: string, id: number, case_id = 1, expected = id - 1) {
  const result = spawnSync(binary, ["--intake", "local"], {
    cwd, env: { HOME: cwd }, timeout: 3000, encoding: "utf8",
    input: id ? JSON.stringify({ ...delivery, case_id, id, expected }) + "\n" : "",
  })
  if (result.status !== 0) throw result.error ?? new Error(result.stderr)
  const receipt = Schema.fromJsonString(Schema.Struct({ kind: Schema.String }))
  if (id && Schema.decodeUnknownSync(receipt)(result.stdout).kind !== "queued") throw new Error(result.stdout)
}

export async function start(cwd: string, controlled = false) {
  const child = spawn(binary, [controlled ? "--daemon-test" : "--daemon", "local"], {
    cwd, env: { HOME: cwd }, stdio: ["pipe", "pipe", "inherit"],
  })
  const exit = once(child, "exit")
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function read() {
    const line = await Effect.runPromise(Effect.promise(() => lines.next()).pipe(Effect.timeout("3 seconds")))
    if (line.done) throw new Error("unexpected EOF")
    return decode(line.value)
  }
  const ready = await read()
  if (ready.kind !== "ready") throw new Error(ready.kind)
  return {
    async send(op: string, attempt: number, revision = 1, sent = false, id = revision) {
      const exact = op === "approve" || op === "send"
      child.stdin.write(JSON.stringify({
        v: 1, op, owner: ready.owner, id, revision, attempt,
        destination: exact ? "private" : "",
        text: exact ? delivery.text : op === "claim" || op === "authorize_refresh" ? "" : op,
      }) + "\n")
      const result = await read()
      if (result.kind === "admitted") {
        const saved = await read()
        if (saved.kind !== "saved" || saved.id !== id) throw new Error("missing saved stop")
        if (sent) {
          const interrupt = await read()
          if (interrupt.kind !== "interrupt" || interrupt.id !== 1 ||
              interrupt.revision !== 1 || !interrupt.attempt) throw new Error("missing interruption")
        }
      }
      return result
    },
    async kill() {
      child.kill("SIGKILL")
      if ((await exit)[1] !== "SIGKILL") throw new Error("daemon exited early")
    },
  }
}
