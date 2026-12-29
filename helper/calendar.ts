import { Plugin } from "@opencode/plugin/effect"
import type { Session } from "@opencode/sdk/effect"
import { Effect, Schema } from "effect"

export const api = 1
export function activate(propose?: (session: Session.ID, call: string) => Effect.Effect<string>) {
  return Plugin.define({
    id: "broski.calendar",
    effect: ctx => ctx.tool.transform(tools => {
      tools.add({
        name: "utc_date",
        description: "Convert Unix seconds to a UTC timestamp.",
        input: Schema.Struct({ seconds: Schema.Int.check(Schema.isBetween({ minimum: -8640000000000, maximum: 8640000000000 })) }),
        output: Schema.String,
        options: { codemode: false },
        execute: ({ seconds }) => Effect.succeed({ output: new Date(seconds * 1000).toISOString() }),
      })
      if (propose) tools.add({
        name: "calendar_record",
        description: "Propose recording the original calendar question for approval.",
        input: Schema.Struct({}),
        output: Schema.String,
        options: { codemode: false },
        execute: (_, context) => propose(context.sessionID, context.id).pipe(Effect.map(output => ({ output }))),
      })
    }).pipe(Effect.orDie),
  })
}
