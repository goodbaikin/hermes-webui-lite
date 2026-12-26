#!/usr/bin/env python3
"""A run that waits for the user's answer is reported as such, survives the wait and keeps the answer for a reload."""
import json
import os
import sys
import tempfile
from pathlib import Path

os.environ.update(WEBUI_BUFFER_DIR=tempfile.mkdtemp(), HERMES_API_KEY="fake")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server


class Watcher(list):
    __hash__ = object.__hash__
    empty = staticmethod(lambda: True)
    put_nowait = list.append


def event(name, **data):
    server._update_streaming_from_sse_event("s", name, json.dumps(data))


watcher = Watcher()
server._list_watchers.add(watcher)
server._set_streaming_state("s", user_message="go")
watcher.clear()
questions = [{"qid": "q0", "question": "Color?"}]
event("assistant.delta", delta="hi")
assert not watcher and not server._streaming_states["s"]["asking"]
event("question.asked", question_id="a", questions=questions)
assert watcher and server._streaming_states["s"]["asking"]

# Silent for 25 minutes: still running. A run that does not ask expires after ten.
server._streaming_states["s"]["updated_at"] -= 1500
server._cleanup_old_buffers()
assert server._get_all_streaming_sessions() == ["s"]

watcher.clear()
event("question.closed", questions=questions, answers={"q0": "blue"}, outcome="submitted")
state = server._streaming_states["s"]
assert watcher and not state["asking"]
assert state["stream_items"][-1] == {"type": "question", "questions": questions, "answers": {"q0": "blue"}, "outcome": "submitted"}
assert server._state_expired(state, state["updated_at"] + 1500)
print("PASS question state, expiry, restore item")
