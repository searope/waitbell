/** One session waiting on you, read from a waitbell marker. `app` is its desktop-app
 *  session id; `window`, for a terminal session, the window it runs in (0 when unknown). */
export type Waiter = { sid: string; app: string; window?: number; title: string; since: number; chimes: number }

/** The sessions waiting on you, and the minute they were read in (redraws durations). */
export type Waiting = { minute: number; list: Waiter[] }

declare module 'claude-code' {
  interface PluginState {
    'waitbell': { waiting: Shaped<Waiting> }
  }
}
