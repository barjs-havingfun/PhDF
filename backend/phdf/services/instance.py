"""One PhDF at a time: a second start (double-clicking another PDF or note, "Open with") hands
its files to the running PhDF, which opens them as tabs, and quits.

The first PhDF holds a lock file for as long as it runs (the OS drops it when the process ends,
so a crash leaves nothing stale) and listens on 127.0.0.1; the port and a random key are in
`instance.json` in the data folder. A different data folder (`PHDF_DATA_DIR`) is a separate PhDF.
"""

import contextlib
import json
import os
import secrets
import socket
import sys
import threading
import time
from collections.abc import Callable
from multiprocessing import AuthenticationError
from multiprocessing.connection import Client, Listener
from pathlib import Path

INFO = "instance.json"
LOCK = "instance.lock"
WAIT = 5.0  # seconds a second start keeps trying while the first is still starting up

_lock_file = None  # kept open (and locked) while this PhDF runs


def claim(folder: Path) -> bool:
    """True if this is the only PhDF using `folder` (it now holds the lock)."""
    global _lock_file
    folder.mkdir(parents=True, exist_ok=True)
    handle = open(folder / LOCK, "a+b")  # noqa: SIM115 (held open on purpose)
    try:
        if sys.platform == "win32":
            import msvcrt

            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        return False
    _lock_file = handle
    return True


def hand_over(folder: Path, paths: list[str]) -> bool:
    """Give `paths` to the running PhDF (empty: just bring it to the front). True once it took
    them; False if none answered within WAIT (then this start carries on by itself)."""
    deadline = time.monotonic() + WAIT
    while time.monotonic() < deadline:
        with contextlib.suppress(OSError, ValueError, KeyError, EOFError, AuthenticationError):
            info = json.loads((folder / INFO).read_text("utf-8"))
            _allow_foreground(int(info.get("pid", 0)))
            old = socket.getdefaulttimeout()
            socket.setdefaulttimeout(3)  # never hang on a port someone else took
            address = ("127.0.0.1", int(info["port"]))
            try:
                with Client(address, authkey=bytes.fromhex(info["key"])) as conn:
                    conn.send({"paths": paths})
                    if conn.recv() == "ok":
                        return True
            finally:
                socket.setdefaulttimeout(old)
        time.sleep(0.2)
    return False


def listen(folder: Path, on_paths: Callable[[list[str]], None]) -> None:
    """Serve hand-overs from later starts (call after `claim` succeeded)."""
    key = secrets.token_bytes(16)
    listener = Listener(("127.0.0.1", 0), authkey=key)
    info = {"port": listener.address[1], "key": key.hex(), "pid": os.getpid()}
    tmp = folder / f"{INFO}.{os.getpid()}.tmp"
    tmp.write_text(json.dumps(info), "utf-8")
    os.replace(tmp, folder / INFO)

    def serve() -> None:
        while True:
            try:
                with listener.accept() as conn:
                    message = conn.recv()
                    paths = message.get("paths") if isinstance(message, dict) else None
                    if isinstance(paths, list):
                        on_paths([p for p in paths if isinstance(p, str)])
                    conn.send("ok")
            except (OSError, EOFError, AuthenticationError):
                continue

    threading.Thread(target=serve, daemon=True).start()


def _allow_foreground(pid: int) -> None:
    """Windows only lets the app the user just started take the foreground: pass that right on
    to the running PhDF, so its window can come to the front."""
    if sys.platform == "win32" and pid > 0:
        import ctypes

        ctypes.windll.user32.AllowSetForegroundWindow(pid)
