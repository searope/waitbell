import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Waiter, Waiting } from '../types'

// The whatsup plugin keeps one JSON marker per waiting session here; its
// chimer touches each every few seconds and bumps `chimes` on every chime.
const MARKERS = '.claude/plugins/data/whatsup-whatsup/state'
const STALE_MS = 30_000
const PANE = 'whatsup'
const KEY = 'waiting'

const waiting = atom({ plugin: 'whatsup', key: 'waiting' } as const,
  { minute: 0, list: [] }, { shape: 'waiting-1' })

const label = (w: Waiter) => w.title || w.sid.slice(0, 8)
// The desktop app opens any of its sessions by id with this link. Its needs-input
// link only knows sessions held on a permission prompt, not ones that finished.
const openUrl = (w: Waiter) =>
  `claude://code/continue?session=${encodeURIComponent(w.app)}&source=desktop_action`

// Desktop draws only https: links, so a button hands the claude:// link to the OS.
async function openSession($: EngineInterface, w: Waiter): Promise<void> {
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
  let announced = 0   // this session's chimes already bannered
  let isBannerUp = false

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'whatsup', description: 'Show the sessions waiting on you' })
    me = await $.session.id()
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? ''
    const dir = `${home.replaceAll('\\', '/')}/${MARKERS}`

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
          list.push({ sid: entry.name.slice(0, -5), app: String(t.app ?? ''), title: String(t.title ?? ''),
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

  on('command.run', { command: 'whatsup' }, async $ => {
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
        {others.map(w => w.app
          ? <Button key={`open-${w.sid}`} label={`${label(w)} (${ago(now - w.since)})`} onPress={() => openSession($, w)} />
          : <Text>{`${label(w)} (${ago(now - w.since)}) `}</Text>)}
      </Box>
    )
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
            {w.app && w.sid !== me
              ? <Button key={`open-${w.sid}`} label={label(w)} onPress={() => openSession($, w)} />
              : <Text>{label(w)}{w.sid === me ? ' (this session)' : ''}</Text>}
            <Text dimColor>{`  waiting ${ago(now - w.since)}, ${w.chimes} chime${w.chimes === 1 ? '' : 's'}`}</Text>
          </Box>
        ))}
      </Box>
    )
  })
}
