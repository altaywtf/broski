import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { device } from "./device"

type Collect = (input: { assistant: string, adopted?: number, host?: string }) => Promise<{ messages: unknown[], taken?: string }>
const install = async () => {
  const kept = new Map<string, unknown>([["outbox/1", { id: "msg_1" }]])
  let collect: Collect | undefined
  await device({
    rpc: { register: async (_: unknown, methods: { collect: Collect }) => {
      collect = methods.collect
      return { events: { emit: async () => {} }, dispose: async () => {} }
    } },
    storage: {
      get: async (key: string) => kept.get(key), set: async (key: string, value: unknown) => void kept.set(key, value),
      scan: async ({ prefix }: { prefix: string }) => ({ entries: [...kept].flatMap(([key, value]) => key.startsWith(prefix) ? [{ key, value }] : []) }),
    },
    tool: { transform: async () => {} }, session: { hook: async () => {} },
  } as unknown as Plugin.Context)
  return async (adopted?: number, host?: string) => {
    const { messages, taken } = await collect!({ assistant: "Juno", adopted, host })
    return taken === undefined ? messages.length : taken
  }
}

test("the newest adoption gets the messages", async () => {
  const ask = await install()
  expect(await ask(10, "old")).toBe(1)
  expect(await ask(20, "new")).toBe(1)
  expect(await ask(10, "old")).toBe("new")
  expect(await ask(30, "old")).toBe(1)
})

test("a copied store gets nothing until it is adopted there, with or without an adoption time", async () => {
  for (const adopted of [0, 10]) {
    const ask = await install()
    expect(await ask(adopted, "first")).toBe(1)
    expect(await ask(adopted, "copy")).toBe("first")
    expect(await ask(adopted, "first")).toBe(1)
    expect(await ask(adopted + 1, "copy")).toBe(1)
    expect(await ask(adopted, "first")).toBe("copy")
  }
})

test("v0.4.0 keeps working across an upgrade and a rollback until something newer is adopted", async () => {
  const ask = await install()
  expect(await ask()).toBe(1)
  expect(await ask(0, "first")).toBe(1)
  expect(await ask()).toBe(1)
  expect(await ask(0, "copy")).toBe("first")
  expect(await ask(10, "first")).toBe(1)
  expect(await ask()).toBe("first")
})
