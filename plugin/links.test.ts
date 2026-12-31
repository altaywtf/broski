import { expect, test } from "bun:test"
import {
  conversationLink, conversationMarkdown, conversationName, hostTag, matchConversation,
} from "./links"

const created = 1_900_000_000_000
const identity = (hostname = "fixture-host", at = created, service = "https://fixture.example") =>
  JSON.stringify([service, hostname, at, "prj_fixture", "/project"])

const grant = (overrides: Record<string, unknown> = {}) => ({
  source: "ses_fixture",
  identity: identity(),
  task: "check the build",
  ...overrides,
})

test("host tags are lowercase 32-bit FNV-1a hex", () => {
  expect(hostTag("")).toBe("811c9dc5")
  expect(hostTag("a")).toBe("e40c292c")
  expect(hostTag("foobar")).toBe("bf9cf968")
  expect(hostTag("fixture-host")).toMatch(/^[0-9a-f]{8}$/)
})

test("links carry only session, created time and the host tag", () => {
  const link = conversationLink({ source: "ses_fixture", created, hostname: "fixture-host" })
  expect(link).toBe(`broski://conversation/ses_fixture?created=${created}&host=${hostTag("fixture-host")}`)
  expect(link.startsWith("broski://conversation/ses_fixture?created=1900000000000&host=")).toBe(true)
  expect(link).not.toContain("fixture-host")
  expect(link).not.toContain("https://")
  expect(link).not.toContain("password")
})

test("markdown names collapse whitespace and escape link text", () => {
  const link = "broski://conversation/ses_fixture?created=1&host=00000000"
  expect(conversationMarkdown("  Fix\n\tbuild\u0007  ", link)).toBe(`[Fix build](${link})`)
  const slash = String.fromCharCode(92)
  const hostile = "a\\b[c]`d*e_f<g>h!i"
  const escaped = ["a", slash + slash, "b", slash + "[", "c", slash + "]", slash + "`", "d",
    slash + "*", "e", slash + "_", "f", slash + "<", "g", slash + ">", "h", slash + "!", "i"].join("")
  expect(conversationMarkdown(hostile, link)).toBe(`[${escaped}](${link})`)
  expect(conversationMarkdown("a\\b[c]", undefined))
    .toBe(["a", slash + slash, "b", slash + "[", "c", slash + "]"].join(""))
  expect(conversationMarkdown("build", null)).toBe("build")
  expect(conversationName("x".repeat(250), "task")).toBe("x".repeat(200))
  expect(conversationName("", "task\n".padEnd(200, "!"))).toHaveLength(80)
})

test("matching accepts a verified link, a session ID or a normalized name", () => {
  const first = grant({ title: "Nightly\n  Build" })
  const link = conversationLink({ source: first.source, created, hostname: "fixture-host" })
  expect(matchConversation("ses_fixture", [first])).toMatchObject({
    status: "match", match: { grant: first, name: "Nightly Build", link },
  })
  expect(matchConversation(link, [first])).toMatchObject({ status: "match", match: { grant: first } })
  expect(matchConversation(conversationMarkdown("Nightly Build", link), [first]))
    .toMatchObject({ status: "match", match: { grant: first } })
  for (const query of [" nightly build ", "NIGHTLY   BUILD", "\tnightly build\n"]) {
    expect(matchConversation(query, [first])).toMatchObject({ status: "match", match: { grant: first } })
  }
  expect(matchConversation("nightly", [first])).toEqual({ status: "none" })
  expect(matchConversation("fixture-host", [first])).toEqual({ status: "none" })
})

test("matching requires the exact pinned host and creation time", () => {
  const first = grant({ title: "Build" })
  const wrongCreated = conversationLink({ source: first.source, created: created + 1, hostname: "fixture-host" })
  const wrongHost = conversationLink({ source: first.source, created, hostname: "other-host" })
  expect(matchConversation(wrongCreated, [first])).toEqual({ status: "none" })
  expect(matchConversation(wrongHost, [first])).toEqual({ status: "none" })
  expect(matchConversation(wrongHost, [grant({ title: "Build", identity: "" })])).toEqual({ status: "none" })
  expect(matchConversation("broski://conversation/ses_fixture", [first])).toEqual({ status: "none" })
})

test("an ambiguous name returns every matching conversation", () => {
  const first = grant({ source: "ses_first", title: "Build check", identity: identity("host-a", created) })
  const second = grant({ source: "ses_second", title: " build   CHECK ", identity: identity("host-b", created + 5) })
  const matched = matchConversation("Build Check", [first, second])
  expect(matched.status).toBe("ambiguous")
  if (matched.status !== "ambiguous") throw Error("expected ambiguity")
  expect(matched.matches).toHaveLength(2)
  expect(matched.matches.map(match => match.grant)).toEqual([first, second])
  expect(matched.matches.every(match => match.link?.startsWith("broski://conversation/"))).toBe(true)
  expect(new Set(matched.matches.map(match => match.link)).size).toBe(2)
})

test("the same session ID on two hosts is distinguished by creation time and host tag", () => {
  const first = grant({ identity: identity("host-a", created) })
  const second = grant({ identity: identity("host-b", created + 1000) })
  const firstLink = conversationLink({ source: "ses_fixture", created, hostname: "host-a" })
  const secondLink = conversationLink({ source: "ses_fixture", created: created + 1000, hostname: "host-b" })
  expect(firstLink).not.toBe(secondLink)
  expect(matchConversation(firstLink, [first, second])).toMatchObject({
    status: "match", match: { grant: first, link: firstLink },
  })
  expect(matchConversation(secondLink, [first, second])).toMatchObject({
    status: "match", match: { grant: second, link: secondLink },
  })
  expect(matchConversation("ses_fixture", [first, second]).status).toBe("ambiguous")
})

test("task fallback is shortened to 80 characters and matches as a name", () => {
  const longTask = "t".repeat(120)
  const onlyTask = grant({ source: "ses_task", task: longTask })
  expect(matchConversation("t".repeat(80), [onlyTask])).toMatchObject({
    status: "match", match: { grant: onlyTask, name: "t".repeat(80) },
  })
  expect(matchConversation(longTask, [onlyTask])).toEqual({ status: "none" })
})

test("a shown task name with repeated whitespace still matches", () => {
  const task = `Check${" ".repeat(30)}the\n\nnightly ${"build ".repeat(20)}`
  const spaced = grant({ source: "ses_spaced", task })
  // The saved brief shortens the raw task to 80 characters before the plugin sees it.
  const shown = conversationName(task.slice(0, 80), task)
  expect(shown).not.toContain("  ")
  expect(matchConversation(shown, [spaced])).toMatchObject({ status: "match", match: { grant: spaced, name: shown } })
  expect(matchConversation(task.slice(0, 80), [spaced])).toMatchObject({ status: "match" })
  expect(conversationName("", `${" \n\t".repeat(30)}real work`)).toBe("real work")
})
