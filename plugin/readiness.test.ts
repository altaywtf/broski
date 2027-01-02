import { expect, test } from "bun:test"
import { readyReceipt, readyReply } from "./readiness"

const part = { type: "tool", name: "broski_ready", state: {
  status: "completed", input: { key: "verify" }, content: [{ type: "text", text: readyReceipt("verify") }],
} }
const reply = { id: "msg_reply", type: "assistant", finish: "stop", time: { created: 5, completed: 6 },
  content: [{ type: "text", text: "Ready to verify" }] }
const signal = { ...reply, id: "msg_signal", finish: "tool-calls", time: { created: 3, completed: 4 }, content: [part] }
const anchor = { ...signal, id: "msg_anchor", time: { created: 1, completed: 2 }, content: [{ ...part, name: "shell" }] }
const prior = { anchor: anchor.id, advance: true }
const idle = { type: "idle", id: "msg_idle", outcome: "succeeded", time: { created: 7 } }

test("an explicit last tool can complete the registered turn without a new owner turn", () => {
  expect(readyReply({ data: [anchor] }, "verify", { anchor: "", advance: true })).toBe(anchor.id)
  const page = { data: [idle, reply, signal, anchor] }
  expect(readyReply(page, "verify", prior)).toBe(reply.id)
  const streaming = { ...reply, finish: undefined, time: { created: 5 } }
  expect(readyReply({ data: [streaming, signal] }, "verify", { anchor: "", advance: true })).toBe(reply.id)
  expect(readyReply(page, "verify", { anchor: reply.id, advance: true })).toBe(reply.id)
  expect(readyReply({ data: [reply, idle, signal] }, "verify", { anchor: reply.id, advance: true })).toBeUndefined()
  expect(readyReply(page, "verify", { anchor: reply.id, advance: false })).toBe(reply.id)
  expect(readyReply(page, "wrong", prior)).toBeUndefined()
  expect(readyReply(page, "verify", { ...prior, anchor: "msg_other" })).toBeUndefined()
})

test("idle, free text, interruptions, approvals and newer input never authorize a continuation", () => {
  for (const data of [
    [idle, reply, anchor],
    [{ ...idle, outcome: "interrupted" }, reply, signal, anchor],
    [{ ...reply, finish: "length" }, signal, anchor],
    [reply, { ...signal, content: [part, part] }, anchor],
    [reply, { ...signal, content: [{ ...part, state: { ...part.state, status: "error" } }] }, anchor],
    [reply, { ...anchor, content: [{ ...part, name: "question" }] }, signal, anchor],
    ...["user", "synthetic", "idle", "compaction"].map(type => [reply, signal, { ...idle, type }, anchor]),
  ]) expect(readyReply({ data }, "verify", prior)).toBeUndefined()
})
