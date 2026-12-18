"""Terminal sessions for the AI panel: the user's shell in a pseudo-terminal.

Windows uses ConPTY through pywinpty, other systems ptyprocess. A reader thread collects output;
the page streams it from the render server (`/term/<id>`, see `stream`), so busy screens (an AI
CLI redrawing) don't go through the JS bridge. `read` is the bridge's long poll, kept for the end
of a stream (is the shell still alive?).
"""

import contextlib
import os
import re
import shutil
import sys
import threading
import uuid
from collections.abc import Callable
from pathlib import Path

import psutil

AI_PROCESS_NAMES = {"claude", "codex", "gemini"}  # child process names (no extension)
MAX_BUFFER = 1 << 20  # unread output kept if the page stops polling (1 MB)

# Every session of every window, by id: the render server streams them (ids are 128-bit random,
# and the server's token guards the URL too).
_ALL: dict[str, "Session"] = {}


def find(session_id: str) -> "Session | None":
    return _ALL.get(session_id)


def command_name(command: str) -> str | None:
    """The program a command line starts, as a process name: 'gemini' for
    '"C:\\Tools\\gemini.exe" --yolo', 'aider' for 'aider --model x'."""
    command = command.strip()
    if command.startswith(('"', "'")):
        program = command[1:].split(command[0], 1)[0]
    else:
        program = command.split(maxsplit=1)[0] if command else ""
    # Split on both separators: a Windows path ("C:\Tools\x.exe") on macOS / Linux too.
    name = Path(re.split(r"[\\/]", program)[-1]).stem.lower()
    return name or None


def default_shell() -> list[str]:
    if sys.platform == "win32":
        exe = shutil.which("pwsh") or shutil.which("powershell") or "powershell.exe"
        return [exe, "-NoLogo"]
    return [os.environ.get("SHELL") or "/bin/bash", "-l"]


class Session:
    def __init__(self, cwd: str | None, cols: int, rows: int) -> None:
        self.id = uuid.uuid4().hex
        env = {**os.environ, "TERM": "xterm-256color", "COLORTERM": "truecolor"}
        workdir = cwd if cwd and Path(cwd).is_dir() else str(Path.home())
        argv = default_shell()
        if sys.platform == "win32":
            from winpty import PtyProcess

            self._proc = PtyProcess.spawn(argv, cwd=workdir, env=env, dimensions=(rows, cols))
        else:
            from ptyprocess import PtyProcessUnicode

            self._proc = PtyProcessUnicode.spawn(
                argv, cwd=workdir, env=env, dimensions=(rows, cols)
            )
        self._buffer: list[str] = []
        self._size = 0
        self._cond = threading.Condition()
        self._alive = True
        self._reader: object | None = None  # the stream currently reading (a newer one wins)
        threading.Thread(target=self._pump, daemon=True).start()

    def _pump(self) -> None:
        while True:
            try:
                chunk = self._proc.read(4096)
            except (EOFError, OSError):
                break
            if not chunk:
                if not self._proc.isalive():
                    break
                continue
            with self._cond:
                self._buffer.append(chunk)
                self._size += len(chunk)
                while self._size > MAX_BUFFER and len(self._buffer) > 1:
                    self._size -= len(self._buffer.pop(0))
                self._cond.notify_all()
        with self._cond:
            self._alive = False
            self._cond.notify_all()

    def read(self, timeout: float, reader: object | None = None) -> tuple[str, bool]:
        """Output since the last read (waits up to `timeout`) and whether the shell runs.
        With `reader`: "" once a newer stream took over, so an old one never eats output."""
        with self._cond:
            if not self._buffer and self._alive:
                self._cond.wait(timeout)
            if reader is not None and reader is not self._reader:
                return "", self._alive
            data = "".join(self._buffer)
            self._buffer.clear()
            self._size = 0
            return data, self._alive

    def stream(self, write: "Callable[[bytes], object]") -> None:
        """Send output to `write` as it comes, until the shell ends, a newer stream starts or
        `write` fails (the page went away)."""
        me = object()
        with self._cond:
            self._reader = me
            self._cond.notify_all()  # an older stream wakes up and sees it lost
        while self._reader is me:
            data, alive = self.read(15, me)
            if data:
                write(data.encode("utf-8", "replace"))
            if not alive and not data:
                return

    def write(self, data: str) -> None:
        if self._alive:
            self._proc.write(data)

    def resize(self, cols: int, rows: int) -> None:
        if self._alive and cols > 0 and rows > 0:
            self._proc.setwinsize(rows, cols)

    def running_ai(self, names: set[str] = AI_PROCESS_NAMES) -> str | None:
        """The AI CLI (one of `names`, e.g. 'claude' / 'codex') running inside this shell."""
        found = self.ai_process(names)
        return found[0] if found else None

    def ai_process(self, names: set[str] = AI_PROCESS_NAMES) -> tuple[str, str] | None:
        """(name, working folder) of the AI CLI running inside this shell. The folder is the
        process's own, so it is right even after a `cd` PhDF didn't send."""
        try:
            for child in psutil.Process(self._proc.pid).children(recursive=True):
                name = Path(child.name()).stem.lower()
                if name in names:
                    return name, child.cwd()
                # npm-installed CLIs run as node with the tool's script on the command line
                if name == "node":
                    cmd = " ".join(child.cmdline()).lower()
                    for ai in names:
                        if re.search(rf"(?<!\w){re.escape(ai)}(?!\w)", cmd):
                            return ai, child.cwd()
        except (psutil.Error, OSError):
            pass
        return None

    def close(self) -> None:
        with self._cond:
            self._alive = False
            self._cond.notify_all()
        with contextlib.suppress(Exception):  # already gone
            self._proc.terminate(force=True)


class Terminals:
    def __init__(self) -> None:
        self._sessions: dict[str, Session] = {}

    def start(self, cwd: str | None, cols: int, rows: int) -> str:
        session = Session(cwd, cols, rows)
        self._sessions[session.id] = session
        _ALL[session.id] = session
        return session.id

    def get(self, session_id: str) -> Session | None:
        return self._sessions.get(session_id)

    def close(self, session_id: str) -> None:
        _ALL.pop(session_id, None)
        if session := self._sessions.pop(session_id, None):
            session.close()

    def close_all(self) -> None:
        for session_id in list(self._sessions):
            self.close(session_id)
