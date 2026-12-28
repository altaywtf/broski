// The package review covers these grants and the exact bytes of each entry.
const checklist = "6db39452352be005f7b0e94f6a8fdf945d5e30ab0431bef8537efd059d23a6e2"
export const catalog = [
  { name: "calendar", version: 1, kind: "plugin", purpose: "Convert Unix seconds to UTC and propose recording the question.",
    tools: ["utc_date"], proposal: "calendar_record", artifact: "3120e1c18ace188aefcbd251b5a6f87991a38c06a2f34168707286abcc6efb0e", file: "calendar.ts" },
  { name: "brief", version: 1, kind: "skill", purpose: "Lead with the outcome and list unresolved actions.",
    tools: [], proposal: null, artifact: "2c43b4916cd9699e3af34c86d8a87c2751fe4e72e50cdcec999b026a5db27595", file: "brief.ts" },
  { name: "checklist", version: 1, kind: "plugin", purpose: "Show the recording checklist.",
    tools: ["checklist"], proposal: null, artifact: checklist, file: "checklist.ts" },
  { name: "checklist", version: 2, kind: "plugin", purpose: "Show the checklist and propose a recording.",
    tools: ["checklist"], proposal: "checklist_record", artifact: checklist, file: "checklist.ts" },
  { name: "checklist", version: 3, kind: "plugin", purpose: "Requires a newer plugin API.",
    tools: [], proposal: null, artifact: "4866e1c4a8f241e5b490464c6eaf9438071adba209d0da1f827212d44a041f19", file: "fixture/future.ts" },
]

export const packages = {
  "calendar.ts": () => import("./calendar"),
  "brief.ts": async () => ({ api: 1, instructions: (await import("./brief")).brief }),
  "checklist.ts": async () => ({ api: 1, activate: (await import("./checklist")).checklist }),
  "fixture/future.ts": () => import("./fixture/future"),
}

export const reviewed = catalog.map(({ file, tools, ...entry }) => ({
  ...entry,
  access: entry.kind === "skill" ? "instructions" : [...tools, ...(entry.proposal ? [entry.proposal] : [])].join(" and ") || "none",
}))
