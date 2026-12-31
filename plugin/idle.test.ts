import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { subscribe } from "./projects"

let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.(); cleanup = undefined })

// Reading a WAL store touches its -shm file, which the monitor's directory
// watch also sees. The fake CLI reads a real store to reproduce that.
test("the monitor's own reads don't wake it, but a saved change does", async () => {
  const root = mkdtempSync(join(tmpdir(), "broski-idle-"))
  const keys = ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME"] as const
  const previous = keys.map(key => process.env[key])
  let stop: (() => void) | undefined
  cleanup = () => {
    stop?.()
    keys.forEach((key, index) => {
      const value = previous[index]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    })
    rmSync(root, { recursive: true, force: true })
  }
  mkdirSync(join(root, "data/broski"), { recursive: true })
  Object.assign(process.env, { HOME: root, XDG_DATA_HOME: join(root, "data"), XDG_CONFIG_HOME: join(root, "config") })
  const store = join(root, "data/broski/broski.db"), log = join(root, "calls.log"), exe = join(root, "broski-fixture")
  const save = (sql: string) => { using db = new Database(store); db.run("PRAGMA journal_mode=WAL"); db.run(sql) }
  save("CREATE TABLE t(a)")
  writeFileSync(exe, `#!${process.execPath}
import { Database } from "bun:sqlite"
import { appendFileSync } from "node:fs"
const db = new Database(${JSON.stringify(store)}, { readonly: true })
db.query("SELECT count(*) FROM t").get()
db.close()
appendFileSync(${JSON.stringify(log)}, process.argv[2] + "\\n")
process.stdout.write("null")
`, { mode: 0o755 })
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").split("\n").length - 1 : 0
  const waitFor = async (condition: () => boolean, label: string) => {
    const deadline = Date.now() + 5000
    while (!condition()) {
      if (Date.now() > deadline) throw Error(`Timed out waiting for ${label}`)
      await Bun.sleep(10)
    }
  }
  stop = subscribe(exe)
  await waitFor(() => calls() > 0, "the first check")
  await Bun.sleep(500)
  const settled = calls()
  await Bun.sleep(1000)
  expect(calls() - settled).toBe(0)
  save("INSERT INTO t VALUES(1)")
  await waitFor(() => calls() > settled, "a check after a saved change")
}, 15000)
