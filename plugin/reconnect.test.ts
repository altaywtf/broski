import { afterEach, beforeEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { clientFor, reconcileServices, settled } from "./service"

const profile = "fixture"
let root = ""
let config = ""
let previous: Record<"HOME" | "PATH", string | undefined>
let server: ReturnType<typeof Bun.serve> | undefined
let up = true
let attempts = 0

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "broski-reconnect-"))
  mkdirSync(join(root, "bin"))
  mkdirSync(join(root, ".config/fnox"), { recursive: true })
  config = join(root, ".config/fnox/config.toml")
  writeFileSync(config, "first", { mode: 0o600 })
  writeFileSync(join(root, "bin/fnox"), "#!/bin/sh\nsleep 0.1\necho fixture-password\n", { mode: 0o755 })
  // macOS checks a new script on its first launch, which can outlast the wait.
  execFileSync(join(root, "bin/fnox"))
  previous = { HOME: process.env.HOME, PATH: process.env.PATH }
  process.env.HOME = root
  process.env.PATH = `${root}/bin:${process.env.PATH}`
  up = true
  attempts = 0
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, fetch() {
    attempts++
    if (!up) return new Response(null, { status: 503 })
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "evt_fixture", type: "server.connected", data: {} })}\n\n`))
      },
    }), { headers: { "content-type": "text/event-stream" } })
  } })
})
afterEach(() => {
  reconcileServices(new Map(), () => {})
  server?.stop(true)
  for (const key of ["HOME", "PATH"] as const) {
    if (previous[key] === undefined) delete process.env[key]
    else process.env[key] = previous[key]
  }
  rmSync(root, { recursive: true, force: true })
})

const origin = () => `http://127.0.0.1:${server!.port}`
const binding = () => ({ origin: origin(), profile })
const connect = () => reconcileServices(new Map([[origin(), { profile, roots: new Set<string>() }]]), () => {})
const online = () => { try { clientFor(binding()); return true } catch { return false } }
const wait = async () => {
  const started = performance.now()
  await settled(binding(), new AbortController().signal)
  return performance.now() - started
}
const waitFor = async (condition: () => boolean, label: string) => {
  const deadline = performance.now() + 5000
  while (!condition()) {
    if (performance.now() > deadline) throw Error(`Timed out waiting for ${label}`)
    await Bun.sleep(5)
  }
}

test("a request waits for a connection that the monitor is about to open", async () => {
  setTimeout(connect, 100)
  await wait()
  expect(online()).toBe(true)
  expect(attempts).toBe(1)
})

test("a request between attempts reconnects without waiting for the backoff", async () => {
  up = false
  connect()
  // The pause after the third failure lasts a second.
  await waitFor(() => attempts === 3, "three failed attempts")
  await Bun.sleep(50)
  up = true
  expect(await wait()).toBeLessThan(700)
  expect(online()).toBe(true)
  expect(attempts).toBe(4)
})

test("a service that is really offline costs one new attempt, not the full wait", async () => {
  up = false
  connect()
  await waitFor(() => attempts === 3, "three failed attempts")
  await Bun.sleep(50)
  expect(await wait()).toBeLessThan(700)
  expect(online()).toBe(false)
  expect(attempts).toBe(4)
})

test("requests at the same time share one new attempt", async () => {
  up = false
  connect()
  await waitFor(() => attempts === 3, "three failed attempts")
  await Bun.sleep(50)
  await Promise.all([wait(), wait(), wait(), wait()])
  expect(attempts).toBe(4)
})

test("the wait is limited when nothing opens the connection", async () => {
  const elapsed = await wait()
  expect(elapsed).toBeGreaterThan(1900)
  expect(elapsed).toBeLessThan(3000)
})

test("a profile change during the password lookup connects once", async () => {
  connect()
  await Bun.sleep(40)
  writeFileSync(config, "second")
  await waitFor(online, "the connection")
  const deadline = performance.now() + 700
  while (performance.now() < deadline) {
    expect(online()).toBe(true)
    await Bun.sleep(5)
  }
  expect(attempts).toBe(1)
})
