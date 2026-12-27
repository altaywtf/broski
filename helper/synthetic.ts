import { Plugin } from "@opencode/plugin/effect"
import { Model, Provider, type Session } from "@opencode/sdk/effect"
import { Effect, Schema } from "effect"

const providerID = Provider.ID.make("synthetic")
const id = Model.ID.make("fixture")
export const model = Model.Ref.make({ providerID, id })
export const endpoint = "http://127.0.0.1:18473"
export const sessionHeader = "x-broski-synthetic-session"

export function synthetic(record: (session: Session.ID, call: string) => Effect.Effect<string>) {
  return Plugin.define({
    id: "broski.synthetic",
    effect: ctx => Effect.gen(function* () {
      yield* ctx.session.hook("prompt", event => Effect.promise(async () => {
        const path = event.metadata?.steering === true ? "/admit" : "/initial"
        const response = await fetch(endpoint + path, {
          method: "POST", body: event.messageID, redirect: "error",
        })
        if (!response.ok) throw Error()
      }))
      yield* ctx.session.hook("model.request", event => Effect.sync(() => {
        event.headers[sessionHeader] = event.sessionID
      }))
      yield* ctx.session.hook("context", context => Effect.sync(() => {
        for (const name of Object.keys(context.tools)) if (name !== "record") delete context.tools[name]
      }))
      yield* ctx.tool.hook("execute.before", event =>
        event.tool === "record" && !event.codemode ? Effect.void : Effect.die("unexpected tool"))
      yield* ctx.provider.transform(providers => {
        providers.update(providerID, provider => {
          provider.name = "Synthetic"
          provider.activation = "enabled"
          provider.package = "@opencode/ai/providers/openai-compatible"
          provider.settings = { baseURL: endpoint + "/v1" }
        })
        providers.models.update(providerID, id, model => {
          model.name = "Fixture"
        })
      })
      yield* ctx.tool.transform(tools => {
        for (const tool of tools.list()) tools.remove(tool.id)
        tools.add({
          name: "record",
          description: "Propose one synthetic recording.",
          input: Schema.Struct({}),
          output: Schema.String,
          options: { codemode: false },
          execute: (_, context) => record(context.sessionID, context.id).pipe(
            Effect.map(output => ({ output })),
          ),
        })
      })
    }).pipe(Effect.orDie),
  })
}
