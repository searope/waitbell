import { expect, mock, test } from 'claude-code/testing'

const DIR = 'C:/Users/t/.claude/plugins/data/waitbell-waitbell/state'

test('lists the others above the prompt, banners on a chime, clears when nobody waits', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, { USERPROFILE: 'C:\\Users\\t', OS: 'Windows_NT' })
  const start = clock.now()
  // In-memory markers, as the waitbell chimer writes them.
  const markers = new Map<string, object>([
    ['me.wait', { nonce: 'a', since: start / 1000, title: 'Me', chimes: 1 }],
    ['other.wait', { nonce: 'b', since: (start - 5 * 60_000) / 1000, title: 'Other session', chimes: 3, app: 'local_x' }],
  ])
  const notes: { text: string; title?: string }[] = []
  let cancels = 0
  const runs: string[][] = []
  on('process.run', (_, e) => { runs.push([...e.argv]); return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } })

  on('command.register', () => ({ value: { command: 'waitbell' } }))
  on('session.id', () => ({ value: 'me' }))
  on('fs.list', () => ({ value: [...markers.keys()].map(name => ({ name, kind: 'file' as const, size: 1, mtimeMs: 0, isLink: false })) }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: clock.now(), isLink: false } }))
  on('fs.read', (_, e) => ({ value: JSON.stringify(markers.get(String(e.path).split(/[\\/]/).pop()!)) }))
  on('ui.notify', (_, e) => { notes.push({ text: e.text, title: e.title }); return { value: { isSent: true, channel: 'client' } } })
  on('ui.cancelNotify', () => { cancels += 1; return { value: { isSent: true } } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(2000)

  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({ plugin: 'waitbell', surface, component: 'AbovePrompt',
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80,
               scroll: { offset: 0, bodyRows: 3 }, view: {} } })
    expect((await band.find({ type: 'Button' }))?.props.label).toBe('Other session (5m)')
    await band.press({ key: 'open-other' })
    await band.unmount()
  }
  // The desktop gutter beside the message box, which the app's own banners leave free.
  const gutter = await $.ui.mount({ plugin: 'waitbell', surface: 'desktop', component: 'BesidePrompt',
    props: { maxColumns: 40, floatRows: 0, floatColumns: 0, isWorking: false, view: {} } })
  expect((await gutter.find({ type: 'Text' }))?.text).toBe('1 waiting')
  await gutter.unmount()
  expect(notes.length).toBe(0)   // my first chime is the app's own banner
  expect(runs[0]).toEqual(['rundll32.exe', 'url.dll,FileProtocolHandler',
    'claude://code/continue?session=local_x&source=desktop_action'])   // pressing a name opens it

  markers.set('me.wait', { nonce: 'a', since: start / 1000, title: 'Me', chimes: 2 })
  await clock.advance(2000)
  expect(notes.length).toBe(1)
  expect(notes[0]?.title).toBe('2 sessions are waiting on you')
  expect(notes[0]?.text).toBe('Other session · 5m\nMe · just now')

  markers.clear()
  await clock.advance(2000)
  expect(cancels).toBe(1)
  const pane = await $.ui.mount({ plugin: 'waitbell', surface: 'desktop', component: 'Pane', requestId: 'waitbell',
    props: { title: 'Waiting on you', isFocused: false, bodyColumns: 40, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } })
  expect((await pane.find({ type: 'Text' }))?.text).toBe('Nothing is waiting on you.')
  await pane.unmount()
})

test('banners and the band stay off when switched off', { options: { show_banners: false, show_band: false } }, async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, { USERPROFILE: 'C:\\Users\\t' })
  const markers = new Map<string, object>([
    ['me.wait', { nonce: 'a', since: clock.now() / 1000 - 600, title: 'Me', chimes: 5 }],
    ['other.wait', { nonce: 'b', since: clock.now() / 1000 - 300, title: 'Other session', chimes: 3 }],
  ])
  let notes = 0
  on('command.register', () => ({ value: { command: 'waitbell' } }))
  on('session.id', () => ({ value: 'me' }))
  on('fs.list', () => ({ value: [...markers.keys()].map(name => ({ name, kind: 'file' as const, size: 1, mtimeMs: 0, isLink: false })) }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: clock.now(), isLink: false } }))
  let reads = 0
  on('fs.read', (_, e) => { reads += 1; return { value: JSON.stringify(markers.get(String(e.path).split(/[\\/]/).pop()!)) } })
  on('ui.notify', () => { notes += 1; return { value: { isSent: true, channel: 'client' } } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(2000)
  expect(reads).toBe(2)          // it did read both markers...
  expect(notes).toBe(0)          // ...and still raised no banner
  const band = await $.ui.mount({ plugin: 'waitbell', surface: 'desktop', component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80,
             scroll: { offset: 0, bodyRows: 3 }, view: {} } })
  expect(await band.find({ type: 'Button' })).toBeUndefined()
  await band.unmount()
})

test('with Python, a finished turn or a question runs the chimer and work resuming stops it', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, { USERPROFILE: 'C:\\Users\\t', OS: 'Windows_NT', PATH: 'C:\\bin' })
  const runs: { argv: string[]; stdin?: string }[] = []
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/p', CLAUDE_PLUGIN_DATA: 'C:/d' } }))
  // The engine's own answer to each classic event: no settings hook objects.
  on('classic.Stop', () => ({}))
  on('classic.Notification', () => ({}))
  on('classic.UserPromptSubmit', () => ({}))
  on('process.run', (_, e) => {
    runs.push({ argv: [...e.argv], stdin: e.init?.stdin })
    const isPython3 = e.argv[0] === 'python3'
    return { value: { exitCode: isPython3 ? 0 : 9009, stdout: isPython3 && e.argv.at(-1) === 'probe' ? 'ok C:\\Python\\python.exe\n' : '',
                      stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.exists', () => ({ value: true }))
  on('fs.list', () => ({ value: [] }))
  on('command.register', () => ({ value: { command: 'waitbell' } }))
  on('session.id', () => ({ value: 'me' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  await $.classic.Stop({ session_id: 'me', transcript_path: '', cwd: '/', stop_hook_active: false })
  await clock.advance(100)
  const calls = () => runs.filter(r => r.argv.at(-1) !== 'probe').map(r => [r.argv.at(-1), r.stdin && JSON.parse(r.stdin).hook_event_name])
  expect(runs[0]?.argv).toEqual(['python3', 'C:/p/scripts/waiting_chime.py', 'probe'])
  expect(calls()).toEqual([['start', 'Stop']])

  await $.classic.UserPromptSubmit({ session_id: 'me', transcript_path: '', cwd: '/', prompt: 'go' })
  await $.classic.Notification({ session_id: 'me', transcript_path: '', cwd: '/', message: 'Claude needs your permission', notification_type: 'permission_prompt' })
  await clock.advance(100)
  expect(calls()).toEqual([['start', 'Stop'], ['stop', 'UserPromptSubmit'], ['start', 'Notification']])
  expect(runs.filter(r => r.argv.at(-1) === 'probe').length).toBe(1)   // looked for Python once
})

test('without Python, the mod chimes on the schedule itself and stops when work resumes', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, { USERPROFILE: 'C:\\Users\\t', OS: 'Windows_NT' })
  const writes: Record<string, string> = {}
  let plays = 0
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/p', CLAUDE_PLUGIN_DATA: 'C:/d' } }))
  // The engine's own answer to each classic event: no settings hook objects.
  on('classic.Stop', () => ({}))
  on('classic.Notification', () => ({}))
  on('classic.UserPromptSubmit', () => ({}))
  on('process.run', () => ({ value: { exitCode: 9009, stdout: '', stderr: 'not found', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('fs.list', () => ({ value: [] }))
  on('fs.write', (_, e) => { writes[String(e.path).split(/[\\/]/).pop()!] = e.text; return { value: undefined } })
  on('fs.read', (_, e) => ({ value: writes[String(e.path).split(/[\\/]/).pop()!] ?? '' }))
  on('fs.stat', (_, e) => ({ value: { kind: 'file', size: (writes[String(e.path).split(/[\\/]/).pop()!] ?? '').length, mtimeMs: 0, isLink: false } }))
  // A terminal session's transcript: Claude Code's title, then a /rename one.
  writes['me.jsonl'] = [{ type: 'ai-title', aiTitle: 'Doctor health check' }, { type: 'user' },
                        { type: 'custom-title', customTitle: 'Graph test' }, { type: 'ai-title', aiTitle: 'Later title' }]
    .map(e => JSON.stringify(e)).join('\n') + '\n'
  on('audio.play', (_, e) => { if ('mime' in e.clip && e.clip.mime === 'audio/wav') plays += 1; return { value: undefined } })
  on('command.register', () => ({ value: { command: 'waitbell' } }))
  on('session.id', () => ({ value: 'me' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  await $.classic.Stop({ session_id: 'me', transcript_path: 'C:/t/me.jsonl', cwd: 'D:/Projects/graph', stop_hook_active: false })
  await clock.advance(100)
  const marker = 'me.wait'
  expect(plays).toBe(1)                                       // chime right away
  expect(JSON.parse(writes[marker]!).title).toBe('Graph test')   // named from its transcript, not its id
  expect(JSON.parse(writes[marker]!).chimes).toBe(1)

  await clock.advance(61_000)
  expect(plays).toBe(2)                                       // the schedule's first minute
  expect(JSON.parse(writes[marker]!).chimes).toBe(2)
  expect(JSON.parse(writes.bell!).sid).toBe('me')            // this wait has the bell

  writes.bell = JSON.stringify({ nonce: 'newer', sid: 'other' })   // another session starts waiting
  await clock.advance(61_000)
  expect(plays).toBe(2)                                       // so this one goes silent
  expect(JSON.parse(writes[marker]!).chimes).toBe(2)         // and raises no banner

  await $.classic.UserPromptSubmit({ session_id: 'me', transcript_path: '', cwd: '/', prompt: 'go' })
  await clock.advance(100)
  expect(writes[marker]).toBe('')                            // nobody waits now
  await clock.advance(120_000)
  expect(plays).toBe(2)                                       // and it stays quiet
})

test('a terminal session has no desktop record: pressing its name brings its window forward', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, { USERPROFILE: 'C:\\Users\\t', OS: 'Windows_NT' })
  const markers = new Map<string, object>([
    ['term.wait', { nonce: 'c', since: clock.now() / 1000, title: 'graphrag-test', chimes: 1, window: 4242 }],
  ])
  const runs: string[][] = []
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: 'C:/p', CLAUDE_PLUGIN_DATA: 'C:/d' } }))
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    return { value: { exitCode: 0, stdout: e.argv.at(-1) === 'probe' ? 'ok C:\\Python\\python.exe\n' : '',
                      stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('command.register', () => ({ value: { command: 'waitbell' } }))
  on('session.id', () => ({ value: 'me' }))
  on('fs.list', () => ({ value: [...markers.keys()].map(name => ({ name, kind: 'file' as const, size: 1, mtimeMs: 0, isLink: false })) }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: clock.now(), isLink: false } }))
  on('fs.read', (_, e) => ({ value: JSON.stringify(markers.get(String(e.path).split(/[\\/]/).pop()!)) }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'client' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(2000)

  const band = await $.ui.mount({ plugin: 'waitbell', surface: 'desktop', component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80,
             scroll: { offset: 0, bodyRows: 3 }, view: {} } })
  expect((await band.find({ type: 'Button' }))?.props.label).toBe('graphrag-test (just now)')
  await band.press({ key: 'open-term' })
  await band.unmount()
  expect(runs.at(-1)).toEqual(['python3', 'C:/p/scripts/waiting_chime.py', 'focus', '4242'])
})
