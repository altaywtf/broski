import { Plugin, Skill } from "@opencode/plugin/effect"
import { AbsolutePath, Model, Provider, type Session } from "@opencode/sdk/effect"
import { Effect, Schema } from "effect"
import { brief } from "./brief"

export const briefID = Skill.ID.make("broski-brief")

const catalog = [
  { provider: "synthetic", endpoint: "http://127.0.0.1:18473", models: ["fixture", "mini"] },
  { provider: "alternate", endpoint: "http://127.0.0.1:18474", models: ["fixture"] },
]
type Selection = { provider?: string; model?: string }

export function pin(selection: Selection) {
  return `${selection.provider}/${selection.model}`
}

export function select({ provider, model }: Selection) {
  const entry = catalog.find(item => item.provider === provider)
  if (!entry || !model || !entry.models.includes(model)) return
  return {
    endpoint: entry.endpoint,
    authorization: `Bearer fixture-${entry.provider}`,
    ref: Model.Ref.make({ providerID: Provider.ID.make(entry.provider), id: Model.ID.make(model) }),
  }
}

export function matches(ref: Model.Ref | undefined, selection: Selection) {
  return ref !== undefined && ref.id === selection.model && ref.providerID === selection.provider
}

const decodeModel = Schema.decodeUnknownSync(Schema.Struct({ model: Schema.String }))

export function wireModel(body: unknown) {
  const text = typeof body === "string" ? body :
    body instanceof Uint8Array ? new TextDecoder("utf-8", { fatal: true }).decode(body) : undefined
  if (!text) throw Error()
  return decodeModel(JSON.parse(text)).model
}

export const sessionHeader = "x-broski-synthetic-session"
export const kindHeader = "x-broski-synthetic-kind"
export const inputHeader = "x-broski-synthetic-input"

export function synthetic(
  current: (session: string) => ReturnType<typeof select>,
  record: (session: Session.ID, call: string) => Effect.Effect<string>,
  extensions: { checklistVersion: number; brief: boolean },
) {
  const allowed = new Set(["record"])
  if (extensions.checklistVersion) allowed.add("checklist")
  if (extensions.checklistVersion === 2) allowed.add("checklist_record")
  return Plugin.define({
    id: "broski.synthetic",
    effect: ctx => Effect.gen(function* () {
      const inputs = new Map<string, string>()
      yield* ctx.session.hook("prompt", event => Effect.promise(async () => {
        const selected = current(event.sessionID)
        if (!selected) throw Error()
        const path = event.metadata?.steering === true ? "/admit" : "/initial"
        const response = await fetch(selected.endpoint + path, {
          method: "POST", body: event.messageID, redirect: "error",
        })
        if (!response.ok) throw Error()
      }))
      yield* ctx.session.hook("model.request", event => Effect.sync(() => {
        const selected = current(event.sessionID)
        if (!selected || selected.ref.providerID !== event.model.providerID || selected.ref.id !== event.model.id) {
          throw Error()
        }
        event.headers[sessionHeader] = event.sessionID
        event.headers[kindHeader] = event.kind
        if (event.kind === "primary") {
          const input = inputs.get(event.sessionID)
          inputs.delete(event.sessionID)
          if (input) event.headers[inputHeader] = input
        }
      }))
      yield* ctx.session.hook("retry", event => Effect.sync(() => {
        event.decision = { retry: false }
      }))
      yield* ctx.session.hook("context", context => Effect.sync(() => {
        const input = context.messages.findLast(message => message.role === "user")?.id
        if (input) inputs.set(context.sessionID, input)
        else inputs.delete(context.sessionID)
        for (const name of Object.keys(context.tools)) if (!allowed.has(name)) delete context.tools[name]
      }))
      if (extensions.brief) yield* ctx.skill.transform(skills => {
        skills.add({
          id: briefID, name: Skill.Name.make("brief"), description: "Summarize the outcome first.",
          path: AbsolutePath.make(`skill://${briefID}`), content: brief,
        })
      })
      yield* ctx.tool.hook("execute.before", event =>
        allowed.has(event.tool) && !event.codemode ? Effect.void : Effect.die("unexpected tool"))
      yield* ctx.provider.transform(providers => {
        for (const entry of catalog) {
          const providerID = Provider.ID.make(entry.provider)
          providers.update(providerID, provider => {
            provider.name = entry.provider
            provider.activation = "enabled"
            provider.package = "@opencode/ai/providers/openai-compatible"
            provider.settings = { baseURL: entry.endpoint + "/v1", apiKey: `fixture-${entry.provider}` }
          })
          for (const name of entry.models) {
            providers.models.update(providerID, Model.ID.make(name), model => { model.name = name })
          }
        }
      })
      yield* ctx.tool.transform(tools => {
        for (const tool of tools.list()) if (!allowed.has(tool.id)) tools.remove(tool.id)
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
