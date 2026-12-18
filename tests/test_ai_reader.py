"""The AI panel's reading area (agent session files), the terminal output stream and the one-PhDF
hand-over."""

import json
import sys
import threading
import time
import urllib.error
import urllib.request

import pytest

from phdf.services import ai_transcript, instance
from phdf.services.render_server import RenderServer
from phdf.services.terminal import Terminals


def write_lines(path, entries):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as f:
        for entry in entries:
            f.write(json.dumps(entry) + "\n")


def claude(kind, content, **extra):
    return {"type": kind, "message": {"content": content, **extra}}


def test_claude_answers_are_read_incrementally(tmp_path):
    cwd = r"C:\Users\me\Books" if sys.platform == "win32" else "/home/me/Books"
    file = ai_transcript.claude_dir(cwd, tmp_path) / "s1.jsonl"
    assert file.parent.name == (
        "C--Users-me-Books" if sys.platform == "win32" else "-home-me-Books"
    )
    write_lines(
        file,
        [
            claude("user", "Explain p. 3"),
            claude("assistant", [{"type": "thinking", "thinking": "hidden"}], id="m1"),
            claude(
                "assistant",
                [{"type": "tool_use", "name": "Read", "input": {"file_path": "/x/book.pdf"}}],
                id="m1",
            ),
            claude("user", [{"type": "tool_result", "content": "..."}]),
            {
                **claude("assistant", [{"type": "text", "text": "Part one."}], id="m2"),
                "isSidechain": True,
            },
            claude(
                "assistant",
                [{"type": "text", "text": "It says **this**."}],
                id="m3",
                stop_reason="end_turn",
            ),
        ],
    )
    r = ai_transcript.read("claude", cwd, tmp_path)
    assert r["file"] == str(file)
    [turn] = r["turns"]
    assert turn["q"] == "Explain p. 3" and turn["done"]
    assert turn["parts"][0] == {"tool": "Read", "detail": "book.pdf"}
    assert turn["parts"][1]["text"] == "It says **this**."  # sidechain and thinking skipped
    rev = r["rev"]
    assert ai_transcript.read("claude", cwd, tmp_path)["rev"] == rev  # nothing new
    write_lines(file, [claude("user", "And p. 4?")])
    with file.open("a", encoding="utf-8") as f:
        f.write('{"type": "assistant", "message": {"conte')  # a line still being written
    r = ai_transcript.read("claude", cwd, tmp_path)
    assert r["rev"] != rev and [t["q"] for t in r["turns"]] == ["Explain p. 3", "And p. 4?"]
    assert r["turns"][1]["parts"] == [] and not r["turns"][1]["done"]


def test_codex_answers_and_unknown_agents(tmp_path):
    cwd = str(tmp_path / "work")
    day = tmp_path / ".codex" / "sessions" / "2026" / "11" / "13"
    other = day / "rollout-other.jsonl"
    write_lines(other, [{"type": "session_meta", "payload": {"cwd": str(tmp_path / "elsewhere")}}])
    file = day / "rollout-mine.jsonl"
    write_lines(
        file,
        [
            {"type": "session_meta", "payload": {"cwd": cwd}},
            {
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [
                        {
                            "type": "input_text",
                            "text": "<environment_context>x</environment_context>",
                        }
                    ],
                },
            },
            {
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": "Summarize"}],
                },
            },
            {
                "type": "response_item",
                "payload": {
                    "type": "custom_tool_call",
                    "name": "exec",
                    "input": 'text(await tools.exec_command({cmd:"rg -n x",max:1}))',
                },
            },
            {
                "type": "response_item",
                "payload": {
                    "type": "message",
                    "role": "assistant",
                    "id": "a",
                    "content": [{"type": "output_text", "text": "Done."}],
                },
            },
            {"type": "event_msg", "payload": {"type": "task_complete"}},
        ],
    )
    r = ai_transcript.read("codex", cwd, tmp_path)
    assert r["file"] == str(file)
    [turn] = r["turns"]
    assert turn == {
        "q": "Summarize",
        "parts": [{"tool": "exec", "detail": "rg -n x"}, {"text": "Done.", "id": "a"}],
        "done": True,
    }
    assert ai_transcript.read("gemini", cwd, tmp_path) == {"file": None, "supported": False}
    assert ai_transcript.read("claude", str(tmp_path / "none"), tmp_path) == {
        "file": None,
        "supported": True,
    }


def test_ai_answers_without_an_ai_is_empty(tmp_path):
    from phdf.api import Api, Core
    from phdf.db import Store
    from phdf.engine import default_engine

    api = Api(Core(default_engine(), Store(tmp_path / "db.sqlite")), "main")
    assert api.ai_answers("nope") == {"ai": None, "file": None}


@pytest.mark.skipif(sys.platform != "win32", reason="checks PowerShell output")
def test_terminal_output_streams_from_the_render_server(tmp_path):
    server = RenderServer(lambda *a: None).start()
    terms = Terminals()
    sid = terms.start(str(tmp_path), 100, 30)
    try:
        url = f"{server.base_url}/term/{sid}"
        with urllib.request.urlopen(url, timeout=20) as resp:
            terms.get(sid).write("Write-Output ('PH' + 'DF-OK')\r\n")
            out = b""
            deadline = time.time() + 15
            while b"PHDF-OK" not in out and time.time() < deadline:
                out += resp.read1(4096)
        assert b"PHDF-OK" in out
        bad = f"{server.base_url.rsplit('/', 1)[0]}/wrong/term/{sid}"
        with pytest.raises(urllib.error.HTTPError):
            urllib.request.urlopen(bad, timeout=5)
    finally:
        terms.close(sid)
        server.stop()


def test_a_newer_stream_takes_over():
    """A page that reconnects must get all output; the old stream stops without eating any."""
    from phdf.services.terminal import Session

    session = Session.__new__(Session)
    session._buffer, session._size, session._alive = [], 0, True
    session._cond = threading.Condition()
    session._reader = None
    first, second = [], []
    threading.Thread(target=session.stream, args=(first.append,), daemon=True).start()
    time.sleep(0.1)
    threading.Thread(target=session.stream, args=(second.append,), daemon=True).start()
    time.sleep(0.1)
    with session._cond:
        session._buffer.append("hello")
        session._cond.notify_all()
    time.sleep(0.2)
    assert first == [] and second == [b"hello"]
    with session._cond:
        session._alive = False
        session._cond.notify_all()


def test_second_start_hands_its_files_over(tmp_path):
    assert instance.claim(tmp_path)
    got = []
    instance.listen(tmp_path, got.append)
    assert instance.hand_over(tmp_path, ["a.pdf", "b.md"])
    assert got == [["a.pdf", "b.md"]]
    assert instance.hand_over(tmp_path, [])  # a plain second start brings PhDF to the front
    assert got[-1] == []


def test_hand_over_gives_up_without_a_running_phdf(tmp_path, monkeypatch):
    monkeypatch.setattr(instance, "WAIT", 0.5)
    (tmp_path / instance.INFO).write_text(json.dumps({"port": 9, "key": "00", "pid": 0}), "utf-8")
    started = time.monotonic()
    assert not instance.hand_over(tmp_path, ["a.pdf"])
    assert time.monotonic() - started < 3


def test_pasted_prompts_are_questions_but_commands_are_not(tmp_path):
    cwd = str(tmp_path / "w")
    file = ai_transcript.claude_dir(cwd, tmp_path) / "s.jsonl"
    write_lines(
        file,
        [
            claude("user", '  <pasted_content id="1"> Read "x.md".\n\nSummarize.</pasted_content>'),
            claude(
                "assistant",
                [{"type": "text", "text": "A summary."}],
                id="a",
                stop_reason="end_turn",
            ),
            claude("user", "<command-name>/login</command-name>"),
            claude("user", "<local-command-stdout>Login successful</local-command-stdout>"),
        ],
    )
    [turn] = ai_transcript.read("claude", cwd, tmp_path)["turns"]
    assert turn["q"] == 'Read "x.md".\n\nSummarize.'
    assert turn["parts"][0]["text"] == "A summary."
