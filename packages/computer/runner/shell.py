"""Non-interactive shell supervisor for an already leased Linux Bot desktop."""
from contextlib import ExitStack
import ctypes
import json
import os
from pathlib import Path
import selectors
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from uuid import UUID


def stop_descendants(process):
    # The Linux subreaper also adopts background jobs that started a new session.
    process.kill()
    process.wait()
    children = Path("/proc/thread-self/children")
    while pids := children.read_text().split():
        for pid in map(int, pids):
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        os.wait()


def run(command, cwd, cancellation, seconds):
    # PR_SET_CHILD_SUBREAPER must succeed before launching the command.
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:
        raise OSError(ctypes.get_errno(), "Cannot supervise desktop shell")
    cwd.mkdir(mode=0o700, exist_ok=True)
    env = {k: os.environ[k] for k in ("HOME", "DISPLAY", "XDG_RUNTIME_DIR",
                                       "DBUS_SESSION_BUS_ADDRESS") if k in os.environ}
    env.update(PATH="/opt/computer-use/bin:/usr/local/bin:/usr/bin:/bin", LANG="C.UTF-8")
    outputs = {"stdout": bytearray(), "stderr": bytearray()}
    truncated = {"stdout": False, "stderr": False}
    deadline = time.monotonic() + seconds
    status = "completed"
    with ExitStack() as stack:
        # Keep user curl settings authoritative. Each invocation gets its own fallback config.
        home = Path.home()
        if not (home / ".curlrc").exists() and not (home / ".config/curlrc").exists():
            config = Path(stack.enter_context(TemporaryDirectory(prefix="hyperbot-curl-")))
            (config / ".curlrc").write_text(
                'connect-timeout = 5\nmax-time = 25\nshow-error\n'
                'write-out = "%{stderr}\\nHTTP %{response_code} %{content_type}\\n"\n')
            env["CURL_HOME"] = str(config)
        process = stack.enter_context(subprocess.Popen(
            ["/bin/bash", "--noprofile", "--norc", "-c", command], cwd=cwd, umask=0o077,
            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            start_new_session=True))
        streams = stack.enter_context(selectors.DefaultSelector())
        streams.register(process.stdout, selectors.EVENT_READ, "stdout")
        streams.register(process.stderr, selectors.EVENT_READ, "stderr")
        try:
            while streams.get_map() or process.poll() is None:
                if cancellation.exists() or time.monotonic() >= deadline:
                    status = "cancelled" if cancellation.exists() else "timed_out"
                    break
                for event, _ in streams.select(0.1):
                    chunk = os.read(event.fd, 32_768)
                    if not chunk:
                        streams.unregister(event.fileobj)
                        continue
                    target = outputs[event.data]
                    remaining = 8192 - len(target)
                    target.extend(chunk[:remaining])
                    truncated[event.data] |= len(chunk) > remaining
                if process.poll() is not None and streams.get_map():
                    # Stop background writers so the remaining bytes reach EOF.
                    stop_descendants(process)
        finally:
            stop_descendants(process)
    return {"status": status, "exitCode": process.returncode, "cwd": str(cwd),
            **{name: data.decode(errors="replace") for name, data in outputs.items()},
            **{name + "Truncated": flag for name, flag in truncated.items()}}


if __name__ == "__main__":
    request = json.load(sys.stdin)
    run_id = str(UUID(request["runId"]))
    cancellation = Path("/tmp") / ("hyperbot-shell-" + str(UUID(sys.argv[1])))
    try:
        # Files live on the same home volume used by the desktop and export tool.
        result = run(request["command"], Path("/home/desktop/Exports") / run_id, cancellation, int(sys.argv[2]))
        print(json.dumps(result, ensure_ascii=False))
    finally:
        cancellation.unlink(missing_ok=True)
