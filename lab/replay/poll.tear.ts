import { choice, expect, host, test } from '@anomaly/tear/mbt'
import { Schema } from 'effect'
import { batch, fixture, update, type Update } from './poll'

type Action = { op: 'receive' | 'during' | 'after' | 'lost' | 'empty' | 'restart' }
type Lab = { f: ReturnType<typeof fixture>, pending: Update[], serial: number }
type History = { committed: number[], next: number | null }
const decode = Schema.decodeUnknownSync(Schema.NullOr(Schema.Struct({
  offset: Schema.NullOr(Schema.Number), offered: Schema.Array(Schema.Number),
})))

const bot = host<Lab, Action, ReturnType<typeof decode>, number[]>({
  async open() {
    const f = fixture()
    await f.ready()
    return { f, pending: [], serial: 0 }
  },
  async act(lab, { op }, ctx) {
    const { f, pending } = lab
    if (op === 'restart') { await f.restart(); return null }
    if (op !== 'empty') pending.push(update(++lab.serial), update(++lab.serial))
    const offered: number[] = []
    await f.poll(() => {
      const offset = f.offsets.at(-1) ?? 0
      while (pending.length && pending[0].update_id < offset) pending.shift()
      const prefix = pending.slice(0, 100)
      if (op === 'lost') return new Response('')
      offered.push(...prefix.map(x => x.update_id))
      return new Response(batch(prefix.reverse(), offered))
    }, 100, op === 'during' || op === 'after' ? op : '')
    if (ctx.bug === 'lose-work') f.db.run('DELETE FROM effects')
    return { offset: f.offsets.at(-1) ?? null, offered }
  },
  observe: ({ f }) => f.work(),
  close: ({ f }) => f.close(),
})

export default test<Action, History, { bot: typeof bot }>({
  id: 'poll', bug: 'lose-work', maxSteps: 10, hosts: { bot },
  state: () => ({ committed: [], next: null }),
  choices() {
    const ops: Action['op'][] = ['receive', 'during', 'after', 'lost', 'empty', 'restart']
    return ops.map(op => choice<Action>({ op }))
  },
  act(w, a) { w.hosts.bot.send(a) },
  reply({ state }, { action }, raw) {
    const result = decode(raw)
    if (result) expect(result.offset, 'fresh-offset').toEqual(state.next)
    state.next = null
    if (!result || action.op === 'during' || !result.offered.length) return
    state.committed = Array.from(new Set([...state.committed, ...result.offered]))
    if (action.op !== 'after') state.next = Math.max(...result.offered) + 1
  },
  check(w) { expect(w.snapshots.bot, 'durable-private-work').toEqual([...w.state.committed]) },
})
