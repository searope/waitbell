# Whatsup

A [Claude Code](https://code.claude.com/) plugin that plays a calm chime when a session is waiting on you: Claude finished its turn, or it needs a permission or an answer. It keeps reminding you on a schedule until you come back, then stays quiet until the next wait.

## Seeing who is waiting

- **Banners:** each reminder chime also raises one notification listing every session waiting on you. The first chime of a wait has none, because Claude Code shows its own banner then.
- **Above the prompt:** in every session, a row like `Waiting on you: The Rig (12m) · MotionBricks (3m)`.
- **`/whatsup`:** opens a pane listing all waiting sessions, how long each has waited and how many chimes it has had.

In the row and the pane, click a session's name to open it in the desktop app.

A session started by a desktop-app scheduled task doesn't chime when its run simply finishes, since nothing is waiting on you. It chimes only if it stops for a permission or a question.

## What counts as coming back

- You type a prompt, or approve or answer what Claude asked.
- In the Claude desktop app, you **open the session**. Its chime stops within about 2 seconds. If you are already looking at the session when it starts waiting, it doesn't chime at all. Looking means the app window is in front, that session is open in it, and you've used the keyboard or mouse in the last minute, so a window left open while you're away still chimes.
- You archive, delete or end the session.

Opening a session is read from the desktop app's own session records, which is verified on Windows. Elsewhere, or in the terminal CLI, the chime stops when you type or approve.

## Install

In Claude Code:

```
/plugin marketplace add searope/whatsup
/plugin install whatsup@whatsup
```

Or from a shell:

```bash
claude plugin marketplace add searope/whatsup
claude plugin install whatsup@whatsup
```

New sessions pick it up. In a session that is already open, run `/reload-plugins`.

## Options

You're asked for these when the plugin is enabled. Change them later with `/plugin configure whatsup@whatsup` in Claude Code, or from a shell, for example `echo '{"play_sound":"false"}' | claude plugin configure whatsup@whatsup --values-stdin`. Every option defaults to the behaviour below. A new value applies from the next wait.

| Option | Default | Meaning |
|---|---|---|
| Chime schedule | `1m*15, 5m*12, 1h` | Gaps between chimes as `STEP*COUNT` items. The default chimes every minute 15 times, every 5 minutes for the next hour, then hourly. A last item without a count repeats until Max wait. Steps take `s`, `m` or `h`. More examples: `5m*6, 30m` chimes every 5 minutes for half an hour, then every half hour; `10m` chimes every 10 minutes. |
| Quiet hours | `22-8` | No chimes in this local-time window, for example `22:30-7:15`. The schedule pauses and, if you're still away when it ends, chimes and carries on. `off` disables it. |
| Max wait | `12h` | Stop after this much waiting outside quiet hours. |
| Chime right away | on | Also chime the moment a session starts waiting. |
| Play sound | on | Play the chime sound. Turned off, waits stay silent, but banners and the row above the prompt still follow the same schedule. |
| Volume | `100%` | How loud the chime is, from `25%` to `500%`. 100% is the standard soft chime; 200% is twice as loud. |
| Show banners | on | With each reminder chime, a desktop notification lists the sessions waiting on you. It replaces the previous one and is withdrawn once nothing waits. |
| Show waiting sessions above the prompt | on | A row above the message box lists the other sessions waiting on you and for how long. |

A value that can't be read falls back to its default.

## Requirements

- Python 3.8 or newer on `PATH` as `python3`, `python` or `py`. No packages needed.
- On Windows, [Git for Windows](https://gitforwindows.org/), which Claude Code uses to run hooks. The Microsoft Store `python` placeholder is skipped.
- Sound: `winsound` on Windows, `afplay` on macOS, `paplay` or `aplay` on Linux. The chime is synthesized by the plugin's own code, so there is no audio file to ship; it's cached in the plugin's data folder per volume.

## Troubleshooting

Run the diagnostics. They show the Python in use, the options in effect, any option that couldn't be read, and how many desktop session records were found, then play the chime once:

```bash
bash ~/.claude/plugins/cache/whatsup/whatsup/*/scripts/chime.sh diagnose
```

`~/.claude/plugins/data/whatsup-whatsup/state/chime.log` records each wait, each chime and why it stopped, for example `stopped: you opened the session`.

## How it works

Hooks start a small background chimer per session (`Stop` and permission or question `Notification`) and stop it (`UserPromptSubmit`, `PostToolUse`, `SessionEnd`). Each chimer owns a marker file in the plugin's data folder. It exits as soon as that marker is gone, and it touches the marker every few seconds so a chimer killed by a reboot never blocks the next one.

## License

[MIT](LICENSE)
