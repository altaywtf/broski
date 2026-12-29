import { type Plugin, Skill } from "@opencode/plugin/effect"
import type { Session } from "@opencode/sdk/effect"
import { Effect, Schema } from "effect"
import { catalog, packages, reviewed } from "./catalog"

type RecordAction = (session: Session.ID, call: string) => Effect.Effect<string>
const selection = Schema.fromJsonString(Schema.Array(Schema.Struct({
  name: Schema.String, version: Schema.Int, artifact: Schema.String, access: Schema.String,
})))

export async function loadExtensions(raw: string) {
  const selected = Schema.decodeUnknownSync(selection)(raw)
  const plugins: { id: string; create: (record?: RecordAction) => Plugin.Plugin; proposal: string | null }[] = []
  const skills: { id: Skill.ID; name: Skill.Name; content: string }[] = []
  const allowed = new Set(["record"])
  const rejected: string[] = []
  const names = new Set<string>()
  for (const item of selected) {
    const index = reviewed.findIndex(entry => entry.name === item.name && entry.version === item.version &&
      entry.artifact === item.artifact && entry.access === item.access)
    if (index < 0 || names.has(item.name)) throw Error("Unreviewed selection")
    names.add(item.name)
    const entry = catalog[index]
    const pkg = await packages[entry.file as keyof typeof packages]()
    if (pkg.api !== 1) {
      rejected.push(item.name)
      continue
    }
    if ("instructions" in pkg) {
      skills.push({ id: Skill.ID.make(`broski-${item.name}`), name: Skill.Name.make(item.name), content: pkg.instructions })
      continue
    }
    for (const tool of [...entry.tools, ...(entry.proposal ? [entry.proposal] : [])]) {
      if (allowed.has(tool)) throw Error("Duplicate tool")
      allowed.add(tool)
    }
    plugins.push({ id: `broski.${item.name}`, create: pkg.activate, proposal: entry.proposal })
  }
  return { plugins, skills, allowed, rejected }
}

export type Extensions = Awaited<ReturnType<typeof loadExtensions>>
