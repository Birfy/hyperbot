#!/opt/computer-use/bin/python
"""Control the current Linux application's display through X11."""

import fcntl
import json
import os
import re
import secrets
import signal
import stat
import subprocess
import sys
import time
from contextlib import ExitStack
from io import BytesIO
from pathlib import Path

from hyperbot_browser import BROWSER_SOCKET, PROFILE, browser_request

KEYS = {
    "Enter": "Return", "Escape": "Escape", "BackSpace": "BackSpace",
    "Tab": "Tab", "Space": "space", "Delete": "Delete", "Home": "Home",
    "End": "End", "PageUp": "Page_Up", "PageDown": "Page_Down",
    "ArrowLeft": "Left", "ArrowRight": "Right", "ArrowUp": "Up", "ArrowDown": "Down",
    "Control": "ctrl", "Alt": "alt", "Shift": "shift", "Super": "super",
}
FILE_LIMIT = 8 * 1024 * 1024
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")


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
        response = browser_request({"operation": "system_open_url", "url": action["url"]})
        if response["status"] != "ok":
            raise ValueError("invalid browser navigation")
    else:
        raise ValueError("unsupported action")


def snapshot():
    from computer_use import Computer
    from PIL import Image

    with Computer(allow_global_input=False) as computer:
        screenshot = computer.read(view="image", full=True).screenshot
    if not screenshot:
        raise ValueError("desktop screenshot unavailable")
    with Image.open(BytesIO(screenshot)) as image:
        if image.size != (1024, 768):
            raise ValueError("unexpected desktop dimensions")
        png = BytesIO()
        image.convert("RGB").save(png, format="PNG")
    if png.tell() > 1_500_000:
        raise ValueError("invalid screenshot size")
    sys.stdout.buffer.write(png.getbuffer())


def read_window():
    from computer_use import Computer

    application = json.loads(sys.stdin.buffer.read(2048))
    with Computer(allow_global_input=False) as computer:
        if application is None:
            desktop = computer.read(view="image", full=True)
            # The Linux SDK reports the foreground app reference in the desktop observation.
            match = re.search(r'^Foreground: "[^\n]*"; computer\.app\(([0-9]+)\)$', desktop.text, re.MULTILINE)
            if not match:
                raise ValueError("no foreground desktop application")
            app_id = int(match.group(1))
        else:
            if not isinstance(application, str) or not 1 <= len(application) <= 200 or any(ord(c) < 32 for c in application):
                raise ValueError("invalid application name")
            matches = [app.id for app in computer.list_apps() if app.is_running and app.display_name == application]
            if len(matches) != 1:
                raise ValueError("the running desktop application could not be identified uniquely")
            app_id = matches[0]
        observation = computer.app(app_id).read(view="tree", full=True)
    if not observation.text.strip():
        raise ValueError("desktop accessibility tree unavailable")
    text = window_text(observation.text)
    print(text)


def window_text(text):
    lines = text.splitlines()
    # Chromium's toolbar can fill the output budget before the page appears.
    for index, line in enumerate(lines):
        if not re.match(r"^\s*(?:Region: )?\d+ web area(?! \(hidden\))(?: |$)", line):
            continue
        indent = len(line) - len(line.lstrip())
        end = index + 1
        while end < len(lines) and (not lines[end].strip() or len(lines[end]) - len(lines[end].lstrip()) > indent):
            end += 1
        text = "\n".join([lines[0], *lines[index:end]])
        break
    if len(text) > 6000:
        text = text[:6000] + "\n[Accessibility tree truncated]"
    return text


def safe_name(name):
    return (name not in {"", ".", ".."} and "/" not in name and "\\" not in name
            and not any(ord(character) < 32 or ord(character) == 127 for character in name))


def open_directory(stack, path, parent=None):
    fd = os.open(path, DIRECTORY, dir_fd=parent)
    stack.callback(os.close, fd)
    return fd


def export_file(path):
    if not isinstance(path, str) or len(path) > 512:
        raise ValueError("invalid export path")
    parts = path.split("/")
    if (len(parts) < 2 or parts[0] not in {"Downloads", "Exports"} or not all(map(safe_name, parts))
            or len(parts[-1]) > 120 or parts[-1].endswith(".crdownload")):
        raise ValueError("invalid export path")
    with ExitStack() as stack:
        directory = open_directory(stack, Path.home())
        for part in parts[:-1]:
            directory = open_directory(stack, part, directory)
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as source:
            before = os.fstat(source.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > FILE_LIMIT:
                raise ValueError("file cannot be exported")
            data = source.read(FILE_LIMIT + 1)
            after = os.fstat(source.fileno())
            if len(data) != before.st_size or (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
                raise ValueError("file changed during export")
    sys.stdout.buffer.write(data)


def stage_artifact(run_id, artifact_id, name):
    if not UUID.fullmatch(run_id) or not UUID.fullmatch(artifact_id) or len(name) > 120 or not safe_name(name):
        raise ValueError("invalid task attachment")
    data = sys.stdin.buffer.read(FILE_LIMIT + 1)
    if len(data) > FILE_LIMIT:
        raise ValueError("attachment is too large")
    relative = ("hyperbot-inputs", run_id, artifact_id)
    with ExitStack() as stack:
        directory = open_directory(stack, "/tmp")
        for component in relative:
            try:
                os.mkdir(component, 0o700, dir_fd=directory)
            except FileExistsError:
                pass
            directory = open_directory(stack, component, directory)
            mode = os.fstat(directory)
            if mode.st_uid != os.getuid() or mode.st_mode & 0o077:
                raise ValueError("attachment directory is unavailable")
        partial = ".partial-" + secrets.token_hex(16)
        fd = os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o400, dir_fd=directory)
        try:
            with os.fdopen(fd, "wb") as target:
                target.write(data)
            os.replace(partial, name, src_dir_fd=directory, dst_dir_fd=directory)
        except Exception:
            os.unlink(partial, dir_fd=directory)
            raise
    print("/tmp/" + "/".join((*relative, name)))


def stop_browser():
    browser = None
    profile = f"--user-data-dir={PROFILE}".encode()
    for process in Path("/proc").glob("[0-9]*/cmdline"):
        try:
            # New Chromium builds also publish a space-separated process title.
            args = re.split(rb"[\x00 ]+", process.read_bytes())
            if os.readlink(process.with_name("exe")) == "/usr/lib/chromium/chromium" and profile in args and not any(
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
        if not BROWSER_SOCKET.is_socket():
            raise ValueError("browser socket unavailable")
    elif sys.argv[1:] == ["snapshot"]:
        snapshot()
    elif sys.argv[1:] == ["read-window"]:
        read_window()
    elif sys.argv[1:] == ["browser"]:
        print(browser_request(json.loads(sys.stdin.buffer.read(24_000)))["content"])
    elif sys.argv[1:] == ["input"]:
        apply(json.loads(sys.stdin.buffer.read(25_000)))
    elif sys.argv[1:] == ["clear-clipboard"]:
        for selection in ("clipboard", "primary"):
            command("xclip", "-in", "-selection", selection, data=b"")
    elif sys.argv[1:] == ["export-file"]:
        try:
            export_file(json.loads(sys.stdin.buffer.read(4096)))
        except FileNotFoundError:
            sys.exit(66)
        except (ValueError, PermissionError, NotADirectoryError, IsADirectoryError):
            sys.exit(65)
    elif len(sys.argv) == 5 and sys.argv[1] == "stage-artifact":
        stage_artifact(*sys.argv[2:])
    elif sys.argv[1:] == ["shutdown"]:
        try:
            browser_request({"operation": "shutdown"}, timeout=3.5)
        except (OSError, RuntimeError, ValueError):
            pass
        stop_browser()
    else:
        raise ValueError("unsupported request")


if __name__ == "__main__":
    if sys.argv[1:] in (["ready"], ["shutdown"]):
        main()
    else:
        fd = os.open("/tmp/.hyperbot-control.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "rb") as gate:
            fcntl.flock(gate, fcntl.LOCK_EX)
            main()
