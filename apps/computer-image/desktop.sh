#!/bin/sh
set -eu
umask 077
mkdir -p "$XDG_RUNTIME_DIR"
dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --nofork --nopidfile &
bus_pid=$!

Xvfb "$DISPLAY" -screen 0 1024x768x24 -nolisten tcp &
display_pid=$!
trap 'kill "$display_pid" "$bus_pid" 2>/dev/null || true' EXIT
for step in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  if xdpyinfo >/dev/null 2>&1; then break; fi
  sleep 0.2
done
xdpyinfo >/dev/null
openbox --sm-disable &
window_manager=$!
/opt/computer-use/bin/python /usr/local/bin/hyperbot_browser.py &
browser_host=$!
xterm -geometry 92x25+50+55 -fa DejaVuSansMono -fs 12 -T "Hyperbot Desktop" &
shutdown() {
  /usr/local/bin/hyperbot-desktop-control shutdown || true
  kill "$browser_host" "$window_manager" "$display_pid" 2>/dev/null || true
  exit 0
}
trap shutdown INT TERM
wait "$display_pid"
