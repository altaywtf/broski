import { expect, spyOn, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { device, type Workers } from "./device"

type Collect = (input: { assistant: string, adopted?: number, host?: string, workers?: Workers }) => Promise<{ messages: unknown[], taken?: string }>
type Delegation = { tool: string, sessionID: string, input: { model?: string, sessionID?: string } }
const parents: Record<string, string | undefined> = { ses_worker: "ses_lead", ses_nested: "ses_worker" }
const install = async () => {
  const kept = new Map<string, unknown>([["outbox/1", { id: "msg_1" }]])
  let collect: Collect | undefined
  let note: ((input: object) => Promise<unknown>) | undefined
  const hooks: Record<string, (event: { sessionID: string, messages: { text: string }[] }) => Promise<void>> = {}
  let before: ((event: Delegation) => Promise<void>) | undefined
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
    tool: { transform: async () => {}, hook: async (_: string, run: typeof before) => void (before = run) },
    model: { list: async () => ({ data: [{ providerID: "fixture", id: "team/small", variants: [{ id: "high" }] }] }) },
    session: { get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: parents[sessionID], time: {} }), hook: async (name: string, run: typeof hooks[string]) => void (hooks[name] = run) },
  } as unknown as Plugin.Context)
  return {
    kept,
    ask: async (adopted?: number, host?: string) => {
      const { messages, taken } = await collect!({ assistant: "Juno", adopted, host })
      return taken === undefined ? messages.length : taken
    },
    collect: (input: Omit<Parameters<Collect>[0], "assistant">) => collect!({ assistant: "Juno", ...input }),
    /** The model that OpenCode is asked for when a conversation starts a worker. */
    delegate: async (sessionID: string, input: Delegation["input"] = {}) => {
      const event = { tool: "subagent", sessionID, input }
      await before?.(event)
      return event.input.model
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

test("a lead's workers get the worker model, and nobody else's do", async () => {
  const { collect, delegate } = await install()
  const worker = "fixture/team/small#high"
  // No assistant has ever connected.
  expect(await delegate("ses_lead")).toBeUndefined()
  await collect({ adopted: 2, host: "here", workers: { model: worker, leads: ["ses_lead"] } })
  expect(await delegate("ses_lead")).toBe(worker)
  expect(await delegate("ses_nested")).toBe(worker)
  expect(await delegate("ses_other")).toBeUndefined()
  // A named model wins, and a follow-up keeps the worker's own.
  expect(await delegate("ses_lead", { model: "fixture/large" })).toBe("fixture/large")
  expect(await delegate("ses_lead", { sessionID: "ses_worker" })).toBeUndefined()

  // An assistant that no longer owns this device can't change it. The one that does can, and can turn it off.
  await collect({ adopted: 1, host: "there", workers: { model: "fixture/old", leads: ["ses_other"] } })
  expect(await delegate("ses_lead")).toBe(worker)
  for (const missing of ["fixture/absent", "fixture/team/small#absent"]) {
    await collect({ adopted: 2, host: "here", workers: { model: missing, leads: ["ses_lead"] } })
    await expect(delegate("ses_lead")).rejects.toThrow(`new workers use ${missing}`)
  }
  await collect({ adopted: 2, host: "here", workers: { leads: ["ses_lead"] } })
  expect(await delegate("ses_lead")).toBeUndefined()
})

test("a device that wasn't told the worker model yet waits for it, then refuses", async () => {
  const { kept, collect, delegate } = await install()
  // What a version without worker models leaves behind.
  kept.set("assistant", "Juno")
  const waiting = delegate("ses_lead")
  await collect({ workers: { model: "fixture/team/small", leads: ["ses_lead"] } })
  expect(await waiting).toBe("fixture/team/small")

  kept.delete("workers")
  await expect(delegate("ses_lead")).rejects.toThrow("No worker was started")
  expect(await delegate("ses_lead", { model: "fixture/large" })).toBe("fixture/large")
  // An assistant that is older than this device doesn't name a model.
  await collect({})
  expect(await delegate("ses_lead")).toBeUndefined()
}, 10_000)
