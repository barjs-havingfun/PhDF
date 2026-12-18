"""The AI's answers for the reading area of the terminal panel, read from the session files the
agents write anyway (no screen scraping, no extra tokens):

- Claude Code: ~/.claude/projects/<cwd, every other character than a letter or digit as "-">/
  <session>.jsonl; one JSON object per line ("user" / "assistant", content blocks).
- Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl; the first line ("session_meta") names the
  folder; "response_item" lines hold messages and tool calls.

These formats belong to the CLIs and change with them: anything unknown is skipped, and the
panel falls back to the terminal when no file is found. Files are read incrementally.
"""

import itertools
import json
import os
import re
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

SUPPORTED = ("claude", "codex")
MAX_TURNS = 40  # the newest turns sent to the page
MAX_FILES = 16  # session files kept parsed
CODEX_DAYS = 3  # Codex sessions are looked for in this many most recent day folders


@dataclass
class _Parsed:
    agent: str
    offset: int = 0  # bytes read so far (complete lines only)
    turns: list[dict[str, Any]] = field(default_factory=list)
    rev: int = 0  # changes whenever turns change (unique across files)


_cache: dict[str, _Parsed] = {}
_lock = threading.Lock()
_revs = itertools.count(1)


def claude_dir(cwd: str, home: Path | None = None) -> Path:
    return (home or Path.home()) / ".claude" / "projects" / re.sub(r"[^A-Za-z0-9]", "-", cwd)


def find(agent: str, cwd: str, home: Path | None = None) -> Path | None:
    """The session file `agent` writes for work in `cwd`: the most recently changed one."""
    home = home or Path.home()
    if agent == "claude":
        folder = claude_dir(cwd, home)
        files = list(folder.glob("*.jsonl")) if folder.is_dir() else []
    elif agent == "codex":
        files = _codex_files(cwd, home)
    else:
        return None
    return max(files, key=_mtime, default=None)


def _mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def _same_folder(a: str, b: str) -> bool:
    return os.path.normcase(os.path.normpath(a)) == os.path.normcase(os.path.normpath(b))


def _codex_files(cwd: str, home: Path) -> list[Path]:
    root = home / ".codex" / "sessions"
    days = sorted(root.glob("*/*/*"), reverse=True)[:CODEX_DAYS] if root.is_dir() else []
    found = []
    for day in days:
        for path in day.glob("rollout-*.jsonl"):
            try:
                with path.open(encoding="utf-8") as f:
                    meta = json.loads(f.readline())
            except (OSError, ValueError):
                continue
            folder = (meta.get("payload") or {}).get("cwd")
            if isinstance(folder, str) and _same_folder(folder, cwd):
                found.append(path)
    return found


def read(agent: str, cwd: str, home: Path | None = None) -> dict[str, Any]:
    """{"file", "rev", "turns": [{"q", "parts": [{"text"} | {"tool", "detail"}], "done"}]}, or
    {"file": None} when the agent wrote nothing for this folder (yet)."""
    if agent not in SUPPORTED:
        return {"file": None, "supported": False}
    path = find(agent, cwd, home)
    if path is None:
        return {"file": None, "supported": True}
    with _lock:
        parsed = _cache.get(str(path))
        if parsed is None or parsed.agent != agent:
            while len(_cache) >= MAX_FILES:
                del _cache[next(iter(_cache))]  # the oldest
            parsed = _cache[str(path)] = _Parsed(agent)
        _update(path, parsed)
        turns = parsed.turns[-MAX_TURNS:]
        return {"file": str(path), "supported": True, "rev": parsed.rev, "turns": turns}


def _update(path: Path, parsed: _Parsed) -> None:
    try:
        with path.open("rb") as f:
            f.seek(parsed.offset)
            data = f.read()
    except OSError:
        return
    end = data.rfind(b"\n") + 1  # a line still being written waits for the next read
    if not end:
        return
    parsed.offset += end
    feed = _claude_line if parsed.agent == "claude" else _codex_line
    for line in data[:end].splitlines():
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if isinstance(entry, dict):
            feed(entry, parsed.turns)
    parsed.rev = next(_revs)


# --- Claude Code --------------------------------------------------------------------------------


def _claude_line(entry: dict[str, Any], turns: list[dict[str, Any]]) -> None:
    if entry.get("isSidechain") or entry.get("isMeta"):
        return  # sub-agents' own conversations, injected context
    message = entry.get("message") or {}
    content = message.get("content")
    if entry.get("type") == "user":
        question = _question(_text_of(content))
        if question:
            turns.append({"q": question, "parts": [], "done": False})
        return
    if entry.get("type") != "assistant" or not turns or not isinstance(content, list):
        return
    turn = turns[-1]
    for block in content:
        kind = block.get("type") if isinstance(block, dict) else None
        if kind == "text" and block.get("text"):
            _add_text(turn, block["text"], message.get("id"))
        elif kind == "tool_use":
            turn["parts"].append(_tool(block.get("name"), block.get("input")))
    turn["done"] = message.get("stop_reason") == "end_turn"


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):  # text blocks; a tool result is not a question
        if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
            return ""
        texts = [
            b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text"
        ]
        return "\n".join(texts).strip()
    return ""


# --- Codex --------------------------------------------------------------------------------------


def _codex_line(entry: dict[str, Any], turns: list[dict[str, Any]]) -> None:
    payload = entry.get("payload") or {}
    kind = payload.get("type")
    if entry.get("type") == "event_msg" and kind == "task_complete" and turns:
        turns[-1]["done"] = True
        return
    if entry.get("type") != "response_item":
        return
    if kind == "message":
        texts = [
            c.get("text", "")
            for c in payload.get("content") or []
            if isinstance(c, dict) and c.get("type") in ("input_text", "output_text")
        ]
        text = "\n".join(texts).strip()
        if payload.get("role") == "user":
            if question := _question(text):
                turns.append({"q": question, "parts": [], "done": False})
        elif payload.get("role") == "assistant" and text and turns:
            _add_text(turns[-1], text, payload.get("id"))
    elif kind in ("custom_tool_call", "function_call") and turns:
        turns[-1]["parts"].append(
            _tool(payload.get("name"), payload.get("input") or payload.get("arguments"))
        )


# --- shared -------------------------------------------------------------------------------------

# What the CLIs log as the user's but nobody typed: slash commands and their output, injected
# context. Anything else is a question, also when it starts with a tag.
_NOT_TYPED = re.compile(
    r"^<(command-|local-command-|bash-|system-reminder|task-notification|user-prompt-submit-hook"
    r"|environment_context|user_instructions|permissions|turn_aborted)"
)
# Pasted text (a long prompt from PhDF's menus) is logged wrapped in these.
_PASTED = re.compile(r"</?pasted_content[^>]*>")


def _question(text: str) -> str:
    text = text.strip()
    if not text or _NOT_TYPED.match(text):
        return ""
    return _PASTED.sub("", text).strip()


def _add_text(turn: dict[str, Any], text: str, message_id: Any) -> None:
    parts = turn["parts"]
    last = parts[-1] if parts else None
    if last and "text" in last and last.get("id") == message_id and message_id:
        last["text"] += "\n\n" + text
    else:
        parts.append({"text": text, "id": message_id})


_CODEX_CMD = re.compile(r'\bcmd"?\s*:\s*"((?:[^"\\]|\\.)*)"')
_DETAIL_KEYS = ("file_path", "path", "pattern", "command", "cmd", "query", "url", "description")


def _tool(name: Any, args: Any) -> dict[str, str]:
    """A tool call as a short label: "Read · notes.md"."""
    detail = ""
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except ValueError:
            detail = args
    if isinstance(args, dict):
        detail = next((str(args[k]) for k in _DETAIL_KEYS if args.get(k)), "")
    if command := _CODEX_CMD.search(detail):  # Codex runs commands through a small script
        detail = command[1].replace('\\"', '"')
    detail = " ".join(detail.split())
    if "/" in detail or "\\" in detail:
        detail = re.split(r"[\\/]", detail)[-1] if " " not in detail else detail
    return {"tool": str(name or "tool"), "detail": detail[:90]}
