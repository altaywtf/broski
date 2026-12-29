import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { Effect } from "effect"

const maxBytes = 65_536

async function readText(stream: ReadableStream<Uint8Array>, limit: number) {
  const bytes = new Uint8Array(limit)
  let size = 0
  for await (const chunk of stream) {
    if (chunk.length > limit - size) throw Error()
    bytes.set(chunk, size)
    size += chunk.length
  }
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size))
  if (!text.trim()) throw Error()
  return text
}

// Discovery probes the registration with global fetch before returning an endpoint.
// This process handles exactly one turn, so guard both discovery and generation.
const direct = globalThis.fetch
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password) throw Error()
  const response = await direct(input, { ...init, proxy: false, redirect: "error", verbose: false })
  if (!response.body) return response
  // Bound decoded bytes before the SDK buffers JSON. Allow six bytes per
  // escaped character plus framing, and reject corrupted UTF-8 on the wire.
  const text = await readText(response.body, 6 * maxBytes + 4096)
  return new Response(text, {
    status: response.status,
    headers: { "content-type": response.headers.get("content-type") ?? "" },
  })
}, { preconnect: direct.preconnect })

const input = Effect.tryPromise({
  try: () => readText(Bun.stdin.stream(8192), maxBytes),
  catch: () => "expected nonempty UTF-8 input up to 65536 bytes",
})

const talk = Effect.gen(function* () {
  const live = process.argv[2] === "--live"
  const parent = Number(process.argv[3])
  if (live) {
    if (!Number.isSafeInteger(parent) || parent <= 0 || parent !== process.ppid) {
      return yield* Effect.fail("missing live daemon")
    }
    // A local exit can discard the response. It cannot confirm remote cancellation.
    setInterval(() => {
      if (process.ppid !== parent) process.exit(1)
    }, 100).unref()
  }
  const preview = live ? undefined : yield* input
  const unavailable = "check the local OpenCode service"
  const endpoint = yield* Effect.tryPromise({
    try: () => Service.discover(),
    catch: () => unavailable,
  })
  if (!endpoint) return yield* Effect.fail(unavailable)

  // The daemon rechecks the grant and stop fence before releasing any text.
  if (live) {
    yield* Effect.tryPromise({
      try: () => Bun.write(Bun.stdout, "ready\n"),
      catch: () => "could not signal readiness",
    })
  }
  const prompt = preview ?? (yield* input)
  if (live && parent !== process.ppid) return yield* Effect.fail("lost live daemon")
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
