"""Compile disposable helper faults from the same SDK and locked dependencies."""

import runpy

build = runpy.run_path("controls.py")["build"]
build("split", "main.ts", [
    ('''if (state.supervised) writeSync(1, '{"v":1,"event":"owned"}\\n')''',
     '''if (state.supervised) {
      writeSync(1, '{"v":1,')
      await Bun.write("/state/partial", "sent")
      while (!(await Bun.file("/state/resume").exists())) await Bun.sleep(10)
      writeSync(1, '"event":"owned"}\\n')
    }'''),
])
build("answered", "turns.ts", [
    ('send(frame, { event: "answer", text, input: input.id })', 'return'),
])
build("history", "host.ts", [
    ('import { join }', 'import { appendFileSync } from "node:fs"\nimport { join }'),
    ('const frame = next.value', '''const frame = next.value
      appendFileSync("/state/frames", `${frame.attempt} ${frame.op}\\n`)
      if (frame.op === "status") {
        if (!(yield* Effect.promise(() => Bun.file("/state/restarted").exists()))) continue
        while (!(yield* Effect.promise(() => Bun.file("/state/resume").exists()))) yield* Effect.sleep(5)
      }'''),
])
build("buffered", "turns.ts", [
    ('import { writeSync }', 'import { writeFileSync, writeSync }'),
    ('send(frame, { event: "answer", text, input: input.id })', '''for (let i = 0; i < 5; i++)
      send({ ...frame, audience: "foreign" }, { event: "answer", text: "obsolete", input: input.id })
    send(frame, { event: "answer", text, input: input.id })
    writeFileSync("/state/answered", frame.prompt)'''),
])
build("live", "main.ts", [
    ('await run(state)', r'''writeSync(1, "{}\r\n")
    await Bun.write("/state/malformed", "sent")
    await Bun.sleep(60000)'''),
])
build("prepared", "turns.ts", [
    ('return send(frame, { event: "prepared", session, prompt })', 'return'),
])
build("fenced", "turns.ts", [
    ('return send(frame, { event: "prepared", session, prompt })',
     '''yield* Effect.promise(() => Bun.write("/state/prepared", prompt))
      return'''),
    ('return send(frame, { event: "reconciled", call: frame.call, receipt: frame.receipt })',
     '''while (!(yield* Effect.promise(() => Bun.file("/state/resume").exists()))) yield* Effect.sleep(5)
      send(frame, { event: "reconciled", call: frame.call, receipt: frame.receipt })
      yield* Effect.promise(() => Bun.write("/state/replied", frame.receipt))
      return'''),
])
build("undelivered", "turns.ts", [
    ('send(active.frame, { event: "proposal", tool: "record", call })',
     ''),
])
build("lost", "turns.ts", [
    ('send(frame, { event: "interrupt", interrupted: first.interrupted })',
     '''send({ ...frame, request: "dispatch" + frame.attempt.slice(1) },
             { event: "answer", text: "obsolete" })
        yield* Effect.never'''),
])
build("foreign", "turns.ts", [
    ('send(frame, { event: "accepted", input: id })',
     '''send(frame, { event: "accepted", input: id })
        send({ ...frame, audience: "foreign" }, { event: "answer", text: "obsolete" })
        send(frame, { event: "confirmed", receipt: "forged" })'''),
])
for name, line in [("eof", ""), ("crlf", "{}\\r\\n"), ("truncated", "{"), ("oversized", "x" * 4096)]:
    build(name, "main.ts", [
        ('await run(state)', f'writeSync(1, "{line}"); process.exit(0)'),
    ])
