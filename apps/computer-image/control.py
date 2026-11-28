#!/usr/bin/env python3
"""Control the current Linux application's display through X11."""

import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

KEYS = {
    "Enter": "Return", "Escape": "Escape", "BackSpace": "BackSpace",
    "Tab": "Tab", "Space": "space", "Delete": "Delete", "Home": "Home",
    "End": "End", "PageUp": "Page_Up", "PageDown": "Page_Down",
    "ArrowLeft": "Left", "ArrowRight": "Right", "ArrowUp": "Up", "ArrowDown": "Down",
    "Control": "ctrl", "Alt": "alt", "Shift": "shift", "Super": "super",
}
PROFILE = Path.home() / ".hyperbot" / "chromium"
CHROMIUM = [
    "/usr/bin/chromium", f"--user-data-dir={PROFILE}", "--no-first-run",
    "--no-default-browser-check", "--no-sandbox", "--disable-background-networking",
    "--disable-background-mode",
]


def command(*args, data=None):
    subprocess.run(args, input=data, check=True, stdout=subprocess.DEVNULL, timeout=2)


def mouse_position(action):
    x, y = action["x"], action["y"]
    if type(x) is not int or type(y) is not int or not 0 <= x < 1024 or not 0 <= y < 768:
        raise ValueError("invalid coordinates")
    command("xdotool", "mousemove", str(x), str(y))


def keyboard(keys):
    if not isinstance(keys, list) or not 1 <= len(keys) <= 4:
        raise ValueError("invalid keys")
    if any(not isinstance(k, str) or not (k in KEYS or re.fullmatch(r"[A-Za-z0-9]|F(?:[1-9]|1[0-2])", k)) for k in keys):
        raise ValueError("unsupported key")
    command("xdotool", "key", "--clearmodifiers", "+".join(KEYS.get(k, k.lower() if len(k) == 1 else k) for k in keys))


def apply(action):
    kind = action["type"]
    if kind in {"move", "click"}:
        mouse_position(action)
        if kind == "click":
            count = action.get("count", 1)
            if type(count) is not int or count not in {1, 2}:
                raise ValueError("invalid click count")
            button = {"left": "1", "middle": "2", "right": "3"}[action.get("button", "left")]
            command("xdotool", "click", "--repeat", str(count), "--delay", "80", button)
    elif kind == "scroll":
        if type(action["amount"]) is not int or not 1 <= action["amount"] <= 12:
            raise ValueError("invalid scroll amount")
        button = {"up": "4", "down": "5"}[action["direction"]]
        command("xdotool", "click", "--repeat", str(action["amount"]), "--delay", "35", button)
    elif kind == "key":
        keyboard(action["keys"])
    elif kind == "text":
        text = action["text"]
        if not isinstance(text, str) or not 1 <= len(text) <= 4000 or "\0" in text:
            raise ValueError("invalid text")
        command("xclip", "-in", "-selection", "clipboard", data=text.encode())
        keyboard(["Control", "v"])
    elif kind == "open_url":
        url = action["url"]
        parsed = urlsplit(url)
        if (len(url) > 2048 or parsed.scheme not in {"http", "https"}
                or not parsed.hostname or parsed.username or parsed.password):
            raise ValueError("invalid URL")
        subprocess.Popen(
            [*CHROMIUM, url],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
        )
    else:
        raise ValueError("unsupported action")


def snapshot():
    with TemporaryDirectory() as directory:
        path = Path(directory) / "screen.png"
        command("scrot", "--silent", str(path))
        data = path.read_bytes()
        if not data or len(data) > 1_500_000:
            raise ValueError("invalid screenshot size")
        sys.stdout.buffer.write(data)


def stop_browser():
    browser = None
    profile = f"--user-data-dir={PROFILE}".encode()
    for process in Path("/proc").glob("[0-9]*/cmdline"):
        try:
            args = process.read_bytes().split(b"\0")
            if args[0] == b"/usr/lib/chromium/chromium" and profile in args and not any(
                arg.startswith(b"--type=") for arg in args
            ):
                browser = process
                break
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            continue
    if not browser:
        return
    pid = browser.parent.name
    try:
        windows = subprocess.check_output(["wmctrl", "-lp"], text=True, errors="replace", timeout=1).splitlines()
        # Closing through the window manager lets Chromium flush its profile.
        for window in windows:
            attributes = window.split(maxsplit=4)
            if len(attributes) >= 3 and attributes[2] == pid:
                command("wmctrl", "-ic", attributes[0])
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
        pass
    for _ in range(30):
        try:
            if not browser.read_bytes():
                return
        except FileNotFoundError:
            return
        time.sleep(0.1)
    try:
        os.kill(int(pid), signal.SIGTERM)
    except ProcessLookupError:
        pass


def main():
    if sys.argv[1:] == ["ready"]:
        command("xdpyinfo")
    elif sys.argv[1:] == ["snapshot"]:
        snapshot()
    elif sys.argv[1:] == ["input"]:
        apply(json.loads(sys.stdin.buffer.read(25_000)))
    elif sys.argv[1:] == ["clear-clipboard"]:
        for selection in ("clipboard", "primary"):
            command("xclip", "-in", "-selection", selection, data=b"")
    elif sys.argv[1:] == ["shutdown"]:
        stop_browser()
    else:
        raise ValueError("unsupported request")


if __name__ == "__main__":
    main()
