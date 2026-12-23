import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

const PANE = 'long-task-progress'
const THRESHOLD_MIN = 30
const STALE_MS = 6 * 3600_000
// A finished subagent's bar removes itself this long after it turns green.
const SUB_FADE_MS = 10 * 60_000
// How often a session looks at its subagents, how often it writes a sign of life
// (`updatedAt`) on their bars, and how many looks without one, about 3 minutes, mean
// that the session that owned a bar is gone. Looks are counted, not clock time: a
// computer that slept makes every sign old at once, and no look happens asleep.
const LOOK_MS = 15_000
const BEAT_MS = 45_000
const DEAD_LOOKS = 12
const tick = atom({ plugin: 'long-task-progress', key: 'tick' } as const, 0, {
  shape: 'tick-1',
})

// One bar. `auto` bars come from a session's background jobs (shell commands,
// subagents, monitors) that nobody reported: no expected time, so they show
// elapsed time only, and only once they have run past the threshold.
type Task = {
  key: string
  sid: string
  name: string
  session: string
  startedAt: number
  expectedMin?: number
  auto?: boolean
  // A subagent's bar: drawn under its session's running bars when it has any.
  sub?: boolean
  // Set on a subagent's bar whose session gives signs of life (0.5.1 and later);
  // only such a bar is judged by their absence.
  beat?: boolean
  done?: number
  total?: number
  unit?: string
  detail?: string
  file?: string
  pattern?: string
  countLines?: boolean
  finishedAt?: number
  hidden?: boolean
  updatedAt: number
}
type Input = {
  task: string
  session?: string
  expected_minutes: number
  done?: number
  total?: number
  unit?: string
  detail?: string
  progress_file?: string
  progress_pattern?: string
  count_lines?: boolean
  is_finished?: boolean
}
type Bg = { id: string; type: string; status: string; description: string; agent_type?: string }

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
// 12-hour ("4:40 PM") or 24-hour ("16:40") times; the choice is kept in $.store
// as 'clock24', so it is the same in every session and survives restarts.
const clockAs = (ms: number, h24: boolean) =>
  new Date(ms).toLocaleTimeString([], h24
    ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
    : { hour: 'numeric', minute: '2-digit', hour12: true })
const mins = (min: number) =>
  min < 60 ? `${Math.round(min)} min` : `${Math.floor(min / 60)} h ${Math.round(min % 60)} min`
const left = (min: number) => (min < 1 ? 'under 1 min left' : `${mins(min)} left`)
const num = (n: number) => n.toLocaleString('en-US')

function pct(t: Task, now: number) {
  if (t.finishedAt) return 100
  if (t.total && t.done !== undefined) return Math.min(99, Math.round((t.done / t.total) * 100))
  if (!t.expectedMin) return -1
  return Math.min(99, Math.round(((now - t.startedAt) / (t.expectedMin * 60000)) * 100))
}
function etaMs(t: Task, now: number) {
  const el = now - t.startedAt
  if (t.total && t.done && t.done > 0) return t.startedAt + Math.max(el, el / (t.done / t.total))
  if (!t.expectedMin) return -1
  return t.startedAt + t.expectedMin * 60000
}
function fine(t: Task) {
  const bits: string[] = []
  if (t.total && t.done !== undefined) bits.push(`${num(t.done)} of ${num(t.total)} ${t.unit ?? ''}`.trim())
  if (t.detail) bits.push(t.detail)
  if (t.auto && bits.length === 0) bits.push('background job')
  return bits.join(' · ')
}

// What the pane and footer show: not hidden by its X; an auto bar only past
// the threshold and only while its session reports no running task of its own.
function visible(all: Record<string, Task>, now: number): Task[] {
  const list = Object.values(all)
  const reporting = new Set(list.filter(t => !t.auto && !t.finishedAt).map(t => t.sid))
  return list
    .filter(t => !t.hidden)
    .filter(t => !(t.sub && t.finishedAt && now - t.finishedAt > SUB_FADE_MS))
    .filter(t => !t.auto || (now - t.startedAt >= THRESHOLD_MIN * 60000 && !reporting.has(t.sid)))
    .sort((a, b) => a.startedAt - b.startedAt)
}

async function load($: any): Promise<Record<string, Task>> {
  return ((await $.store.get('tasks')) as Record<string, Task> | undefined) ?? {}
}

// Read, change and write the shared list, retrying when another session wrote first.
async function edit($: any, fn: (all: Record<string, Task>) => void) {
  for (let tries = 0; tries < 5; tries++) {
    const held = await $.store.get('tasks', { isVersioned: true })
    // An older Claude Code has no versions: it answers the bare list and writes at once.
    const isVersioned = typeof held?.version === 'number'
    const all = { ...(((isVersioned ? held.value : held) as Record<string, Task> | undefined) ?? {}) }
    fn(all)
    const r = isVersioned ? await $.store.set('tasks', all, { ifVersion: held.version }) : await $.store.set('tasks', all)
    if (!r || r.isSet) break
  }
  await update($, tick, n => n + 1)
}

// The red X: takes the bar off the pane and nothing else. It never touches
// the task itself; a running task keeps running, and is stopped in its session.
async function dismiss($: any, key: string) {
  await edit($, all => {
    const t = all[key]
    if (!t) return
    if (t.finishedAt) delete all[key]
    else all[key] = { ...t, hidden: true }
  })
}

async function setClock24($: any, h24: boolean) {
  await $.store.set('clock24', h24)
  await update($, tick, n => n + 1)
}

async function sessionName($: any): Promise<string> {
  const sid = await $.session.id()
  const names = ((await $.store.get('names')) as Record<string, string> | undefined) ?? {}
  return names[sid] ?? `Session ${sid.slice(0, 8)}`
}

// Opens the pane in this session the first time a bar it has not shown yet appears.
async function autoOpen($: any) {
  const now = await $.clock.now()
  const shown = visible(await load($), now).filter(t => !t.finishedAt && !t.sub)
  const fresh = shown.filter(t => !opened.has(t.key))
  if (fresh.length === 0) return
  fresh.forEach(t => opened.add(t.key))
  void $.ui.open({ id: PANE, title: 'Long tasks' })
}
const opened = new Set<string>()
// Set once the button has been placed on model-selector's row this session.
let besideModelSelector = false

// Reads each running bar's progress file and stores what it says: the bar
// moves while the job runs in the background and Claude is not replying.
const DEFAULT_PATTERN = String.raw`(\d[\d,]*)\s*(?:/|of)\s*(\d[\d,]*)`
const toNum = (s?: string) => (s ? Number(s.replace(/,/g, '')) : undefined)
async function pollFiles($: any) {
  const all = await load($)
  const found: Record<string, { done: number; total?: number }> = {}
  for (const t of Object.values(all)) {
    if (!t.file || t.finishedAt) continue
    try {
      const { size } = await $.fs.stat(t.file)
      let done: number | undefined, total: number | undefined
      if (t.countLines) {
        const text = size > 4_000_000 ? '' : await $.fs.read(t.file)
        done = text.split(/\r?\n/).filter((l: string) => l.trim()).length
      } else {
        const offset = Math.max(0, size - 65536)
        const tail = await $.fs.read(t.file, { offset, length: size - offset })
        const re = new RegExp(t.pattern || DEFAULT_PATTERN, 'gi')
        let m: RegExpExecArray | null, last: RegExpExecArray | null = null
        while ((m = re.exec(tail))) { last = m; if (m[0] === '') re.lastIndex++ }
        if (last) { done = toNum(last[1]); total = toNum(last[2]) }
      }
      if (done !== undefined && (done !== t.done || (total && total !== t.total))) found[t.key] = { done, total }
    } catch {}
  }
  if (Object.keys(found).length === 0) return
  const now = await $.clock.now()
  await edit($, a => {
    for (const [k, v] of Object.entries(found)) {
      const t = a[k]
      if (t && !t.finishedAt) a[k] = { ...t, done: v.done, total: v.total ?? t.total, updatedAt: now }
    }
  })
}

// Takes down the bars of subagents that are no longer running. An interrupt, a crash
// or a restart ends a subagent without a SubagentStop, and its bar would say
// "running" for hours. A session judges its own subagents by the engine's list, and
// those of another session by whether that session still gives signs of life.
const ENDED = ['completed', 'failed', 'killed']
const looks = new Map<string, { updatedAt: number; n: number }>()
async function checkSubagents($: any) {
  const bars = Object.values(await load($)).filter(t => t.sub && !t.finishedAt)
  for (const k of looks.keys()) if (!bars.some(t => t.key === k)) looks.delete(k)
  if (bars.length === 0) return
  const sid = await $.session.id()
  const now = await $.clock.now()
  // Unreadable list: nothing is known about this session's own, so none is dropped.
  let agents: { id: string; status: string }[] | undefined
  try { agents = await $.agent.list() } catch {}
  const status = new Map((agents ?? []).map(a => [a.id, a.status] as const))
  const fates = new Map<string, { seen: number; to: 'alive' | 'done' | 'gone' }>()
  for (const t of bars) {
    const at = status.get(t.key.slice(t.key.indexOf(':agent:') + 7))
    if (at !== undefined && !ENDED.includes(at)) {
      if (now - t.updatedAt >= BEAT_MS) fates.set(t.key, { seen: t.updatedAt, to: 'alive' })
    } else if (at !== undefined) {
      fates.set(t.key, { seen: t.updatedAt, to: at === 'completed' ? 'done' : 'gone' })
    } else if (t.sid === sid) {
      // One that only just started may not be on the list yet.
      if (agents && now - t.updatedAt >= LOOK_MS) fates.set(t.key, { seen: t.updatedAt, to: 'gone' })
    } else if (t.beat) {
      const last = looks.get(t.key)
      const n = last && last.updatedAt === t.updatedAt ? last.n + 1 : 0
      looks.set(t.key, { updatedAt: t.updatedAt, n })
      if (n >= DEAD_LOOKS) fates.set(t.key, { seen: t.updatedAt, to: 'gone' })
    }
  }
  if (fates.size === 0) return
  await edit($, all => {
    for (const [k, { seen, to }] of fates) {
      const t = all[k]
      // Written since it was read: it restarted, or its session spoke up.
      if (!t || t.finishedAt || t.updatedAt !== seen) continue
      if (to === 'gone') delete all[k]
      else all[k] = to === 'done' ? { ...t, finishedAt: now, updatedAt: now } : { ...t, beat: true, updatedAt: now }
    }
  })
}

function openButton($: any, Button: any) {
  return <Button key="open-task-progress" label="Open Task Progress bars" dimColor onPress={() => $.ui.open({ id: PANE, title: 'Long tasks' })} />
}

// The pane's order: bars by start time; a subagent's bar goes right under the last
// bar of its session while that session has a running bar of its own (nested),
// otherwise it is listed like any other bar.
function arrange(list: Task[]): { t: Task; nested: boolean }[] {
  const own = list.filter(t => !t.sub)
  const hasRunning = new Set(own.filter(t => !t.finishedAt).map(t => t.sid))
  const lastOwn = new Map<string, string>()
  for (const t of own) lastOwn.set(t.sid, t.key)
  const nestedBy = new Map<string, Task[]>()
  const top: Task[] = [...own]
  for (const t of list.filter(t => t.sub)) {
    if (hasRunning.has(t.sid)) nestedBy.set(t.sid, [...(nestedBy.get(t.sid) ?? []), t])
    else top.push(t)
  }
  top.sort((a, b) => a.startedAt - b.startedAt)
  const out: { t: Task; nested: boolean }[] = []
  for (const t of top) {
    out.push({ t, nested: false })
    if (!t.sub && lastOwn.get(t.sid) === t.key) for (const s of nestedBy.get(t.sid) ?? []) out.push({ t: s, nested: true })
  }
  return out
}

// Subagent names: the Agent tool's short description, seen at agent.spawn and
// taken by the next SubagentStart of the same type.
const spawned: { type: string; description: string }[] = []

export const register: Register = (on, options) => {
  on('classic.SessionStart', async ($, e, next) => {
    const title = (e as any).session_title as string | undefined
    if (title) {
      const sid = await $.session.id()
      const names = ((await $.store.get('names')) as Record<string, string> | undefined) ?? {}
      if (names[sid] !== title) await $.store.set('names', { ...names, [sid]: title })
    }
    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e)) as any)

  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'report_long_task',
      title: 'Report long task',
      isDeferred: false,
      description:
        `Report progress of a job expected to take longer than ${THRESHOLD_MIN} minutes (scans, renders, tests, batch processing, helpers, long loops). ` +
        'Call it yourself, unasked: once when the job starts, again when real progress changes (at most every few minutes), and with is_finished true at the end. ' +
        'Skip jobs under 30 minutes. Pass done/total/unit when something is countable (files, frames, checks, GB); otherwise omit them and the bar runs on elapsed time against expected_minutes.',
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Short task name, used as the identity (keep it the same across calls)' },
          session: { type: 'string', description: "This session's title, if you know it" },
          expected_minutes: { type: 'number', description: 'Expected total duration in minutes' },
          done: { type: 'number', description: 'Units finished so far' },
          total: { type: 'number', description: 'Total units' },
          unit: { type: 'string', description: 'Unit word, e.g. files, frames, checks, GB' },
          detail: { type: 'string', description: 'Extra fine print, e.g. "2.1 of 4.8 GB"' },
          progress_file: { type: 'string', description: 'Absolute path of a log or progress file the job keeps writing to. The bar reads it every 15 s and moves by itself, so give this for any background job. Make the job print lines like "123/1485" or "123 of 1485".' },
          progress_pattern: { type: 'string', description: 'Optional regex for progress_file; its last match gives done (group 1) and total (group 2, optional). Default matches "123/1485" or "123 of 1485".' },
          count_lines: { type: 'boolean', description: 'Instead of a pattern: each non-empty line of progress_file is one finished unit (e.g. a results CSV). Give total too.' },
          is_finished: { type: 'boolean', description: 'True when the task is complete' },
        },
        required: ['task', 'expected_minutes'],
      },
    })
    await $.command.register({ name: 'long-tasks', description: 'Open the Long tasks pane (progress bars from all sessions)' })
    // Every 5 s: redraw, and open the pane for a bar this session has not shown yet
    // (a task reported here or in any other session, or an auto bar crossing 30 min).
    $.clock.every(5000, async () => {
      await update($, tick, n => n + 1)
      await autoOpen($)
    })
    $.clock.every(15000, () => pollFiles($))
    $.clock.every(LOOK_MS, () => checkSubagents($))
    return next(e)
  })

  // Tells Claude, in every session, to report long jobs by itself.
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    return {
      sections: [
        ...r.sections,
        {
          id: 'long-task-progress:rule',
          scope: 'session',
          text:
            `Whenever you start work you expect to take longer than ${THRESHOLD_MIN} minutes (a scan, render, test run, batch job, background helper or long loop), ` +
            'call the report_long_task tool yourself, without being asked: at the start with expected_minutes, done/total/unit when the work is countable, and progress_file when the job runs in the background ' +
            '(have the job print "done/total" lines to its log, so the bar moves by itself while you are idle); report again as progress changes, ' +
            'and with is_finished true when it ends. The person watches these as progress bars.',
        },
      ],
    }
  })

  on('command.run', { command: 'long-tasks' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Long tasks' })
    return { text: 'Long tasks pane opened.' }
  })

  // Background jobs, seen when each turn ends: new ones are added as auto bars,
  // ones no longer running are marked finished.
  on('classic.Stop', async ($, e, next) => {
    const bg = (((e as any).background_tasks ?? []) as Bg[]).filter(b => (b.status === 'running' || b.status === 'pending') && !b.agent_type)
    const sid = await $.session.id()
    const now = await $.clock.now()
    const session = await sessionName($)
    await edit($, all => {
      const live = new Set(bg.map(b => `${sid}:bg:${b.id}`))
      for (const b of bg) {
        const key = `${sid}:bg:${b.id}`
        const old = all[key]
        all[key] = old
          ? { ...old, updatedAt: now, session }
          : { key, sid, name: b.description.split('\n')[0]!.slice(0, 60) || b.type, session, startedAt: now, auto: true, updatedAt: now }
      }
      for (const [k, t] of Object.entries(all)) {
        if (t.auto && t.sid === sid && !t.finishedAt && !live.has(k)) {
          // Ended before it ever showed: drop it; otherwise it turns green.
          if (now - t.startedAt < THRESHOLD_MIN * 60000) delete all[k]
          else all[k] = { ...t, finishedAt: now, updatedAt: now }
        }
        if (!t.finishedAt && now - t.updatedAt > STALE_MS) delete all[k]
        if (t.sub && t.finishedAt && now - t.finishedAt > SUB_FADE_MS) delete all[k]
      }
    })
    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e)) as any)

  // Subagents: a bar as soon as one starts; green when it finishes, gone 10 min later.
  // One that was interrupted or failed loses its bar at once: it is not "Done".
  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    if (!('deny' in (r as any))) {
      spawned.push({ type: e.subagentType, description: e.description })
      if (spawned.length > 50) spawned.shift()
    }
    return r
  }).catch(($, e, next) => (next.called ? undefined : next(e)) as any)

  on('classic.SubagentStart', async ($, e, next) => {
    const a = e as any as { agent_id: string; agent_type: string }
    const i = spawned.findIndex(s => s.type === a.agent_type)
    const description = i >= 0 ? spawned.splice(i, 1)[0]!.description : ''
    const sid = await $.session.id()
    const now = await $.clock.now()
    const session = await sessionName($)
    const key = `${sid}:agent:${a.agent_id}`
    await edit($, all => {
      const old = all[key]
      all[key] = old
        ? { ...old, beat: true, finishedAt: undefined, updatedAt: now }
        : { key, sid, name: (description || a.agent_type || 'Subagent').slice(0, 60), session, startedAt: now, sub: true, beat: true, detail: `subagent · ${a.agent_type}`, updatedAt: now }
    })
    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e)) as any)

  on('classic.SubagentStop', async ($, e, next) => {
    const a = e as any as { agent_id: string }
    const sid = await $.session.id()
    const now = await $.clock.now()
    const key = `${sid}:agent:${a.agent_id}`
    await edit($, all => {
      const t = all[key]
      if (t && !t.finishedAt) all[key] = { ...t, finishedAt: now, updatedAt: now }
    })
    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e)) as any)

  // Every end of a subagent's run, an interrupt included, which SubagentStop does not tell.
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) return next(e)
    const key = `${await $.session.id()}:agent:${e.agentId}`
    const now = await $.clock.now()
    const isCut = e.reason === 'aborted' || e.reason === 'error'
    const held = (await load($))[key]
    if (held && (isCut || !held.finishedAt))
      await edit($, all => {
        const t = all[key]
        if (!t) return
        if (isCut) delete all[key]
        else if (!t.finishedAt) all[key] = { ...t, finishedAt: now, updatedAt: now }
      })
    return next(e)
  }).catch(($, e, next) => (next.called ? undefined : next(e)) as any)

  on('tool.call', { tool: 'mcp__long-task-progress__report_long_task' }, async ($, e) => {
    const i = e as unknown as Input
    const now = await $.clock.now()
    const sid = await $.session.id()
    const key = `${sid}:${i.task}`
    const session = i.session || (await sessionName($))
    await edit($, all => {
      const old = all[key]
      all[key] = {
        key, sid, name: i.task, session, updatedAt: now,
        startedAt: old?.startedAt ?? now,
        expectedMin: i.expected_minutes,
        done: i.done ?? old?.done, total: i.total ?? old?.total,
        unit: i.unit ?? old?.unit, detail: i.detail ?? old?.detail,
        hidden: old?.hidden,
        file: i.progress_file ?? old?.file,
        pattern: i.progress_pattern ?? old?.pattern,
        countLines: i.count_lines ?? old?.countLines,
        finishedAt: i.is_finished ? now : undefined,
      }
    })
    if (i.expected_minutes > THRESHOLD_MIN) await autoOpen($)
    return { result: 'Progress recorded.' }
  })

  // "Open Task Progress bars": a button above the prompt box that reopens the pane
  // after it was closed. Where the model-selector mod draws its "Open Model Selector"
  // button there, this one sits on the same row, to its right; otherwise it has a row
  // of its own. Same look as that button: a plain dim Button with a label.
  on('ui.render', { component: 'AbovePrompt', plugin: 'model-selector' }, async ($, e, next) => {
    const row = await next(e)
    if (e.props.hasSurvey) return row
    besideModelSelector = true
    const { Box, Button } = $.ui.resolve(e) as any
    // Where this mod runs above model-selector, `row` holds its button: put ours to its
    // right. Where it runs beneath, model-selector stacks whatever we answer above its own
    // button, so ours gets its own line with a row of space under it (no overlap).
    const holdsIt = (next as any).trace?.some((t: any) => t.plugin === 'model-selector')
    if (holdsIt)
      return (
        <Box flexDirection="row" gap={1} alignItems="flex-end">
          {row}
          {openButton($, Button)}
        </Box>
      )
    return (
      <Box flexDirection="column">
        {row}
        <Box flexDirection="row" marginBottom={1}>{openButton($, Button)}</Box>
      </Box>
    )
  }).catch(($, e, next) => (next.called ? undefined : next(e)) as any)
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || besideModelSelector) return next(e)
    const { Box, Button } = $.ui.resolve(e) as any
    return <Box flexDirection="row">{openButton($, Button)}</Box>
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Svg, Button } = $.ui.resolve(e) as any
    await read($, tick)
    const now = await $.clock.now()
    const list = visible(await load($), now)
    const h24 = ((await $.store.get('clock24')) as boolean | undefined) === true
    const clock = (ms: number) => clockAs(ms, h24)
    // The 12h / 24h switch: the bold one is in use; a press flips it for every session.
    const fmt = (
      <Button key="clock-format" plain label={h24 ? 'Show times in 12-hour format' : 'Show times in 24-hour format'} onPress={() => setClock24($, !h24)}>
        <Text bold={!h24} dimColor={h24}>12h</Text><Text dimColor>/</Text><Text bold={h24} dimColor={!h24}>24h</Text>
      </Button>
    )
    if (list.length === 0)
      return <Box flexDirection="column" gap={1}><Text dimColor>No long tasks. Nothing to show.</Text>{fmt}</Box>

    const running = list.filter(t => !t.finishedAt).length
    const head = (
      <Box flexDirection="row" gap={2}>
        <Text dimColor>{running} running · {list.length - running} done · now {clock(now)}</Text>
        {fmt}
      </Box>
    )
    // Every bar has the X. It removes the bar from view only; the task is not stopped.
    const x = (t: Task) => (
      <Button key={`rm:${t.key}`} plain label={`Remove ${t.name} from view (does not stop it)`} onPress={() => dismiss($, t.key)}>
        <Text color="red">✕</Text>
      </Button>
    )

    if (!Svg)
      return (
        <Box flexDirection="column">
          {head}
          {arrange(list).map(({ t, nested }) => {
            const p = pct(t, now)
            const eta = etaMs(t, now)
            return (
              <Box key={t.key} flexDirection="column" marginTop={1} marginLeft={nested ? 3 : 0}>
                <Box flexDirection="row" gap={1}>{x(t)}<Text>{t.name}  {t.finishedAt ? 'Done' : p < 0 ? '' : `${p}%`}  (session: {t.session})</Text></Box>
                {p >= 0 && <Text dimColor>{clock(t.startedAt)} {'█'.repeat(Math.round(p / 5))}{'░'.repeat(20 - Math.round(p / 5))} {eta > 0 ? clock(eta) : ''}</Text>}
                <Text dimColor>{fine(t)} {t.finishedAt ? `Finished ${clock(t.finishedAt)}` : eta > 0 ? left((eta - now) / 60000) : `running ${mins((now - t.startedAt) / 60000)}`}</Text>
              </Box>
            )
          })}
        </Box>
      )

    const W = 290, H = 56
    const draw = (t: Task, W: number) => {
      const p = pct(t, now), bx = 52, bw = W - 104
      const d = !!t.finishedAt
      const unknown = p < 0
      const fillW = unknown ? 0 : (bw * p) / 100
      const eta = d ? t.finishedAt! : etaMs(t, now)
      const lt = d ? `Finished ${clock(eta)}` : unknown ? `running ${mins((now - t.startedAt) / 60000)}` : left((eta - now) / 60000)
      const col = d ? '#22a06b' : '#3b82f6'
      const ltc = d ? '#22a06b' : '#7d7d78'
      const right = d ? 'Done' : unknown ? '' : p + '%'
      // No expected time: a segment sliding along the track instead of a fill.
      const slide = unknown && !d
        ? `<rect x="${bx}" y="24" width="${bw * 0.25}" height="5" rx="2.5" fill="${col}"><animate attributeName="x" values="${bx};${bx + bw * 0.75};${bx}" dur="2.4s" repeatCount="indefinite"/></rect>`
        : ''
      return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><g><title>Session: ${esc(t.session)}</title>
<rect x="0" y="0" width="${W}" height="${H}" fill="transparent"/>
<text x="0" y="14" font-size="13" fill="#9a9a94" font-family="sans-serif">${esc(t.name)}</text>
<text x="${W}" y="14" font-size="13" fill="${d ? '#22a06b' : '#9a9a94'}" font-family="sans-serif" text-anchor="end">${right}</text>
<text x="0" y="33" font-size="11" fill="#7d7d78" font-family="sans-serif">${clock(t.startedAt)}</text>
<rect x="${bx}" y="24" width="${bw}" height="5" rx="2.5" fill="#88888844"/>
${unknown && !d ? slide : `<rect x="${bx}" y="24" width="${d ? bw : fillW}" height="5" rx="2.5" fill="${col}"/>`}
${d || unknown ? '' : `<rect x="${bx + fillW - 1}" y="20" width="2" height="13" rx="1" fill="#c8c8c2"/>`}
<text x="${W}" y="33" font-size="11" fill="#7d7d78" font-family="sans-serif" text-anchor="end">${eta > 0 ? clock(eta) : ''}</text>
<text x="0" y="50" font-size="11" fill="#7d7d78" font-family="sans-serif">${esc(fine(t))}</text>
<text x="${W}" y="50" font-size="11" fill="${ltc}" font-family="sans-serif" text-anchor="end">${lt}</text></g></svg>`
    }
    return (
      <Box flexDirection="column" gap={1}>
        {head}
        {arrange(list).map(({ t, nested }) => (
          <Box key={t.key} flexDirection="row" gap={1} alignItems="flex-start" marginLeft={nested ? 3 : 0}>
            {x(t)}
            <Svg source={draw(t, nested ? W - 24 : W)} width={nested ? W - 24 : W} height={H} isInteractive alt={`${t.name} ${t.finishedAt ? 'done' : pct(t, now) < 0 ? 'running' : pct(t, now) + '%'} (session ${t.session})`} />
          </Box>
        ))}
      </Box>
    )
  })
}
