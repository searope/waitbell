import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Waiter, Waiting } from '../types'
import { readSettings, startFallback } from './fallback'

// One JSON marker per waiting session lives here; its chimer touches each every
// few seconds and bumps `chimes` on every chime.
const MARKERS = '.claude/plugins/data/waitbell-waitbell/state'
const STALE_MS = 30_000
const PANE = 'waitbell'
const KEY = 'waiting'
// Where to look for Python 3.8+; the Windows Store placeholder passes none of them.
const PYTHONS = [['python3'], ['python'], ['py', '-3']] as const

const waiting = atom({ plugin: 'waitbell', key: 'waiting' } as const,
  { minute: 0, list: [] }, { shape: 'waiting-1' })

const label = (w: Waiter) => w.title || w.sid.slice(0, 8)
// The desktop app opens any of its sessions by id with this link. Its needs-input
// link only knows sessions held on a permission prompt, not ones that finished.
const openUrl = (w: Waiter) =>
  `claude://code/continue?session=${encodeURIComponent(w.app)}&source=desktop_action`

// Desktop draws only https: links, so a button hands the claude:// link to the OS.
// A terminal session has no desktop record to open: Python brings its window forward.
async function openSession($: EngineInterface, c: Chimer, w: Waiter): Promise<void> {
  if (!w.app) {
    if (c.python === undefined) c.python = await findPython($, c.options)
    if (c.python && w.window) {
      await $.process.run([...c.python.argv, c.python.script, 'focus', String(w.window)],
                          { env: c.python.env, timeoutMs: 10_000 }).catch(() => undefined)
    }
    return
  }
  const url = openUrl(w)
  if ((await $.env.get('OS')) === 'Windows_NT') {
    // The shell's protocol handler; explorer.exe drops claude:// links silently.
    await $.process.run(['rundll32.exe', 'url.dll,FileProtocolHandler', url], { timeoutMs: 10_000 })
      .catch(() => undefined)
    return
  }
  await $.process.run(['xdg-open', url], { timeoutMs: 10_000 })
    .catch(() => $.process.run(['open', url], { timeoutMs: 10_000 }))
    .catch(() => undefined)
}

type Python = { argv: string[]; script: string; env: Record<string, string> }
// One session's chimer: Python's when it is installed (python stays undefined
// until the first wait looks for it, null when there is none), else the mod's own.
type Chimer = {
  options: Record<string, unknown>
  me: string
  dir: string
  python: Python | null | undefined
  fallback: { stop: () => Promise<void> } | null
  queue: Promise<void>
}

async function findPython($: EngineInterface, options: Record<string, unknown>): Promise<Python | null> {
  // Set over the host's own environment: what a settings hook would see.
  const env: Record<string, string> = { ...(await $.process.hookEnv().catch(() => ({}))) }
  for (const [k, v] of Object.entries(options)) {
    env[`CLAUDE_PLUGIN_OPTION_${k.toUpperCase()}`] = String(v)
  }
  if (!env.CLAUDE_PLUGIN_ROOT) return null
  const script = `${env.CLAUDE_PLUGIN_ROOT}/scripts/waiting_chime.py`
  for (const argv of PYTHONS) {
    const r = await $.process.run([...argv, script, 'probe'], { env, timeoutMs: 10_000 }).catch(() => null)
    if (r?.exitCode === 0 && r.stdout.startsWith('ok ')) return { argv: [...argv], script, env }
  }
  return null
}

// Start or stop chiming for this session; calls run one at a time, in order.
// `input` is the classic hook's stdin JSON, which the Python chimer reads as is.
function chimer($: EngineInterface, c: Chimer, cmd: 'start' | 'stop',
                input: { hook_event_name?: string; transcript_path?: string; cwd?: string }): Promise<void> {
  c.queue = c.queue.then(async () => {
    if (c.python === undefined) c.python = await findPython($, c.options)
    if (c.python) {
      // Nothing waits: skip starting Python, as after almost every tool call.
      if (cmd === 'stop' && !(await $.fs.exists(`${c.dir}/${c.me}.wait`).catch(() => true))) return
      await $.process.run([...c.python.argv, c.python.script, cmd], {
        env: c.python.env, timeoutMs: 15_000, stdin: JSON.stringify(input),
      }).catch(() => undefined)
      return
    }
    if (cmd === 'stop' && !c.fallback) return
    await c.fallback?.stop()
    c.fallback = cmd === 'start'
      ? await startFallback($, c.me, c.dir, readSettings(c.options), input.hook_event_name ?? '',
                            input.transcript_path ?? '', input.cwd ?? '')
      : null
  }).catch(() => undefined)
  return c.queue
}

function ago(ms: number): string {
  const m = Math.floor(ms / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

export const register: Register = (on, options) => {
  // Install-time switches; anything but an explicit false keeps them on.
  const showBanners = options.show_banners !== false
  const showBand = options.show_band !== false
  let me = ''
  let dir = ''
  let announced = 0   // this session's chimes already bannered
  let isBannerUp = false
  const c: Chimer = { options, me: '', dir: '', python: undefined, fallback: null, queue: Promise.resolve() }

  // The same moments the settings hooks would mark: a finished turn, or a
  // permission prompt or question, starts the chime; an answer, a tool that ran
  // or the session ending stops it.
  on('classic.Stop', async ($, e, next) => {
    void chimer($, c, 'start', e)
    return next(e)
  })
  on('classic.Notification', async ($, e, next) => {
    if (e.notification_type === 'permission_prompt' || e.notification_type === 'elicitation_dialog') {
      void chimer($, c, 'start', e)
    }
    return next(e)
  })
  on('classic.UserPromptSubmit', async ($, e, next) => {
    void chimer($, c, 'stop', e)
    return next(e)
  })
  on('classic.PostToolUse', async ($, e, next) => {
    void chimer($, c, 'stop', e)
    return next(e)
  })
  on('classic.SessionEnd', async ($, e, next) => {
    await chimer($, c, 'stop', e)
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'waitbell', description: 'Show the sessions waiting on you' })
    me = c.me = await $.session.id()
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
    dir = c.dir = `${home.replaceAll('\\', '/')}/${MARKERS}`

    const poll = async () => {
      const now = await $.clock.now()
      const list: Waiter[] = []
      const entries = await $.fs.list(dir).catch(() => [])
      for (const entry of entries) {
        if (entry.kind !== 'file' || !entry.name.endsWith('.wait')) continue
        const path = `${dir}/${entry.name}`
        try {
          if (now - (await $.fs.stat(path)).mtimeMs > STALE_MS) continue  // its chimer died
          const t = JSON.parse(await $.fs.read(path))
          list.push({ sid: entry.name.slice(0, -5), app: String(t.app ?? ''), window: Number(t.window) || 0, title: String(t.title ?? ''),
                      since: Number(t.since) * 1000, chimes: Number(t.chimes) || 0 })
        } catch {
          // an older marker format, or one caught mid-write: read it next time
        }
      }
      list.sort((a, b) => a.since - b.since)

      const minute = Math.floor(now / 60_000)
      const before = await read($, waiting)
      if (before.minute !== minute || JSON.stringify(before.list) !== JSON.stringify(list)) {
        await update($, waiting, () => ({ minute, list }))
      }

      const mine = list.find(w => w.sid === me)
      if (!mine) {
        announced = 0
      } else if (showBanners && mine.chimes > announced) {
        announced = mine.chimes
        // The app raises its own banner as a wait begins; ours start with the reminders.
        if (!(mine.chimes === 1 && now - mine.since < 10_000)) {
          const title = list.length === 1
            ? `${label(mine)} is waiting on you`
            : `${list.length} sessions are waiting on you`
          const text = list.map(w => `${label(w)} · ${ago(now - w.since)}`).join('\n')
          isBannerUp = (await $.ui.notify(text, { title, key: KEY }).catch(() => null))?.isSent ?? false
        }
      }
      if (list.length === 0 && isBannerUp) {
        isBannerUp = false
        await $.ui.cancelNotify(KEY).catch(() => undefined)
      }
    }

    $.clock.every(2000, () => void poll())
    return next(e)
  })

  on('command.run', { command: 'waitbell' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Waiting on you' })
    return { text: 'Opened the list of sessions waiting on you.' }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const { minute, list } = await read($, waiting)
    const others = list.filter(w => w.sid !== me)
    if (!showBand || e.props.hasSurvey || others.length === 0) {
      return next(e)
    }
    const { Box, Button, Text } = $.ui.resolve(e)
    const now = minute * 60_000
    return (
      <Box>
        <Text bold>Waiting on you: </Text>
        {others.map(w => w.app || w.window
          ? <Button key={`open-${w.sid}`} label={`${label(w)} (${ago(now - w.since)})`} onPress={() => openSession($, c, w)} />
          : <Text>{`${label(w)} (${ago(now - w.since)}) `}</Text>)}
      </Box>
    )
  })

  // The desktop app draws its own banners (usage limits and the like) in the strip
  // the row above uses, hiding it; the gutter beside the message box stays free.
  on('ui.render', { component: 'BesidePrompt' }, async ($, e, next) => {
    if (!showBand || e.surface !== 'desktop') return next(e)
    const { list } = await read($, waiting)
    const count = list.filter(w => w.sid !== me).length
    const text = `${count} waiting`
    if (count === 0 || e.props.maxColumns < text.length) return next(e)
    const { Text } = $.ui.resolve(e)
    return <Text bold>{text}</Text>
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const { minute, list } = await read($, waiting)
    const now = minute * 60_000
    return (
      <Box flexDirection="column">
        {list.length === 0 && <Text dimColor>Nothing is waiting on you.</Text>}
        {list.map(w => (
          <Box>
            {(w.app || w.window) && w.sid !== me
              ? <Button key={`open-${w.sid}`} label={label(w)} onPress={() => openSession($, c, w)} />
              : <Text>{label(w)}{w.sid === me ? ' (this session)' : ''}</Text>}
            <Text dimColor>{`  waiting ${ago(now - w.since)}, ${w.chimes} chime${w.chimes === 1 ? '' : 's'}`}</Text>
          </Box>
        ))}
      </Box>
    )
  })
}
