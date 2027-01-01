import { afterAll, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { collectMessages } from "./messages"

const dir = mkdtempSync(join(tmpdir(), "broski-messages-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const exe = join(dir, "broski")
writeFileSync(exe, `#!/bin/sh\necho '{"id":"ses_new","worker":null,"coordinator":null,"projects":[]}'\n`, { mode: 0o755 })
// Nothing listens here, so any attempt to collect fails.
const device = { origin: "https://127.0.0.1:1", profile: "fixture" }
const collect = (home: string) => Effect.runPromise(collectMessages(exe, home, device)).then(() => "left waiting", () => "collected")

test("messages wait when another conversation has become the assistant", async () => {
  expect(await collect("ses_new")).toBe("collected")
  expect(await collect("ses_old")).toBe("left waiting")
})
