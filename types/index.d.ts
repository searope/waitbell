/** One session waiting on you, read from a whatsup marker. */
export type Waiter = { sid: string; app: string; title: string; since: number; chimes: number }

/** The sessions waiting on you, and the minute they were read in (redraws durations). */
export type Waiting = { minute: number; list: Waiter[] }

declare module 'claude-code' {
  interface PluginState {
    'whatsup': { waiting: Shaped<Waiting> }
  }
}
