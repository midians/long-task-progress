import { expect, mock, test } from 'claude-code/testing'

const ME = 'session-me'
const OTHER = 'session-other'
const T0 = 1_800_000_000_000
const MIN = 60_000

type Agent = { id: string; status: string }

// Everything beneath the mod: a clock the test moves, a store it can read, and the
// list of agents this session has.
function world(on: any, tasks: Record<string, any> = {}) {
  const clock = mock.clock(on, { now: T0 })
  const kept: Record<string, any> = { tasks }
  let version = 1
  const w = { clock, kept, agents: [] as Agent[], listFails: false, writes: 0, tasks: () => kept.tasks as Record<string, any> }
  on('store.get', (_: any, e: any) => ({ value: kept[e.key], version }))
  on('store.set', (_: any, e: any) => {
    if (e.ifVersion !== undefined && e.ifVersion !== version) return { value: { isSet: false, version } }
    kept[e.key] = e.value
    version++
    w.writes++
    return { value: { isSet: true, version } }
  })
  on('agent.list', () => {
    if (w.listFails) throw new Error('no list')
    return { value: w.agents }
  })
  on('session.id', () => ({ value: ME }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'long-tasks' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__long-task-progress__report_long_task' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('classic.SubagentStart', () => ({}))
  on('classic.SubagentStop', () => ({}))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  return w
}
const boot = ($: any) => $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
const begin = ($: any, w: any, id: string) => {
  w.agents.push({ id, status: 'running' })
  return $.classic.SubagentStart({ agent_id: id, agent_type: 'general-purpose' })
}
const ended = ($: any, id: string, reason: string) =>
  $.turn.complete({ agentId: id, reason, answer: '', durationMs: 1, isAborted: reason === 'aborted', turnId: 't' })
const key = (sid: string, id: string) => `${sid}:agent:${id}`
const bar = (sid: string, id: string, more = {}) => ({
  [key(sid, id)]: { key: key(sid, id), sid, name: id, session: sid, startedAt: T0 - MIN, updatedAt: T0 - MIN, sub: true, beat: true, ...more },
})

test('a change to one bar keeps the others', async ($: any, on: any) => {
  const w = world(on, bar(OTHER, 'live'))
  await boot($)
  await begin($, w, 'a1')
  expect(Object.keys(w.tasks()).length).toBe(2)
})

test('an interrupted subagent leaves no bar', async ($: any, on: any) => {
  const w = world(on)
  await boot($)
  await begin($, w, 'a1')
  expect(w.tasks()[key(ME, 'a1')].name).toBe('general-purpose')
  await ended($, 'a1', 'aborted')
  expect(w.tasks()[key(ME, 'a1')]).toBeUndefined()
})

test('a subagent that answered turns green', async ($: any, on: any) => {
  const w = world(on)
  await boot($)
  await begin($, w, 'a1')
  await ended($, 'a1', 'answer')
  expect(w.tasks()[key(ME, 'a1')].finishedAt).toBe(T0)
})

test('the end of the main turn touches no bar', async ($: any, on: any) => {
  const w = world(on)
  await boot($)
  await begin($, w, 'a1')
  await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 1, isAborted: true, turnId: 't' })
  expect(w.tasks()[key(ME, 'a1')].finishedAt).toBeUndefined()
})

test('a subagent that ended with no event at all is dropped once it is off the list', async ($: any, on: any) => {
  const w = world(on)
  await boot($)
  await begin($, w, 'gone')
  await begin($, w, 'killed')
  await begin($, w, 'done')
  await begin($, w, 'live')
  w.agents = [{ id: 'killed', status: 'killed' }, { id: 'done', status: 'completed' }, { id: 'live', status: 'running' }]
  await w.clock.advance(MIN)
  expect(w.tasks()[key(ME, 'gone')]).toBeUndefined()
  expect(w.tasks()[key(ME, 'killed')]).toBeUndefined()
  expect(typeof w.tasks()[key(ME, 'done')].finishedAt).toBe('number')
  expect(w.tasks()[key(ME, 'live')].finishedAt).toBeUndefined()
})

test('a crashed session has its subagent bars dropped by any other session', async ($: any, on: any) => {
  const w = world(on, bar(OTHER, 'dead'))
  await boot($)
  await w.clock.advance(2 * MIN)
  expect(w.tasks()[key(OTHER, 'dead')]).toBeDefined()
  await w.clock.advance(3 * MIN)
  expect(w.tasks()[key(OTHER, 'dead')]).toBeUndefined()
})

test('a living session keeps its bars, also after the computer slept', async ($: any, on: any) => {
  // Asleep for 9 hours: the last sign of life is old, and the owner gives the next one shortly.
  const w = world(on, bar(OTHER, 'live', { updatedAt: T0 - 9 * 60 * MIN }))
  await boot($)
  for (let i = 0; i < 20; i++) {
    await w.clock.advance(MIN)
    const t = w.tasks()[key(OTHER, 'live')]
    expect(t).toBeDefined()
    w.kept.tasks = { ...w.tasks(), [t.key]: { ...t, updatedAt: w.clock.now() } }
  }
})

test('a long-running subagent keeps giving signs of life, without a write at every look', async ($: any, on: any) => {
  const w = world(on)
  await boot($)
  await begin($, w, 'a1')
  const before = w.writes
  await w.clock.advance(20 * MIN)
  const t = w.tasks()[key(ME, 'a1')]
  expect(t.finishedAt).toBeUndefined()
  expect(w.clock.now() - t.updatedAt <= 1.5 * MIN).toBe(true)
  // One every 45 s at most: 26 in 20 minutes, where a write at every look would make 80.
  expect(w.writes - before <= 27).toBe(true)
})

test('bars from an earlier version, reported tasks and background jobs are left alone', async ($: any, on: any) => {
  const old = bar(OTHER, 'old', { beat: undefined })
  const reported = { r: { key: 'r', sid: OTHER, name: 'r', session: 's', startedAt: T0, updatedAt: T0, expectedMin: 90 } }
  const auto = { b: { key: 'b', sid: OTHER, name: 'b', session: 's', startedAt: T0, updatedAt: T0, auto: true } }
  const w = world(on, { ...old, ...reported, ...auto })
  await boot($)
  await w.clock.advance(20 * MIN)
  expect(Object.keys(w.tasks()).length).toBe(3)
  expect(w.tasks().r.finishedAt).toBeUndefined()
})

test('when the agent list cannot be read, no bar of this session is dropped', async ($: any, on: any) => {
  const w = world(on)
  await boot($)
  await begin($, w, 'a1')
  w.listFails = true
  await w.clock.advance(10 * MIN)
  expect(w.tasks()[key(ME, 'a1')]).toBeDefined()
})

test('a bar removed with the X stays hidden while its subagent runs', async ($: any, on: any) => {
  const w = world(on)
  await boot($)
  await begin($, w, 'a1')
  w.kept.tasks = { [key(ME, 'a1')]: { ...w.tasks()[key(ME, 'a1')], hidden: true } }
  await w.clock.advance(5 * MIN)
  expect(w.tasks()[key(ME, 'a1')].hidden).toBe(true)
})
