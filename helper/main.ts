import {
  closeSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, writeFileSync, writeSync,
} from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"

function start() {
  process.umask(0o077)
  for (const key of Object.keys(process.env)) delete process.env[key]
  const [, , root, instance] = process.argv
  const extensions = process.argv[5] ?? "[]"
  const supervised = (process.argv.length === 5 || process.argv.length === 6) &&
    process.argv[4] === "--supervised" && extensions.length <= 4096
  const synthetic = supervised || (process.argv.length === 5 && process.argv[4] === "--synthetic")
  if ((!synthetic && process.argv.length !== 4) || !/^[A-Za-z0-9_-]{1,64}$/.test(instance)) throw Error()
  if (process.platform !== "linux" || lstatSync("/etc/opencode", { throwIfNoEntry: false })) throw Error()
  if (synthetic) {
    const interfaces = readFileSync(supervised ? 3 : "/proc/net/dev", "utf8").trimEnd().split("\n").slice(2)
    if (supervised) closeSync(3)
    if (interfaces.length !== 1 || !interfaces[0].trimStart().startsWith("lo:")) throw Error()
  }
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
  const lockPath = join(root, "ownership.db")
  for (const suffix of ["", "-journal", "-wal", "-shm"]) privatePath(lockPath + suffix, false)
  const lock = new Database(lockPath, { create: true })
  lock.exec("PRAGMA journal_mode=MEMORY; PRAGMA busy_timeout=0; BEGIN EXCLUSIVE")
  const identity = join(root, "instance")
  const database = join(root, "sessions.db")
  const journal = join(root, "turns.db")
  if (!privatePath(identity, false)) {
    if (privatePath(database, false) || privatePath(journal, false)) throw Error()
    const pending = join(root, "instance.pending")
    if (privatePath(pending, false)) rmSync(pending)
    writeFileSync(pending, instance, { flag: "wx", flush: true })
    renameSync(pending, identity)
  }
  if (readFileSync(identity, "utf8") !== instance) throw Error()
  for (const file of [database, journal]) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) privatePath(file + suffix, false)
  }
  const directory = join(root, "workspace")
  if (!privatePath(directory, true)) mkdirSync(directory)
  const ownerFile = join(root, "active-home")
  const pendingHome = join(root, "active-home.pending")
  if (privatePath(ownerFile, false)) {
    const [name, device, inode] = readFileSync(ownerFile, "utf8").split(":")
    if (!/^home-[a-zA-Z0-9]{6}$/.test(name)) throw Error()
    const abandoned = join(root, name)
    if (privatePath(abandoned, true)) {
      const stat = lstatSync(abandoned, { bigint: true })
      if (`${stat.dev}` !== device || `${stat.ino}` !== inode) throw Error()
      rmSync(abandoned, { recursive: true })
    }
  }
  if (privatePath(pendingHome, false)) rmSync(pendingHome)
  const home = mkdtempSync(join(root, "home-"))
  const stat = lstatSync(home, { bigint: true })
  writeFileSync(pendingHome, `${home.slice(root.length + 1)}:${stat.dev}:${stat.ino}`, { flag: "wx", flush: true })
  renameSync(pendingHome, ownerFile)
  process.chdir(directory)
  Object.assign(process.env, {
    HOME: home, PATH: join(home, "bin"), TMPDIR: home, XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
  })
  return { home, instance, database, directory, synthetic, journal, ownerFile, supervised, lock, extensions }
}

async function main() {
  const startup = start()
  try {
    const { loadExtensions } = await import("./registry")
    const state = { ...startup, extensions: await loadExtensions(startup.extensions) }
    if (state.extensions.rejected.length) {
      writeSync(1, JSON.stringify({ v: 1, event: "owned", incompatible: state.extensions.rejected }) + "\n")
    } else if (state.supervised) writeSync(1, '{"v":1,"event":"owned"}\n')
    const { run } = await import("./host")
    await run(state)
  } finally {
    rmSync(startup.home, { recursive: true, force: true })
    rmSync(startup.ownerFile)
    startup.lock.close()
  }
}

main().then(() => process.exit(0), () => {
  writeSync(2, "helper unavailable\n")
  process.exit(1)
})
