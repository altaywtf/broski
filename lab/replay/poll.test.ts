import { test, expect } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { batch, fixture, update } from './poll'

for (const mode of ['bot', 'mismatch', 'chain']) {
  test(`reject ${mode} before getUpdates`, async () => {
    const f = fixture(mode)
    try {
      await f.blocked()
      expect(f.identities()).toBe(mode === 'bot' ? 1 : 0)
      expect(f.offsets).toEqual([])
    } finally { await f.close() }
  })
}

test('private text only, atomic out-of-order batch and restart on both sides', async () => {
  const f = fixture()
  try {
    await f.ready()
    await f.contender()
    expect(f.identities()).toBe(1)
    const mixed = batch([update(7), update(4, 41, 11, 22, 'group'), update(5, 51, 12),
      update(6, 61, 11, 23), update(3), update(8, 81), update(9, 91)])
      .replace('"message_id":81', '"from":{"id":12},"message_id":81')
      .replace('"message_id":91', '"ch\\u0061t":{"id":23},"message_id":91')
    await f.poll(mixed, 100, 'during')
    expect(f.work()).toEqual([])
    await f.poll(mixed, 101, 'after')
    expect(f.work()).toEqual([3, 7])
    expect(await f.poll(mixed, 102)).toEqual({ kind: 'committed', rejected: 5, decoded: 2, loss: false })
    expect(f.work()).toEqual([3, 7])
    expect(f.db.query('SELECT * FROM poll_coverage').all()).toEqual([{ bot: '9', start: 102, elapsed: 102, loss: 0, rejected: 10 }])
    await f.poll(batch([]), 103)
    expect(f.offsets).toEqual([null, null, null, 10])
    for (const file of readdirSync(f.cwd).filter(name => name.startsWith('broski.db'))) {
      expect(readFileSync(join(f.cwd, file)).toString()).not.toMatch(/discard-photo|body-[45689]1|LAB_ONLY/)
    }
  } finally { await f.close() }
})

test('incomplete prefix, malformed response, oversized body, redirect and HTTP error never advance', async () => {
  const f = fixture()
  try {
    await f.ready()
    await f.poll(batch([update(7), update(3)]))
    for (const body of [batch([update(11)], [10, 11]), batch([update(11)]).replace('"update_id":11', '"update_id":4,"update_id":11'),
      batch([update(11)]) + 'x', batch([update(11)]) + ' '.repeat(1048576),
      () => new Response('', { status: 302, headers: { location: '/botLAB_ONLY/getMe' } }),
      () => new Response('x', { status: 503 })]) {
      expect((await f.poll(body, 101))?.kind).toBe('error')
    }
    expect(f.identities()).toBe(1)
    expect(f.work()).toEqual([3, 7])
    expect(f.offsets).toEqual([null, 8, null, null, null, null, null])
    expect((await f.poll(batch([]), 86500))?.loss).toBe(true)
  } finally { await f.close() }
})

test('disconnect after acknowledgment leaves coverage unchanged and persists possible loss during outage', async () => {
  const f = fixture()
  try {
    await f.ready()
    await f.poll(batch([update(9)]))
    expect((await f.poll(f.disconnect, 101))?.kind).toBe('error')
    expect(f.offsets).toEqual([null, 10])
    expect((await f.poll(batch([]), 86499))?.loss).toBe(false)
    expect((await f.poll(batch([]), 86500))?.loss).toBe(true)
    expect(f.db.query('SELECT start,loss FROM poll_coverage').all()).toEqual([{ start: 100, loss: 1 }])
  } finally { await f.close() }
})

test('grant changed and restored during request prevents decoding and commit', async () => {
  const f = fixture()
  try {
    await f.ready()
    const report = await f.poll(() => {
      f.db.run('UPDATE grants SET enabled=0')
      f.db.run('UPDATE grants SET enabled=1')
      return new Response(batch([update(1)]))
    })
    expect(report).toEqual({ kind: 'error', decoded: 0, rejected: 0, loss: false })
    expect(f.work()).toEqual([])
    expect(f.db.query('SELECT * FROM poll_coverage').all()).toEqual([])
  } finally { await f.close() }
})

test('failed commit rolls back coverage and work before offset reuse', async () => {
  const f = fixture()
  try {
    await f.ready()
    f.db.exec(`CREATE TABLE fail_commit(id INTEGER REFERENCES deliveries(run) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fail_poll AFTER INSERT ON poll_coverage BEGIN INSERT INTO fail_commit VALUES(-1); END;`)
    const body = batch([update(7), update(3)])
    expect((await f.poll(body))?.kind).toBe('error')
    expect(f.work()).toEqual([])
    expect(f.db.query('SELECT * FROM poll_coverage').all()).toEqual([])
    f.db.run('DROP TRIGGER fail_poll')
    expect((await f.poll(body))?.kind).toBe('committed')
    expect(f.work()).toEqual([3, 7])
    expect(f.offsets).toEqual([null, null])
  } finally { await f.close() }
})

test('week of successful empty polls, random ID reuse and replay', async () => {
  const f = fixture()
  try {
    await f.ready()
    await f.poll(batch([update(700)]))
    await f.poll(batch([]), 101)
    for (let day = 1; day <= 8; day++) {
      expect((await f.poll(batch([]), 101 + day * 86399))?.loss).toBe(false)
    }
    const low = batch([update(3), update(700, 4), update(5, 700)])
    expect((await f.poll(low, 691300))?.loss).toBe(false)
    expect(f.work()).toEqual([3, 4, 700])
    expect(f.offsets).toEqual([null, 701, ...Array(9).fill(null)])
  } finally { await f.close() }
})

test('suspend, stale offset, rollback, durable retention warning', async () => {
  const f = fixture()
  try {
    await f.ready()
    await f.poll(batch([update(100)]))
    await f.poll(batch([update(99)]), 110, '', 110, 101)
    await f.poll(batch([update(98)]), 141, '', 141, 132)
    expect((await f.poll(batch([update(97)]), 140))?.loss).toBe(true)
    await f.restart()
    expect((await f.poll(batch([]), 141))?.loss).toBe(true)
    expect(f.offsets).toEqual([null, null, null, null, null])
  } finally { await f.close() }
})
