import { expect, spyOn, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { device } from "./device"

type Collect = (input: { assistant: string, adopted?: number, host?: string }) => Promise<{ messages: unknown[], taken?: string }>
const install = async () => {
  const kept = new Map<string, unknown>([["outbox/1", { id: "msg_1" }]])
  let collect: Collect | undefined
  let note: ((input: object) => Promise<unknown>) | undefined
  const hooks: Record<string, (event: { sessionID: string, messages: { text: string }[] }) => Promise<void>> = {}
  await device({
    rpc: { register: async (_: unknown, methods: { collect: Collect, note: typeof note }) => {
      ({ collect, note } = methods)
      return { events: { emit: async () => {} }, dispose: async () => {} }
    } },
    storage: {
      get: async (key: string) => kept.get(key), set: async (key: string, value: unknown) => void kept.set(key, value),
      remove: async (key: string) => void kept.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({ entries: [...kept].flatMap(([key, value]) => key.startsWith(prefix) ? [{ key, value }] : []) }),
    },
    tool: { transform: async () => {} }, session: { hook: async (name: string, run: typeof hooks[string]) => void (hooks[name] = run) },
  } as unknown as Plugin.Context)
  return {
    kept,
    ask: async (adopted?: number, host?: string) => {
      const { messages, taken } = await collect!({ assistant: "Juno", adopted, host })
      return taken === undefined ? messages.length : taken
    },
    note: (session: string, id: string) => note!({ session, id, text: id }),
    step: async (sessionID: string) => {
      const messages: { text: string }[] = []
      await hooks["experimental.step"]({ sessionID, messages })
      return messages.map(({ text }) => text)
    },
  }
}

test("a conversation reads its notes together, in order and once", async () => {
  const { note, step, kept } = await install()
  const clock = spyOn(Date, "now")
  try {
    for (const [at, id] of ["msg_b", "msg_a"].entries()) { clock.mockReturnValue(at); await note("ses_one", id) }
    await note("ses_one", "msg_a")
    await note("ses_other", "msg_c")
    expect(await step("ses_one")).toEqual(["msg_b", "msg_a"])
    await note("ses_one", "msg_a")
    expect(await step("ses_one")).toEqual([])
    expect(await step("ses_other")).toEqual(["msg_c"])
    clock.mockReturnValue(2 * 86_400_000)
    await note("ses_one", "msg_d")
    await step("ses_one")
    expect([...kept.keys()].filter(key => key.includes("ses_one"))).toEqual(["noted/ses_one/msg_d"])
  } finally { clock.mockRestore() }
})

test("the newest adoption gets the messages", async () => {
  const { ask } = await install()
  expect(await ask(10, "old")).toBe(1)
  expect(await ask(20, "new")).toBe(1)
  expect(await ask(10, "old")).toBe("new")
  expect(await ask(30, "old")).toBe(1)
})

test("a copied store gets nothing until it is adopted there, with or without an adoption time", async () => {
  for (const adopted of [0, 10]) {
    const { ask } = await install()
    expect(await ask(adopted, "first")).toBe(1)
    expect(await ask(adopted, "copy")).toBe("first")
    expect(await ask(adopted, "first")).toBe(1)
    expect(await ask(adopted + 1, "copy")).toBe(1)
    expect(await ask(adopted, "first")).toBe("copy")
  }
})

test("v0.4.0 keeps working across an upgrade and a rollback until something newer is adopted", async () => {
  const { ask } = await install()
  expect(await ask()).toBe(1)
  expect(await ask(0, "first")).toBe(1)
  expect(await ask()).toBe(1)
  expect(await ask(0, "copy")).toBe("first")
  expect(await ask(10, "first")).toBe(1)
  expect(await ask()).toBe("first")
})
