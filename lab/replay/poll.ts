import { Database } from 'bun:sqlite'
import { Schema } from 'effect'
import { strict as assert } from 'node:assert'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const binary = Schema.decodeUnknownSync(Schema.String)(process.env.BROSKI)
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  kind: Schema.String, rejected: Schema.Number, decoded: Schema.Number, loss: Schema.Boolean,
})), { onExcessProperty: 'error' })

function certificates(cwd: string, mismatch: boolean) {
  function ssl(...args: string[]) {
    execFileSync('openssl', args, { cwd, stdio: 'ignore', timeout: 5000 })
  }
  const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes']
  ssl('req', '-x509', ...key, '-subj', '/CN=Lab', '-keyout', 'ca.key', '-out', 'poll-ca.pem',
    '-addext', 'basicConstraints=critical,CA:TRUE')
  ssl('req', '-new', ...key, '-subj', '/CN=Fixture', '-keyout', 'server.key', '-out', 'request')
  writeFileSync(join(cwd, 'ext'), `subjectAltName=IP:${mismatch ? '127.0.0.2' : '127.0.0.1'}\nextendedKeyUsage=serverAuth\n`)
  ssl('x509', '-req', '-in', 'request', '-CA', 'poll-ca.pem', '-CAkey', 'ca.key', '-set_serial', '1',
    '-extfile', 'ext', '-out', 'server.pem')
  return { key: readFileSync(join(cwd, 'server.key')), cert: readFileSync(join(cwd, 'server.pem')) }
}

export function update(id: number, message = id, sender = 11, chat = 22, type = 'private') {
  return { update_id: id, message: { text: `body-${message}`, photo: [{ file_id: 'discard-photo' }],
    message_id: message, from: { id: sender, is_bot: false }, chat: { id: chat, type } } }
}
export type Update = ReturnType<typeof update>
export function batch(items: Update[], prefix = items.map(item => item.update_id)) {
  return JSON.stringify({ ok: true, result: items, lab_pending_prefix: prefix })
}

function start(cwd: string) {
  const child = spawn(binary, ['--poll-test', 'private'], { cwd, env: { HOME: cwd }, stdio: 'pipe' })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let stderr = ''
  child.stderr.on('data', data => { stderr += data })
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => stderr ? reject(new Error('unexpected poll diagnostics')) : resolve(code))
  })
  async function read() {
    const timer = setTimeout(() => child.kill('SIGKILL'), 12000)
    try {
      const line = await lines.next()
      return line.done ? undefined : line.value
    }
    finally { clearTimeout(timer) }
  }
  async function stop() {
    child.stdin.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), 12000)
    try { return await exit } finally { clearTimeout(timer) }
  }
  return { child, read, stop }
}

export function fixture(mode = '') {
  const cwd = mkdtempSync(join(tmpdir(), 'broski-poll-'))
  const tls = certificates(cwd, mode === 'mismatch')
  if (mode === 'chain') certificates(cwd, false)
  execFileSync(binary, ['--intake', 'private'], { input: '', cwd, env: { HOME: cwd }, timeout: 5000 })
  const db = new Database(join(cwd, 'broski.db'), { readwrite: true })
  db.run("INSERT INTO grants VALUES('private','telegram','9','11','22',1)")
  const offsets: (number | null)[] = []
  let identities = 0
  let answer: () => Response | Promise<Response> = () => new Response(batch([]))
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, tls, async fetch(req) {
    const path = new URL(req.url).pathname
    assert.equal(req.method, 'POST')
    if (path === '/botLAB_ONLY/getMe') {
      identities++
      return Response.json({ ok: true, result: { id: mode === 'bot' ? 8 : 9, is_bot: true } })
    }
    assert.equal(path, '/botLAB_ONLY/getUpdates')
    const params = new URLSearchParams(await req.text())
    assert.equal(params.get('limit'), '100')
    assert.equal(params.get('timeout'), '5')
    offsets.push(params.has('offset') ? Number(params.get('offset')) : null)
    return answer()
  } })
  writeFileSync(join(cwd, 'poll.json'), JSON.stringify({ port: server.port, bot: 9, sender: 11, chat: 22 }))
  let process = start(cwd)
  async function ready() { assert.equal(await process.read(), 'ready') }
  async function restart(code = 0) {
    assert.equal(await process.stop(), code)
    process = start(cwd)
    await ready()
  }
  async function poll(body: string | typeof answer, start = 100, cut = '', elapsed = start, awake = elapsed) {
    answer = typeof body === 'string' ? () => new Response(body) : body
    process.child.stdin.write(JSON.stringify({ start, elapsed, awake, cut }) + '\n')
    const line = await process.read()
    if (cut) { assert.equal(line, undefined); await restart(cut === 'during' ? 71 : 72); return null }
    return decode(line)
  }
  async function close() {
    try { assert.equal(await process.stop(), 0) }
    finally { server.stop(true); db.close(); rmSync(cwd, { recursive: true, force: true }) }
  }
  return { cwd, db, offsets, ready, restart, poll, close, identities: () => identities,
    disconnect: () => { server.stop(true); return new Response('') },
    blocked: async () => assert.equal(await process.read(), undefined),
    contender: async () => {
      const second = start(cwd)
      assert.equal(await second.read(), undefined)
      assert.equal(await second.stop(), 0)
    },
    work: () => db.query(`SELECT event FROM deliveries JOIN provenance USING(run) JOIN runs USING(run)
      JOIN effects USING(run) WHERE principal='11' AND audience='22' AND body='body-'||event
      AND revision=1 AND generation=1 AND runs.state='pending' AND effects.state='proposed' ORDER BY event`)
      .all().map(row => Schema.decodeUnknownSync(Schema.Struct({ event: Schema.Number }))(row).event),
  }
}
