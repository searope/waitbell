import { expect, mock, test } from 'claude-code/testing'

const DIR = 'C:/Users/t/.claude/plugins/data/whatsup-whatsup/state'

test('lists the others above the prompt, banners on a chime, clears when nobody waits', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, { USERPROFILE: 'C:\\Users\\t', OS: 'Windows_NT' })
  const start = clock.now()
  // In-memory markers, as the whatsup chimer writes them.
  const markers = new Map<string, object>([
    ['me.wait', { nonce: 'a', since: start / 1000, title: 'Me', chimes: 1 }],
    ['other.wait', { nonce: 'b', since: (start - 5 * 60_000) / 1000, title: 'Other session', chimes: 3, app: 'local_x' }],
  ])
  const notes: { text: string; title?: string }[] = []
  let cancels = 0
  const runs: string[][] = []
  on('process.run', (_, e) => { runs.push([...e.argv]); return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } })

  on('command.register', () => ({ value: { command: 'whatsup' } }))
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
    const band = await $.ui.mount({ plugin: 'whatsup', surface, component: 'AbovePrompt',
      props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80,
               scroll: { offset: 0, bodyRows: 3 }, view: {} } })
    expect((await band.find({ type: 'Button' }))?.props.label).toBe('Other session (5m)')
    await band.press({ key: 'open-other' })
    await band.unmount()
  }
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
  const pane = await $.ui.mount({ plugin: 'whatsup', surface: 'desktop', component: 'Pane', requestId: 'whatsup',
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
  on('command.register', () => ({ value: { command: 'whatsup' } }))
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
  const band = await $.ui.mount({ plugin: 'whatsup', surface: 'desktop', component: 'AbovePrompt',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80,
             scroll: { offset: 0, bodyRows: 3 }, view: {} } })
  expect(await band.find({ type: 'Button' })).toBeUndefined()
  await band.unmount()
})
