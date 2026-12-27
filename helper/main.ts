import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, writeFileSync, writeSync,
} from "node:fs"
import { join } from "node:path"

function start() {
  process.umask(0o077)
  for (const key of Object.keys(process.env)) delete process.env[key]
  const [, , root, instance] = process.argv
  if (process.argv.length !== 4 || !/^[A-Za-z0-9_-]{1,64}$/.test(instance)) throw Error()
  if (process.platform !== "linux" || lstatSync("/etc/opencode", { throwIfNoEntry: false })) throw Error()
  if (![0, 1].every(fd => /^pipe:\[\d+\]$/.test(readlinkSync(`/proc/self/fd/${fd}`)))) throw Error()
  const owner = process.getuid?.()
  const privatePath = (path: string, directory: boolean) => {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return false
    if (stat.uid !== owner || (stat.mode & 0o077) ||
        !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)) throw Error()
    return true
  }
  if (!privatePath(root, true) || root !== realpathSync(root)) throw Error()
  const identity = join(root, "instance")
  const database = join(root, "sessions.db")
  if (!privatePath(identity, false)) {
    if (privatePath(database, false)) throw Error()
    const staging = mkdtempSync(join(root, "init-"))
    try {
      const pending = join(staging, "instance")
      writeFileSync(pending, instance, { flag: "wx", flush: true })
      renameSync(pending, identity)
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }
  if (readFileSync(identity, "utf8") !== instance) throw Error()
  for (const suffix of ["", "-wal", "-shm", "-journal"]) privatePath(database + suffix, false)
  const directory = join(root, "workspace")
  if (!privatePath(directory, true)) mkdirSync(directory)
  const home = mkdtempSync(join(root, "home-"))
  process.chdir(directory)
  Object.assign(process.env, {
    HOME: home, PATH: join(home, "bin"), TMPDIR: home, XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
  })
  return { home, instance, database, directory }
}

async function main() {
  const state = start()
  try {
    const { run } = await import("./host")
    await run(state)
  } finally {
    rmSync(state.home, { recursive: true, force: true })
  }
}

main().then(() => process.exit(0), () => {
  writeSync(2, "helper unavailable\n")
  process.exit(1)
})
