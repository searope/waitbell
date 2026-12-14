# Waitbell

A [Claude Code](https://code.claude.com/) plugin that plays a calm chime when a session is waiting on you: Claude finished its turn, or it needs a permission or an answer. It keeps reminding you on a schedule until you come back, then stays quiet until the next wait.

Only one session chimes at a time. When a session starts waiting while another is already chiming, the older one goes silent and the new one takes over the chime. The older session still waits on you: it stays in the row above the prompt and in `/waitbell` until you come back to it.

It covers Claude Code sessions only: the desktop app's Code tab and `claude` in a terminal. Conversations in the desktop app's Chat tab don't run Claude Code, so no plugin can see them. For those, use the app's own **Settings → General → Notifications → Response completions**.

## Seeing who is waiting

- **Banners:** each reminder chime also raises one notification listing every session waiting on you. The first chime of a wait has none, because Claude Code shows its own banner then.
- **Above the prompt:** in every session, a row like `Waiting on you: The Rig (12m) · MotionBricks (3m)`.
- **Beside the message box (desktop app):** a short count like `2 waiting`. The app's own banners, such as a usage-limit notice, take the strip above the prompt and hide the row there; the count stays visible.
- **`/waitbell`:** opens a pane listing all waiting sessions, how long each has waited and how many chimes it has had.

Desktop-app sessions show their title from the app. A session in a terminal shows the name you gave it with `/rename`, else Claude Code's own title for it, else its folder's name.

In the row and the pane, click a session's name to open it in the desktop app. Clicking a terminal session's name brings its terminal window to the front instead (Windows, with Python installed); in Windows Terminal it can't pick the tab, so switch to it if it isn't the one showing.

A session started by a desktop-app scheduled task doesn't chime when its run simply finishes, since nothing is waiting on you. It chimes only if it stops for a permission or a question.

## What counts as coming back

- You type a prompt, or approve or answer what Claude asked.
- In the Claude desktop app, you **open the session**. Its chime stops within about 2 seconds. With Python installed, if you are already looking at the session when it starts waiting, it doesn't chime at all. Looking means the app window is in front, that session is open in it, and you've used the keyboard or mouse in the last minute, so a window left open while you're away still chimes.
- You archive, delete or end the session.

Opening a session is read from the desktop app's own session records, which is verified on Windows. Elsewhere, or in the terminal CLI, the chime stops when you type or approve.

## Install

In Claude Code:

```
/plugin install waitbell --marketplace searope/waitbell
```

On Claude Code older than 2.1.275, add the marketplace first:

```
/plugin marketplace add searope/waitbell
/plugin install waitbell@waitbell
```

Or from a shell:

```bash
claude plugin marketplace add searope/waitbell
claude plugin install waitbell@waitbell
```

New sessions pick it up. In a session that is already open, run `/reload-plugins`.

## Options

You're asked for these when the plugin is enabled. Change them later with `/plugin configure waitbell@waitbell` in Claude Code, or from a shell, for example `echo '{"play_sound":"false"}' | claude plugin configure waitbell@waitbell --values-stdin`. Every option defaults to the behaviour below. A new value applies from the next wait.

| Option | Default | Meaning |
|---|---|---|
| Chime schedule | `1m*15, 5m*12, 1h` | Gaps between chimes as `STEP*COUNT` items. The default chimes every minute 15 times, every 5 minutes for the next hour, then hourly. A last item without a count repeats until Max wait. Steps take `s`, `m` or `h`. More examples: `5m*6, 30m` chimes every 5 minutes for half an hour, then every half hour; `10m` chimes every 10 minutes. |
| Quiet hours | `22-8` | No chimes in this local-time window, for example `22:30-7:15`. The schedule pauses and, if you're still away when it ends, chimes and carries on. `off` disables it. |
| Max wait | `24h` | Stop after this much waiting outside quiet hours. |
| Chime right away | on | Also chime the moment a session starts waiting. |
| Play sound | on | Play the chime sound. Turned off, waits stay silent, but banners and the row above the prompt still follow the same schedule. |
| Volume | `100%` | How loud the chime is, from `25%` to `500%`. 100% is the standard soft chime; 200% is twice as loud. |
| Show banners | on | With each reminder chime, a desktop notification lists the sessions waiting on you. It replaces the previous one and is withdrawn once nothing waits. |
| Show waiting sessions above the prompt | on | A row above the message box lists the other sessions waiting on you and for how long; in the desktop app, a count beside the message box too. |

A value that can't be read falls back to its default.

## Python makes it better

Waitbell works without Python: the plugin then chimes by itself. With [Python](https://www.python.org/downloads/) 3.8 or newer installed, it hands the chiming to a small Python helper and you also get:

- **No chime while you're looking.** It checks that the app window is in front, the session is open in it and you've used the keyboard or mouse in the last minute. Without Python it can't see that, so a session you're reading keeps chiming until you type, or switch to another session and back.
- **Sound in the terminal.** On Windows and Linux, the plugin alone can play sound only inside the Claude desktop app; in a plain terminal its waits are silent (the banners and the row above the prompt still work). Python plays the chime anywhere. On macOS both play it.
- **A log and a self-check.** Python keeps `chime.log` with every wait, chime and why it stopped, and offers the `diagnose` command below.

No packages are needed. Python is found as `python3`, `python` or `py -3`, checked once per session; the Microsoft Store `python` placeholder is skipped. If you install Python later, the next session uses it.

## Requirements

- Claude Code with plugin hooks modules.
- Optional: Python 3.8 or newer (see above). Its sound uses `winsound` on Windows, `afplay` on macOS, `paplay` or `aplay` on Linux.

The chime is synthesized by the plugin's own code, so there is no audio file to ship.

## Troubleshooting

With Python installed, run the diagnostics. They show the Python in use, the options in effect, any option that couldn't be read, which sessions are waiting and which one has the chime, and how many desktop session records were found, then play the chime once. Run by hand, they read the options' defaults, not the values you set.

```bash
python ~/.claude/plugins/cache/waitbell/waitbell/*/scripts/waiting_chime.py diagnose
```

On Windows, if `python` isn't found, use `py -3` in its place.

`~/.claude/plugins/data/waitbell-waitbell/state/chime.log` records each wait, each chime and why it stopped, for example `stopped: you opened the session`.

## How it works

The plugin's hooks module listens for the moments a session starts waiting on you (a finished turn, or a permission prompt or question) and the moments it stops (you answer, a tool runs, the session ends). It then starts or stops the Python helper for that session, or, without Python, chimes on its own timer.

Each wait owns a marker file in the plugin's data folder, refreshed every few seconds. That is how every session knows who is waiting, and a chimer killed by a reboot never blocks the next one. A `bell` file in the same folder names the newest wait; only that wait's chimer plays the chime.

## What it runs, reads and sends

Everything stays on your computer. Waitbell makes no network requests and collects nothing.

- **Runs:**
  - Python, when installed: `python3`, `python` or `py -3` with the plugin's own `scripts/waiting_chime.py`, first to check that it works (`probe`), then to start and stop each wait. The helper runs in the background until the wait ends.
  - To play the chime, Python uses `winsound` on Windows, or `afplay`, `paplay` or `aplay` elsewhere. On Windows it also reads which window is in front and how long since your last keyboard or mouse input, through the system's `user32` calls. For a session in a terminal, it notes which window the session runs in, and brings that window to the front when you click the session's name.
  - To open a session when you click its name, the plugin hands a `claude://code/continue?session=…` link to the system: `rundll32 url.dll,FileProtocolHandler` on Windows, `xdg-open` or `open` elsewhere.
- **Reads:**
  - The plugin's options.
  - Its own marker files, and Python's `chime.log`, in `~/.claude/plugins/data/waitbell-waitbell/state`.
  - The Claude desktop app's session records (`claude-code-sessions/**/local_*.json` under the app's data folder). From those it uses only each session's title, whether it is archived, when it was last focused, and whether it came from a scheduled task.
  - For a terminal session, only the title entries near the end of its transcript (the `.jsonl` file Claude Code passes to hooks), to name it in the list.
- **Writes:**
  - One marker file per waiting session, which holds its title, when it started waiting and how many chimes it has had.
  - `bell`, which names the session that has the chime.
  - In a terminal session's marker, the id of the window it runs in.
  - `chime.log`, and the chime as a WAV file cached in the same folder.
- **Sends:** nothing leaves your computer. Banners are local desktop notifications.

## License

[MIT](LICENSE)
