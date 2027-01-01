import { afterAll, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { device as install } from "./device"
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

test("an older message is delivered and a broken one doesn't hold up the rest", async () => {
  const message = (id: string) => ({ key: `outbox/${id}`, id, text: id, session: "ses_sender", title: "Sender", created: 1, host: "fixture" })
  let outbox: { key: string, id?: string, urgent?: boolean }[] = [
    { key: "outbox/broken" }, { ...message("msg_bad"), id: "not a message ID" }, message("msg_older"), { ...message("msg_urgent"), urgent: true },
  ]
  const delivered: { id: string, delivery: string }[] = []
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request): Promise<Response> {
    const path = new URL(request.url).pathname
    if (path === "/api/info") return Response.json({ version: "1.2.3", pid: process.pid, hostname: "fixture", urls: [new URL(request.url).origin], paths: { tmp: "/tmp" } })
    if (path === "/api/session/ses_new") return Response.json({ data: { id: "ses_new", projectID: "prj_fixture", location: { directory: "/fixture" }, time: { created: 1 } } })
    const body = await request.json() as { id: string, delivery: string, input: { keys: string[] } }
    if (path === "/api/rpc/broski/collect") return Response.json({ output: { messages: outbox } })
    if (path === "/api/rpc/broski/delivered") {
      outbox = outbox.filter(({ key }) => !body.input.keys.includes(key))
      return Response.json({ output: {} })
    }
    delivered.push({ id: body.id, delivery: body.delivery })
    return Response.json({ data: {} })
  } })
  const state = process.env.XDG_STATE_HOME
  try {
    process.env.XDG_STATE_HOME = dir
    mkdirSync(join(dir, "opencode"), { mode: 0o700 })
    writeFileSync(join(dir, "opencode", "service.json"), JSON.stringify({
      id: "fixture", version: "1.2.3", url: server.url.origin, pid: process.pid, password: "fixture",
    }), { mode: 0o600 })
    await Effect.runPromise(collectMessages(exe, "ses_new"))
  } finally {
    if (state === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = state
    await server.stop(true)
  }
  expect(delivered).toEqual([{ id: "msg_older", delivery: "queue" }, { id: "msg_urgent", delivery: "steer" }])
  expect(outbox.map(({ key }) => key)).toEqual(["outbox/broken", "outbox/msg_bad"])
})

test("a plugin that finishes loading asks to be collected from", async () => {
  // The first collection reaches OpenCode's default folder before the plugin is loaded there.
  const steps: string[] = []
  await install({
    rpc: { register: async () => (steps.push("ready"), { events: { emit: async () => {} }, dispose: async () => {} }) },
    tool: { transform: async () => {}, hook: async () => {} }, session: { hook: async () => {} },
  } as unknown as Plugin.Context, () => steps.push("collect"))
  expect(steps).toEqual(["ready", "collect"])
})
