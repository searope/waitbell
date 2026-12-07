#!/usr/bin/env bash
# Hook entry point: runs waiting_chime.py with the first real Python 3 on PATH.
# Builtins only on the fast path: every extra process costs tens of ms on Windows.
here="${BASH_SOURCE[0]%/*}"
state="${CLAUDE_PLUGIN_DATA:-$here}/state"

# `stop` fires after every tool call; with nothing chiming there is nothing to stop,
# so don't start Python at all.
if [ "$1" = stop ] && ! compgen -G "$state/*.wait" >/dev/null; then
  read -r -d '' _ || true   # drain the hook JSON on stdin
  exit 0
fi

for py in python3 python py; do
  path="$(command -v "$py")" || continue
  case "$path" in *WindowsApps*) continue ;; esac  # Windows Store placeholder, not Python
  if [ "$py" = py ]; then
    exec "$path" -3 "$here/waiting_chime.py" "$@"
  fi
  exec "$path" "$here/waiting_chime.py" "$@"
done
exit 0  # no Python: stay silent rather than fail the hook
