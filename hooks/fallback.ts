// The chimer the mod runs itself when no Python is installed. It keeps the same
// schedule, quiet hours, max wait, volume and marker files as scripts/waiting_chime.py,
// but can't tell whether you're at the keyboard or which window is in front.
import type { EngineInterface } from 'claude-code'

export type Settings = {
  schedule: number[]           // chime offsets in seconds of non-quiet waiting
  quiet: [number, number] | null
  rightAway: boolean
  sound: boolean
  volume: number               // percent
}

const DEFAULTS = { schedule: '1m*15, 5m*12, 1h', quiet_hours: '22-8', max_wait: '24h', volume: '100%' }

export function seconds(text: string): number {
  const t = text.trim().toLowerCase()
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(Number(t) * 60)
  const parts = [...t.matchAll(/(\d+(?:\.\d+)?)\s*([hms])/g)]
  if (parts.length === 0 || t.replace(/[\d.\shms]/g, '') !== '') throw new Error(`not a duration: ${text}`)
  return Math.round(parts.reduce((s, [, n, u]) => s + Number(n) * ({ h: 3600, m: 60, s: 1 } as const)[u as 'h'], 0))
}

export function parseSchedule(text: string, maxWait: number): number[] {
  const items = text.split(',').map(i => i.trim()).filter(Boolean)
  const offsets: number[] = []
  let at = 0
  items.forEach((item, n) => {
    const [step, count] = item.split('*')
    const gap = seconds(step!)
    if (gap <= 0) throw new Error(`gap must be positive: ${item}`)
    if (count !== undefined) {
      for (let i = 0; i < Number.parseInt(count, 10); i++) offsets.push(at += gap)
    } else if (n === items.length - 1) {
      while (at + gap <= maxWait) offsets.push(at += gap)
    } else {
      throw new Error(`only the last item may omit *COUNT: ${item}`)
    }
  })
  return offsets.filter(o => o <= maxWait)
}

export function parseQuiet(text: string): [number, number] | null {
  if (['off', 'none', 'no', '0'].includes(text.trim().toLowerCase())) return null
  const m = /^\s*(\d{1,2})(?::(\d\d))?\s*-\s*(\d{1,2})(?::(\d\d))?\s*$/.exec(text)
  if (!m) throw new Error(`not START-END: ${text}`)
  const start = Number(m[1]) * 60 + Number(m[2] ?? 0)
  const end = Number(m[3]) * 60 + Number(m[4] ?? 0)
  if (start >= 1440 || end >= 1440) throw new Error(`hours must be 0-23: ${text}`)
  return start === end ? null : [start, end]
}

export function parsePercent(text: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*%?\s*$/.exec(text)
  if (!m || Number(m[1]) > 1000) throw new Error(`not a percentage up to 1000: ${text}`)
  return Math.round(Number(m[1]))
}

/** The same settings the Python chimer reads; a bad value falls back to its default. */
export function readSettings(options: Record<string, unknown>): Settings {
  const str = (k: keyof typeof DEFAULTS) => String(options[k] ?? '').trim() || DEFAULTS[k]
  const safe = <T,>(k: keyof typeof DEFAULTS, parse: (s: string) => T): T => {
    try { return parse(str(k)) } catch { return parse(DEFAULTS[k]) }
  }
  const maxWait = safe('max_wait', seconds)
  const on = (k: string) => !['false', '0', 'no', 'off'].includes(String(options[k] ?? 'true').toLowerCase())
  return {
    schedule: safe('schedule', s => parseSchedule(s, maxWait)),
    quiet: safe('quiet_hours', parseQuiet),
    rightAway: on('chime_right_away'),
    sound: on('play_sound'),
    volume: safe('volume', parsePercent),
  }
}

export function isQuiet(quiet: [number, number] | null, nowMs: number): boolean {
  if (!quiet) return false
  const d = new Date(nowMs)
  const m = d.getHours() * 60 + d.getMinutes()
  const [start, end] = quiet
  return start < end ? start <= m && m < end : m >= start || m < end
}

// The chime: a G4 sine with a quiet octave, soft attack and slow decay, as in waiting_chime.py.
const RATE = 44100
const LENGTH = 1.8
const ATTACK = 0.08
const FADE = 0.35
const PARTIALS: [number, number, number][] = [[392, 0.0757, 0.71], [784, 0.0103, 0.62]]
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function base64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const [a, b = 0, c = 0] = [bytes[i]!, bytes[i + 1], bytes[i + 2]]
    const n = (a << 16) | (b << 8) | c
    out += B64[n >> 18 & 63]! + B64[n >> 12 & 63]!
      + (i + 1 < bytes.length ? B64[n >> 6 & 63]! : '=') + (i + 2 < bytes.length ? B64[n & 63]! : '=')
  }
  return out
}

/** The chime as a 16-bit mono WAV, base64-encoded, at volume percent. */
export function chimeWav(volume: number): string {
  const n = Math.floor(RATE * LENGTH)
  const bytes = new Uint8Array(44 + n * 2)
  const v = new DataView(bytes.buffer)
  const tag = (at: number, s: string) => [...s].forEach((ch, i) => v.setUint8(at + i, ch.charCodeAt(0)))
  tag(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); tag(8, 'WAVE')
  tag(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true)
  v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true)
  tag(36, 'data'); v.setUint32(40, n * 2, true)
  const gain = volume / 100
  for (let i = 0; i < n; i++) {
    const t = i / RATE
    const rise = Math.sin(Math.PI / 2 * Math.min(t / ATTACK, 1)) ** 2
    const fall = Math.min((LENGTH - t) / FADE, 1)
    const after = Math.max(t - ATTACK, 0)
    let level = 0
    for (const [f, a, tau] of PARTIALS) level += a * Math.exp(-after / tau) * Math.sin(2 * Math.PI * f * t)
    v.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round(32767 * gain * rise * fall * level))), true)
  }
  return base64(bytes)
}

// The desktop app keeps one JSON record per Code session; `cliSessionId` ties it to ours.
type DesktopRecord = { path: string; data: Record<string, unknown> }

async function walk($: EngineInterface, base: string, steps: string[]): Promise<string[]> {
  if (steps.length === 0) return [base]
  const [step, ...rest] = steps
  const entries = await $.fs.list(base).catch(() => [])
  const out: string[] = []
  for (const e of entries) {
    const isLast = rest.length === 0
    if (step === '*' ? (isLast ? e.kind === 'file' : e.kind === 'dir') : e.name === step) {
      out.push(...await walk($, `${base}/${e.name}`, rest))
    }
  }
  return out
}

export async function findRecord($: EngineInterface, sid: string): Promise<DesktopRecord | null> {
  const local = (await $.env.get('LOCALAPPDATA'))?.replaceAll('\\', '/')
  const roaming = (await $.env.get('APPDATA'))?.replaceAll('\\', '/')
  const home = ((await $.env.get('HOME')) ?? '').replaceAll('\\', '/')
  const roots: [string, string[]][] = []
  if (local) roots.push([`${local}/Claude-Data`, ['*', 'claude-code-sessions', '*', '*', '*']])
  if (roaming) roots.push([`${roaming}/Claude/claude-code-sessions`, ['*', '*', '*']])
  if (home) roots.push([`${home}/Library/Application Support/Claude/claude-code-sessions`, ['*', '*', '*']])
  for (const [base, steps] of roots) {
    for (const path of await walk($, base, steps)) {
      if (!/\/local_[^/]*\.json$/.test(path)) continue
      try {
        const data = JSON.parse(await $.fs.read(path)) as Record<string, unknown>
        if (data.cliSessionId === sid) return { path, data }
      } catch { /* mid-write or not a record */ }
    }
  }
  return null
}

/** Why the wait is over, from the session's desktop record, or '' while it isn't. */
async function opened($: EngineInterface, rec: DesktopRecord, sinceMs: number): Promise<string> {
  try {
    const data = JSON.parse(await $.fs.read(rec.path)) as Record<string, unknown>
    if (data.isArchived) return 'session archived'
    if (Number(data.lastFocusedAt ?? 0) > sinceMs) return 'you opened the session'
    return ''
  } catch {
    return (await $.fs.exists(rec.path).catch(() => true)) ? '' : 'session deleted'
  }
}

const TITLE_TAIL = 2 * 1024 * 1024   // bytes read from the end of a transcript for its title

/** The session's name from its transcript: a /rename title, else Claude Code's own. */
export async function transcriptTitle($: EngineInterface, path: string): Promise<string> {
  if (!path) return ''
  let text = ''
  try {
    const size = (await $.fs.stat(path)).size
    const offset = Math.max(0, size - TITLE_TAIL)
    text = await $.fs.read(path, { offset, length: size - offset })
  } catch {
    return ''
  }
  let ai = ''
  for (const line of text.split('\n').reverse()) {
    if (!line.includes('"custom-title"') && !line.includes('"ai-title"')) continue
    try {
      const entry = JSON.parse(line) as { type?: string; customTitle?: string; aiTitle?: string }
      if (entry.type === 'custom-title' && entry.customTitle) return entry.customTitle
      if (entry.type === 'ai-title' && !ai) ai = entry.aiTitle ?? ''
    } catch { /* cut off at the read's start */ }
  }
  return ai
}

/** A readable name for a session the desktop app has no record of. */
async function sessionTitle($: EngineInterface, transcript: string, cwd: string): Promise<string> {
  return (await transcriptTitle($, transcript)) || (cwd.split(/[\\/]/).filter(Boolean).pop() ?? '')
}

/** Which wait has the bell (state/bell, shared with waiting_chime.py); '' when unknown. */
async function bellHolder($: EngineInterface, dir: string): Promise<string> {
  try {
    return String((JSON.parse(await $.fs.read(`${dir}/bell`)) as { nonce?: unknown }).nonce ?? '')
  } catch {
    return ''
  }
}

/** One wait, chimed by the mod. `stop()` ends it and removes its marker.
 *  Only the newest wait chimes: starting one takes the bell, and an older wait goes silent. */
export async function startFallback(
  $: EngineInterface, sid: string, dir: string, s: Settings, event: string,
  transcript = '', cwd = '',
): Promise<{ stop: () => Promise<void> } | null> {
  const rec = await findRecord($, sid)
  if (event === 'Stop' && rec?.data.scheduledTaskId) return null   // a scheduled run just finished
  const marker = `${dir}/${sid}.wait`
  const since = await $.clock.now()
  const state = { nonce: `mod-${sid}-${since}`, since: since / 1000,
                  title: String(rec?.data.title ?? '') || await sessionTitle($, transcript, cwd),
                  chimes: 0, app: rec ? rec.path.split('/').pop()!.slice(0, -5) : '' }   // local_<id>
  let isDone = false
  // A tick still running when the wait stops must not write the marker back.
  const save = async () => {
    if (!isDone) await $.fs.write(marker, JSON.stringify(state)).catch(() => undefined)
  }
  await save()
  await $.fs.write(`${dir}/bell`, JSON.stringify({ nonce: state.nonce, sid })).catch(() => undefined)

  let wav = ''
  let lastChime = -Infinity
  let awake = 0
  let last = since
  let next = 0
  let wasQuiet = isQuiet(s.quiet, since)
  let isTicking = false

  const chime = async (now: number) => {
    if (now - lastChime < 30_000) return
    const holder = await bellHolder($, dir)
    if (holder && holder !== state.nonce) return              // a newer wait has the bell
    lastChime = now
    state.chimes += 1
    await save()
    if (s.sound) {
      wav ||= chimeWav(s.volume)
      await $.audio.play({ base64: wav, mime: 'audio/wav' }).catch(() => undefined)
    }
  }
  const stop = async () => {
    if (isDone) return
    isDone = true
    cancel()
    // Empty it first: an emptied marker reads as nobody waiting, and an older
    // engine may lack remove or skip it without an error.
    await $.fs.write(marker, '').catch(() => undefined)
    try {
      // @ts-ignore: 2.1.332's types have no fs.remove; 2.1.334's do
      await $.fs.remove(marker)
    } catch {
      // the emptied marker stands in
    }
  }
  const tick = async () => {
    if (isDone || isTicking) return
    isTicking = true
    try {
      const now = await $.clock.now()
      const quiet = isQuiet(s.quiet, now)
      if (!quiet) awake += (now - last) / 1000
      last = now
      if (rec && (await opened($, rec, since))) return void await stop()
      if (wasQuiet && !quiet) await chime(now)             // quiet hours ended, still away
      wasQuiet = quiet
      if (next < s.schedule.length && awake >= s.schedule[next]!) {
        next += 1
        if (!quiet) await chime(now)
      }
      if (next >= s.schedule.length) return void await stop()   // max wait reached
      if (Math.floor(now / 5000) !== Math.floor((now - 1000) / 5000)) await save()   // keep the marker fresh
    } finally {
      isTicking = false
    }
  }
  // Newer engines hand back the cancel function, 2.1.332 an object holding it.
  const timer = $.clock.every(1000, () => void tick()) as unknown
  const cancel = () => {
    if (typeof timer === 'function') timer()
    else (timer as { cancel?: () => void } | null)?.cancel?.()
  }
  if (s.rightAway && !wasQuiet) await chime(since)
  return { stop }
}
