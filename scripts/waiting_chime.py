"""Calm "Claude is waiting on you" chime for Claude Code hooks.

Usage (the plugin's mod runs it; start and stop read hook-style JSON from stdin):
    waiting_chime.py start      # a turn finished, or a permission or question waits -> chime
    waiting_chime.py stop       # you answered, work resumed or the session ended -> silence
    waiting_chime.py probe      # prints "ok <python>" when this Python can run the chimer
    waiting_chime.py focus HWND # bring a waiting session's window (its terminal) to the front
    waiting_chime.py diagnose   # print what the chimer sees, play the chime once

Settings come from the plugin's options (CLAUDE_PLUGIN_OPTION_*), with these defaults:
    schedule          1m*15, 5m*12, 1h   every minute for 15 min, every 5 min for the
                                         next hour, then hourly
    quiet_hours       22-8               no chimes 22:00-08:00 local; the schedule pauses
                                         and resumes with a chime when they end
    max_wait          24h                give up after this much non-quiet waiting
    chime_right_away  true               chime the moment waiting begins
    play_sound        true               off: keep the schedule, banners and the band
                                         list, but make no sound
    volume            100%               loudness of the chime; 100% is the standard
                                         level, 200% twice as loud, up to 1000%

"Coming back" in the Claude desktop app means opening the session: the app stamps
lastFocusedAt in its session record, and the chimer stops once that stamp is newer
than the moment waiting began, or the session is the one on screen in the app.
Archiving or deleting the session also stops it. Without a desktop record (plain
CLI), only the stop hooks silence it.

One background chimer per session. A chimer exits as soon as its token file
is removed or replaced, so `stop` never needs to kill a process.

One chime at a time: state/bell names the newest wait, and only its chimer makes
sound. An older wait goes silent but stays listed until you answer or open it.
No third-party packages: uses winsound on Windows, afplay/paplay/aplay elsewhere.
The chime itself is synthesized here (see make_chime) and cached as a WAV per volume.
"""
from __future__ import annotations

import sys

if sys.version_info < (3, 8):
    sys.exit("waitbell needs Python 3.8 or newer")

import json
import math
import os
import re
import subprocess
import struct
import time
import uuid
import wave
from pathlib import Path

# The plugin folder changes on every update; its data folder doesn't.
# Run by hand (diagnose), it has no CLAUDE_PLUGIN_DATA: use the installed plugin's.
STATE = Path(os.environ.get("CLAUDE_PLUGIN_DATA")
             or Path.home() / ".claude" / "plugins" / "data" / "waitbell-waitbell") / "state"

DEFAULTS = {"schedule": "1m*15, 5m*12, 1h", "quiet_hours": "22-8",
            "max_wait": "24h", "chime_right_away": "true", "play_sound": "true",
            "volume": "100%"}
FOCUS_POLL = 2                 # seconds between checks of the desktop session record
STALE_AFTER = 30               # a token its chimer hasn't touched for this long is dead
PRESENT_WITHIN = 60            # seconds since your last key or mouse input that count as "at the PC"

# Where the desktop app keeps one JSON record per Code session.
RECORD_GLOBS = [
    (os.environ.get("LOCALAPPDATA", ""), "Claude-Data/*/claude-code-sessions/*/*/local_*.json"),
    (os.environ.get("APPDATA", ""), "Claude/claude-code-sessions/*/*/local_*.json"),
    (str(Path.home() / "Library/Application Support"), "Claude/claude-code-sessions/*/*/local_*.json"),
]
APP_EXE = "claude.exe"


def option(key: str) -> str:
    value = os.environ.get(f"CLAUDE_PLUGIN_OPTION_{key.upper()}", "").strip()
    return value or DEFAULTS[key]


def switch(key: str) -> bool:
    """A boolean option: anything but an explicit off keeps it on."""
    return option(key).lower() not in ("false", "0", "no", "off")


def percent(text: str) -> int:
    """'100%', '150', '50 %' -> 0..1000."""
    m = re.fullmatch(r"\s*(\d+(?:\.\d+)?)\s*%?\s*", text)
    if not m:
        raise ValueError(f"not a percentage: {text!r}")
    value = round(float(m[1]))
    if value > 1000:
        raise ValueError(f"at most 1000%: {text!r}")
    return value


def seconds(text: str) -> int:
    """'90s', '5m', '1h30m'; a bare number means minutes."""
    text = text.strip().lower()
    if re.fullmatch(r"\d+(\.\d+)?", text):
        return round(float(text) * 60)
    parts = re.findall(r"(\d+(?:\.\d+)?)\s*([hms])", text)
    if not parts or re.sub(r"[\d.\shms]", "", text):
        raise ValueError(f"not a duration: {text!r}")
    return round(sum(float(n) * {"h": 3600, "m": 60, "s": 1}[u] for n, u in parts))


def parse_schedule(text: str, max_wait: int) -> list[int]:
    """'1m*15, 5m*12, 1h' -> chime offsets; a last item without a count repeats to max_wait."""
    items = [i.strip() for i in text.split(",") if i.strip()]
    offsets, at = [], 0
    for n, item in enumerate(items):
        step, _, count = item.partition("*")
        gap = seconds(step)
        if gap <= 0:
            raise ValueError(f"gap must be positive: {item!r}")
        if count:
            for _ in range(int(count)):
                at += gap
                offsets.append(at)
        elif n == len(items) - 1:
            while at + gap <= max_wait:
                at += gap
                offsets.append(at)
        else:
            raise ValueError(f"only the last item may omit *COUNT: {item!r}")
    return [o for o in offsets if o <= max_wait]


def parse_quiet(text: str) -> tuple[int, int] | None:
    """'22-8' or '22:30-7:15' -> (start, end) in minutes after midnight; 'off' -> None."""
    if text.strip().lower() in ("off", "none", "no", "0"):
        return None
    m = re.fullmatch(r"\s*(\d{1,2})(?::(\d\d))?\s*-\s*(\d{1,2})(?::(\d\d))?\s*", text)
    if not m:
        raise ValueError(f"not START-END: {text!r}")
    start = int(m[1]) * 60 + int(m[2] or 0)
    end = int(m[3]) * 60 + int(m[4] or 0)
    if not (0 <= start < 1440 and 0 <= end < 1440):
        raise ValueError(f"hours must be 0-23: {text!r}")
    return (start, end) if start != end else None


def load_settings() -> tuple[dict, list[str]]:
    """Settings from the plugin options; a bad value falls back to its default."""
    errors = []

    def read(key, parse, *args):
        try:
            return parse(option(key), *args)
        except ValueError as e:
            errors.append(f"{key}: {e}; using default {DEFAULTS[key]!r}")
            return parse(DEFAULTS[key], *args)

    max_wait = read("max_wait", seconds)
    return {
        "max_wait": max_wait,
        "schedule": read("schedule", parse_schedule, max_wait),
        "quiet": read("quiet_hours", parse_quiet),
        "right_away": switch("chime_right_away"),
        "sound": switch("play_sound"),
        "volume": read("volume", percent),
    }, errors


SETTINGS, SETTING_ERRORS = load_settings()


def read_hook() -> tuple[str, str, str, str]:
    """The session id, hook event, transcript path and folder from the hook JSON on stdin."""
    try:
        data = json.loads(sys.stdin.read() or "{}")
    except (ValueError, OSError):
        data = {}
    sid = str(data.get("session_id") or "default")
    sid = "".join(c for c in sid if c.isalnum() or c in "-_")[:80] or "default"
    return (sid, str(data.get("hook_event_name") or ""),
            str(data.get("transcript_path") or ""), str(data.get("cwd") or ""))


TITLE_TAIL = 2 * 1024 * 1024   # bytes read from the end of a transcript for its title


def transcript_title(path: str) -> str:
    """The session's name from its transcript: a /rename title, else Claude Code's own."""
    if not path:
        return ""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - TITLE_TAIL))
            lines = f.read().decode("utf-8", "ignore").splitlines()
    except OSError:
        return ""
    ai = ""
    for line in reversed(lines):
        if '"custom-title"' not in line and '"ai-title"' not in line:
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if entry.get("type") == "custom-title" and entry.get("customTitle"):
            return str(entry["customTitle"])
        if entry.get("type") == "ai-title" and not ai:
            ai = str(entry.get("aiTitle") or "")
    return ai


def session_title(transcript: str, cwd: str) -> str:
    """A readable name for a session the desktop app has no record of."""
    return transcript_title(transcript) or (Path(cwd).name if cwd else "")


def scheduled_run(sid: str) -> bool:
    """True for a session a scheduled task started in the desktop app."""
    record = find_record(sid)
    try:
        return bool(record and load(record).get("scheduledTaskId"))
    except (OSError, ValueError):
        return False


def token_path(sid: str) -> Path:
    return STATE / f"{sid}.wait"


BELL = STATE / "bell"


def take_bell(sid: str, nonce: str) -> None:
    """Make this wait the one that chimes; the wait that had the bell goes silent."""
    tmp = BELL.with_suffix(f".{os.getpid()}.tmp")
    try:
        tmp.write_text(json.dumps({"nonce": nonce, "sid": sid}), encoding="utf-8")
        os.replace(tmp, BELL)
    except OSError:
        tmp.unlink(missing_ok=True)


def bell_holder() -> dict:
    """Which wait has the bell; {} when unknown, and then every wait may chime."""
    try:
        return json.loads(BELL.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


# The chime: a G4 sine with a quiet octave, a soft attack and a slow decay.
CHIME_RATE = 44100
CHIME_LENGTH = 1.8         # seconds
CHIME_ATTACK = 0.08        # seconds to full volume
CHIME_FADE = 0.35          # seconds of fade-out at the end
CHIME_PARTIALS = [         # (frequency Hz, amplitude at 100%, decay time constant s)
    (392.0, 0.0757, 0.71),
    (784.0, 0.0103, 0.62),
]
CHIME_VERSION = 1          # bump when the sound changes, so cached files are rebuilt


def make_chime(path: Path, volume: int) -> None:
    """Write the chime as a 16-bit mono WAV at volume percent."""
    gain = volume / 100
    frames = bytearray()
    for i in range(int(CHIME_RATE * CHIME_LENGTH)):
        t = i / CHIME_RATE
        rise = math.sin(math.pi / 2 * min(t / CHIME_ATTACK, 1.0)) ** 2
        fall = min((CHIME_LENGTH - t) / CHIME_FADE, 1.0)
        after = max(t - CHIME_ATTACK, 0.0)
        level = gain * rise * fall * sum(a * math.exp(-after / tau) * math.sin(2 * math.pi * f * t)
                                         for f, a, tau in CHIME_PARTIALS)
        frames += struct.pack("<h", max(-32768, min(32767, round(32767 * level))))
    tmp = path.with_suffix(f".{os.getpid()}.tmp")
    with wave.open(str(tmp), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(CHIME_RATE)
        w.writeframes(bytes(frames))
    os.replace(tmp, path)


def chime_file() -> Path:
    """The chime at the configured volume, synthesized once and cached in the data folder."""
    path = STATE / f"chime-v{CHIME_VERSION}-{SETTINGS['volume']}.wav"
    if not path.exists():
        STATE.mkdir(parents=True, exist_ok=True)
        for old in STATE.glob("chime-*.wav"):   # other volumes or an older sound
            old.unlink(missing_ok=True)
        make_chime(path, SETTINGS["volume"])
    return path


def play() -> None:
    try:
        sound = str(chime_file())
        if sys.platform == "win32":
            import winsound
            winsound.PlaySound(sound, winsound.SND_FILENAME)
            return
        for cmd in (["afplay", sound], ["paplay", sound], ["aplay", "-q", sound]):
            try:
                subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
                return
            except (FileNotFoundError, subprocess.TimeoutExpired):
                continue
    except Exception:
        pass


def read_token(tok: Path) -> dict:
    """A token is JSON: nonce, since, title, chimes. Others (the waiting-list mod) read it."""
    try:
        return json.loads(tok.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def still_mine(tok: Path, nonce: str) -> bool:
    return read_token(tok).get("nonce") == nonce


def update_token(tok: Path, nonce: str, **fields) -> None:
    """Rewrite our own token in place; never recreate one that `stop` removed."""
    try:
        with open(tok, "r+", encoding="utf-8") as f:
            data = json.loads(f.read() or "{}")
            if data.get("nonce") != nonce:
                return
            data.update(fields)
            f.seek(0)
            f.write(json.dumps(data))
            f.truncate()
    except (OSError, ValueError):
        pass


def find_record(sid: str) -> Path | None:
    """The desktop app's record for this CLI session id, if it has one."""
    for base, pattern in RECORD_GLOBS:
        if not base:
            continue
        for f in Path(base).glob(pattern):
            try:
                if sid in f.read_text(encoding="utf-8") and load(f).get("cliSessionId") == sid:
                    return f
            except (OSError, ValueError):
                continue
    return None


LOG_MAX = 64 * 1024


def note(sid: str, text: str) -> None:
    """One line in state/chime.log, so a wait that never chimed can be explained."""
    log = STATE / "chime.log"
    try:
        if log.exists() and log.stat().st_size > LOG_MAX:
            log.write_text(log.read_text(encoding="utf-8")[-LOG_MAX // 2:], encoding="utf-8")
        with log.open("a", encoding="utf-8", newline="\n") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {sid[:8]} {text}\n")
    except OSError:
        pass


def load(f: Path) -> dict:
    return json.loads(f.read_text(encoding="utf-8"))


def app_in_foreground() -> bool:
    if sys.platform != "win32":
        return False
    import ctypes
    from ctypes import wintypes
    user32, kernel32 = ctypes.windll.user32, ctypes.windll.kernel32
    user32.GetForegroundWindow.restype = wintypes.HWND
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD,
                                                    wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(user32.GetForegroundWindow(), ctypes.byref(pid))
    h = kernel32.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return False
    try:
        buf, size = ctypes.create_unicode_buffer(1024), wintypes.DWORD(1024)
        if not kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
            return False
        return Path(buf.value).name.lower() == APP_EXE
    finally:
        kernel32.CloseHandle(h)


def host_window() -> int:
    """The window this session runs in, such as its terminal's: the first program
    above this process that has a visible top-level window. 0 where unknown."""
    if sys.platform != "win32":
        return 0
    import ctypes
    from ctypes import wintypes
    user32, kernel32 = ctypes.windll.user32, ctypes.windll.kernel32

    class Entry(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD),
                    ("th32ProcessID", wintypes.DWORD), ("th32DefaultHeapID", ctypes.c_size_t),
                    ("th32ModuleID", wintypes.DWORD), ("cntThreads", wintypes.DWORD),
                    ("th32ParentProcessID", wintypes.DWORD), ("pcPriClassBase", ctypes.c_long),
                    ("dwFlags", wintypes.DWORD), ("szExeFile", ctypes.c_wchar * 260)]

    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    snap = kernel32.CreateToolhelp32Snapshot(2, 0)          # TH32CS_SNAPPROCESS
    parent: dict[int, int] = {}
    try:
        e = Entry(ctypes.sizeof(Entry))
        ok = kernel32.Process32FirstW(snap, ctypes.byref(e))
        while ok:
            parent[e.th32ProcessID] = e.th32ParentProcessID
            ok = kernel32.Process32NextW(snap, ctypes.byref(e))
    finally:
        kernel32.CloseHandle(snap)

    windows: dict[int, int] = {}                            # process -> its first visible window
    proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.GetWindow.restype = wintypes.HWND

    def visit(hwnd, _):
        if user32.IsWindowVisible(hwnd) and not user32.GetWindow(hwnd, 4) \
                and user32.GetWindowTextLengthW(hwnd) > 0:   # GW_OWNER: skip owned popups
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            windows.setdefault(pid.value, hwnd)
        return True

    user32.EnumWindows(proc(visit), 0)
    pid, seen = parent.get(os.getpid(), 0), set()
    while pid and pid not in seen and len(seen) < 12:
        if pid in windows:
            return int(windows[pid])
        seen.add(pid)
        pid = parent.get(pid, 0)
    return 0


def focus(hwnd: int) -> bool:
    """Bring a session's window to the front, restoring it if minimized."""
    if sys.platform != "win32":
        return False
    import ctypes
    from ctypes import wintypes
    user32, kernel32 = ctypes.windll.user32, ctypes.windll.kernel32
    for name in ("IsWindow", "IsIconic", "ShowWindow", "SetForegroundWindow", "BringWindowToTop"):
        getattr(user32, name).argtypes = [wintypes.HWND] + ([ctypes.c_int] if name == "ShowWindow" else [])
    user32.GetForegroundWindow.restype = wintypes.HWND
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.c_void_p]
    if not user32.IsWindow(hwnd):
        return False
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, 9)                          # SW_RESTORE
    if user32.SetForegroundWindow(hwnd):
        return True
    # Windows lets only the foreground app hand over focus: borrow its input queue.
    here = kernel32.GetCurrentThreadId()
    there = user32.GetWindowThreadProcessId(user32.GetForegroundWindow(), None)
    user32.AttachThreadInput(here, there, True)
    try:
        user32.BringWindowToTop(hwnd)
        return bool(user32.SetForegroundWindow(hwnd))
    finally:
        user32.AttachThreadInput(here, there, False)


def idle_seconds() -> float:
    """Seconds since the last keyboard or mouse input on this PC (0 where unknown)."""
    if sys.platform != "win32":
        return 0.0
    import ctypes
    from ctypes import wintypes

    class LastInput(ctypes.Structure):
        _fields_ = [("cbSize", wintypes.UINT), ("dwTime", wintypes.DWORD)]

    info = LastInput(ctypes.sizeof(LastInput), 0)
    if not ctypes.windll.user32.GetLastInputInfo(ctypes.byref(info)):
        return 0.0
    now = ctypes.windll.kernel32.GetTickCount() & 0xFFFFFFFF
    return ((now - info.dwTime) & 0xFFFFFFFF) / 1000


def opened(record: Path, since_ms: float) -> str:
    """Why you count as back in this session in the desktop app, or "" if you don't."""
    try:
        me = load(record)
    except FileNotFoundError:
        return "session deleted"
    except (OSError, ValueError):
        return ""                        # mid-write; look again next poll
    if me.get("isArchived"):
        return "session archived"
    mine = me.get("lastFocusedAt") or 0
    if mine > since_ms:
        return "you opened the session"
    # Looking at it: it's the app's most recently focused session, the app window
    # is in front, and you're at the PC. A window left in front while you're away
    # doesn't count, or a wait that begins then would never chime.
    if idle_seconds() > PRESENT_WITHIN or not app_in_foreground():
        return ""
    latest = 0
    for f in record.parent.glob("local_*.json"):
        try:
            latest = max(latest, load(f).get("lastFocusedAt") or 0)
        except (OSError, ValueError):
            continue
    return "you were looking at it" if mine >= latest - 1000 else ""


def quiet() -> bool:
    if not SETTINGS["quiet"]:
        return False
    start, end = SETTINGS["quiet"]
    t = time.localtime()
    now = t.tm_hour * 60 + t.tm_min
    if start > end:                      # window spans midnight
        return now >= start or now < end
    return start <= now < end


def loop(sid: str, nonce: str, transcript: str = "", cwd: str = "") -> None:
    tok = token_path(sid)
    since_ms = time.time() * 1000
    record = find_record(sid)
    title = ""
    if record:
        try:
            rec = load(record)  # the app session id makes a claude:// link that opens it
            title = rec.get("title") or ""
            update_token(tok, nonce, title=title, app=rec.get("sessionId") or "")
        except (OSError, ValueError):
            pass
    if not title:                        # a terminal session: name it from its transcript
        title = session_title(transcript, cwd)
        if title:
            update_token(tok, nonce, title=title)
    note(sid, f"waiting: {title or 'untitled'}"
              f"{'' if record else ' (no desktop record: stops only when you answer)'}")
    chimes = 0
    last_check = 0.0

    def waiting() -> bool:
        nonlocal last_check
        if not still_mine(tok, nonce):
            note(sid, "stopped: you answered, approved or ended the session")
            return False
        if time.monotonic() - last_check >= FOCUS_POLL:
            last_check = time.monotonic()
            try:
                os.utime(tok)            # heartbeat: tells start() this chimer is alive
            except OSError:
                pass
            why = opened(record, since_ms) if record else ""
            if why:
                tok.unlink(missing_ok=True)
                note(sid, f"stopped: {why}")
                return False
        return True

    if not waiting():
        return
    last_chime = float("-inf")
    silenced = False

    def chime() -> None:
        nonlocal last_chime, chimes, silenced
        holder = bell_holder().get("nonce")
        if holder and holder != nonce:           # a newer wait has the bell
            if not silenced:
                note(sid, "silent: a newer wait took the chime")
                silenced = True
            return
        if time.monotonic() - last_chime >= 30:  # no back-to-back chimes
            if SETTINGS["sound"]:
                play()
            last_chime = time.monotonic()
            chimes += 1
            note(sid, f"chime {chimes}" + ("" if SETTINGS["sound"] else " (sound off)"))
            update_token(tok, nonce, chimes=chimes)  # the waiting-list mod banners on this

    was_quiet = quiet()
    if SETTINGS["right_away"] and not was_quiet:
        chime()
    awake, last = 0.0, time.monotonic()  # waiting time outside quiet hours
    for at in SETTINGS["schedule"]:
        while awake < at:
            if not waiting():
                return
            time.sleep(1)
            now, is_quiet = time.monotonic(), quiet()
            if not is_quiet:
                awake += now - last
            last = now
            if was_quiet and not is_quiet and waiting():
                chime()                  # quiet hours just ended and you're still away
            was_quiet = is_quiet
        if not waiting():
            return
        if not quiet():
            chime()
    if still_mine(tok, nonce):
        tok.unlink(missing_ok=True)
        note(sid, "stopped: max wait reached")


def start(sid: str, event: str = "", transcript: str = "", cwd: str = "") -> None:
    STATE.mkdir(parents=True, exist_ok=True)
    # A scheduled run that finished its turn isn't waiting on you; one held on a
    # permission or a question (the Notification hook) is.
    if event == "Stop" and scheduled_run(sid):
        note(sid, "not waiting: a scheduled task's run finished")
        return
    tok = token_path(sid)
    for old in STATE.glob("*.wait"):     # sweep tokens left by chimers that died (reboot, crash)
        try:
            if old != tok and time.time() - old.stat().st_mtime > 3600:
                old.unlink()
        except OSError:
            pass
    # Already chiming for this session? Don't reset the schedule.
    try:
        if time.time() - tok.stat().st_mtime < STALE_AFTER:
            return
    except OSError:
        pass
    nonce = uuid.uuid4().hex
    try:
        window = host_window()           # here, while this process still hangs off the session's
    except Exception:
        window = 0
    tok.write_text(json.dumps({"nonce": nonce, "since": time.time(), "title": "", "chimes": 0,
                               "window": window}), encoding="utf-8")
    take_bell(sid, nonce)

    exe = sys.executable
    kwargs = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                  stderr=subprocess.DEVNULL, close_fds=True)
    if sys.platform == "win32":
        pyw = Path(exe).with_name("pythonw.exe")
        if pyw.exists():
            exe = str(pyw)
        kwargs["creationflags"] = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen([exe, str(Path(__file__).resolve()), "_loop", sid, nonce, transcript, cwd], **kwargs)


def stop(sid: str) -> None:
    token_path(sid).unlink(missing_ok=True)


def diagnose(sid: str) -> None:
    """Print what the chimer sees, then play the chime once. Pass a session id to check its record."""
    print(f"python:           {sys.executable}")
    try:
        print(f"sound:            {chime_file()} (ok)")
    except OSError as e:
        print(f"sound:            CAN'T WRITE THE CHIME: {e}")
    tokens = sorted(p.stem for p in STATE.glob("*.wait")) if STATE.exists() else []
    print(f"waiting now:      {', '.join(tokens) or 'none'}")
    holder = bell_holder()
    owner = holder.get("sid") if read_token(token_path(holder.get("sid", ""))).get("nonce") == holder.get("nonce") else ""
    print(f"has the chime:    {owner or 'none'}")
    records = [f for base, pattern in RECORD_GLOBS if base for f in Path(base).glob(pattern)]
    print(f"desktop sessions: {len(records)} record(s) found"
          + ("" if records else " - only the stop hooks will silence chimes"))
    print(f"app in front:     {app_in_foreground()}")
    print(f"idle for:         {idle_seconds():.0f}s (away after {PRESENT_WITHIN}s)")
    q = SETTINGS["quiet"]
    hm = lambda m: f"{m // 60:02}:{m % 60:02}"
    print(f"quiet hours:      {f'{hm(q[0])}-{hm(q[1])} local, ' + ('now' if quiet() else 'not now') if q else 'off'}")
    sched = SETTINGS["schedule"]
    print(f"schedule:         {len(sched)} chime(s) after the first, last at "
          f"{sched[-1] // 3600}h{sched[-1] % 3600 // 60:02}m" if sched else "schedule:         none after the first")
    print(f"chime right away: {SETTINGS['right_away']}")
    print(f"play sound:       {SETTINGS['sound']}")
    print(f"volume:           {SETTINGS['volume']}%")
    for err in SETTING_ERRORS:
        print(f"BAD OPTION        {err}")
    if sid:
        rec = find_record(sid)
        print(f"record for {sid}: {rec or 'not found'}")
        if rec:
            print(f"opened in last 60s: {opened(rec, time.time() * 1000 - 60000)}")
    play()
    print("Played the chime." + ("" if SETTINGS["sound"] else " (Play sound is off, so waits stay silent.)"))


def main() -> None:
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "_loop":
        loop(*sys.argv[2:6])
    elif cmd == "start":
        start(*read_hook())
    elif cmd == "stop":
        stop(read_hook()[0])
    elif cmd == "focus":
        sys.exit(0 if len(sys.argv) > 2 and sys.argv[2].isdigit() and focus(int(sys.argv[2])) else 1)
    elif cmd == "probe":
        print("ok", sys.executable)
    elif cmd == "test":
        play()
    elif cmd == "diagnose":
        diagnose(sys.argv[2] if len(sys.argv) > 2 else "")
    else:
        print(__doc__)


if __name__ == "__main__":
    main()
