import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Effect } from "effect"

const maxBytes = 65_536

async function readPrompt() {
  const bytes = new Uint8Array(maxBytes)
  let size = 0
  for await (const chunk of Bun.stdin.stream(8192)) {
    if (chunk.length > maxBytes - size) throw Error()
    bytes.set(chunk, size)
    size += chunk.length
  }
  const prompt = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size))
  if (!prompt.trim()) throw Error()
  return prompt
}

// Discovery probes the registration with global fetch before returning an endpoint.
// This process handles exactly one turn, so guard both discovery and generation.
const direct = globalThis.fetch
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password) throw Error()
  return direct(input, { ...init, proxy: false, redirect: "error", verbose: false })
}, { preconnect: direct.preconnect })

const talk = Effect.gen(function* () {
  const prompt = yield* Effect.tryPromise({
    try: readPrompt,
    catch: () => "expected nonempty UTF-8 input up to 65536 bytes",
  })
  const unavailable = "check the local OpenCode service"
  const endpoint = yield* Effect.tryPromise({
    try: () => Service.discover(),
    catch: () => unavailable,
  })
  if (!endpoint) return yield* Effect.fail(unavailable)

  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const result = yield* Effect.tryPromise({
    try: signal => client.experimental.generate.text({
      prompt,
      model: { providerID: "openai", id: "gpt-6.3-astra" },
    }, { signal }),
    catch: () => "generation failed; check OpenCode login and model access",
  })
  if (typeof result?.text !== "string" || !result.text.trim() || Buffer.byteLength(result.text) > maxBytes) {
    return yield* Effect.fail("invalid OpenCode text response")
  }
  yield* Effect.tryPromise({
    try: () => Bun.write(Bun.stdout, result.text),
    catch: () => "could not write output",
  })
})

function fail(message: string): never {
  console.error(`broski-talk: ${message}`)
  process.exit(1)
}

await Effect.runPromise(talk.pipe(
  Effect.timeout("90 seconds"),
  Effect.match({
    onFailure: error => fail(typeof error === "string" ? error : "timed out after 90 seconds"),
    onSuccess: () => undefined,
  }),
)).catch(() => fail("unexpected transport failure"))
