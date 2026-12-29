import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { dlopen } from "bun:ffi"
import { Effect } from "effect"

const maxBytes = 65_536
const live = process.argv[2] === "--live"

if (live) {
  // Arm PR_SET_PDEATHSIG before checking whether the parent already died.
  // A local exit discards the response; it cannot confirm remote cancellation.
  const libc = dlopen("libc.so.6", {
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
  })
  if (libc.symbols.prctl(1, 9, 0, 0, 0) !== 0 || String(process.ppid) !== process.argv[3] ||
      !process.env.XDG_STATE_HOME?.startsWith("/")) process.exit(1)
}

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
let posted = false
let decodingAnswer = false
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password) throw Error()
  const method = init?.method ?? (input instanceof Request ? input.method : "GET")
  if (method === "POST" && !posted && url.pathname === "/api/experimental/generate/text") posted = true
  else if (method !== "GET" || url.pathname !== "/api/info") throw Error()
  const response = await direct(input, { ...init, proxy: false, redirect: "error", verbose: false })
  decodingAnswer = method === "POST" && response.status === 200
  if (!response.body) return response
  // Bound decoded bytes before the SDK buffers JSON. Allow six bytes per
  // escaped character plus framing, and reject corrupted UTF-8 on the wire.
  const text = await readText(response.body, live ? maxBytes : 6 * maxBytes + 4096)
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
      try: () => Bun.write(Bun.stderr, "ready\n"),
      catch: () => "could not signal readiness",
    })
  }
  const prompt = preview ?? (yield* input)
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const result = yield* Effect.tryPromise({
    try: signal => client.experimental.generate.text({
      prompt,
      model: { providerID: "openai", id: "gpt-6.3-astra" },
    }, { signal }),
    catch: () => decodingAnswer ? "invalid OpenCode text response" : "generation failed; check OpenCode login and model access",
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
  console.error(live && message === "invalid OpenCode text response" ? "invalid_response" : `broski-talk: ${message}`)
  process.exit(1)
}

await Effect.runPromise(talk.pipe(
  Effect.timeout("90 seconds"),
  Effect.match({
    onFailure: error => fail(typeof error === "string" ? error : "timed out after 90 seconds"),
    onSuccess: () => undefined,
  }),
)).catch(() => fail("unexpected transport failure"))
