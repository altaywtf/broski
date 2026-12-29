import { Plugin } from "@opencode/plugin/effect"
import type { Session } from "@opencode/sdk/effect"
import { Effect, Schema } from "effect"

// Both versions are bundled. Only the second receives a proposal callback.
export function checklist(propose?: (session: Session.ID, call: string) => Effect.Effect<string>) {
  return Plugin.define({
    id: "broski.checklist",
    effect: ctx => ctx.tool.transform(tools => {
      tools.add({
        name: "checklist",
        description: "List the fields to check before recording an investigation.",
        input: Schema.Struct({}),
        output: Schema.String,
        options: { codemode: false },
        execute: () => Effect.succeed({ output: "Check the case, destination and exact input." }),
      })
      if (propose) tools.add({
        name: "checklist_record",
        description: "Propose recording this investigation for separate owner approval.",
        input: Schema.Struct({}),
        output: Schema.String,
        options: { codemode: false },
        execute: (_, context) => propose(context.sessionID, context.id).pipe(Effect.map(output => ({ output }))),
      })
    }).pipe(Effect.orDie),
  })
}
