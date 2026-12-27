import base64
import json
import shlex
import threading
import urllib.request
from http.server import ThreadingHTTPServer

import pytest

from trace_replay_sim import mock_llm, saw


def index():
    return mock_llm.ReplayIndex(mock_llm.load_corpus(saw.CORPUS))


def test_run_keys_without_traceparent():
    server = index()
    sid = saw.load()[0]["session_id"]
    results = []
    for n in (1, 2, 1, 2):
        prompt = (
            f"REPLAY_SESSION_ID={sid}\nREPLAY_RUN_KEY={n:032x}\nREPLAY_CLIENT_TURN=0"
        )
        results.append(
            server.resolve(
                {"messages": [{"role": "user", "content": prompt}]}, "turns"
            )["turn_seq"]
        )
    assert results == [0, 0, 1, 1]


def test_reject_unknown_and_denied():
    server = index()
    for prompt in ("", "SAW_REPLAY=unknown:" + "1" * 32 + ":0"):
        with pytest.raises(ValueError):
            server.resolve({"messages": [{"role": "user", "content": prompt}]}, "saw")
    payload = {
        "messages": [
            {
                "role": "user",
                "content": f"SAW_REPLAY={saw.load()[0]['session_id']}:{1:032x}:0",
            }
        ]
    }
    server.resolve(payload, "saw")
    payload["messages"].append({"role": "tool", "content": "denied"})
    with pytest.raises(ValueError, match="unverified"):
        server.resolve(payload, "saw")


def test_unverified_completion_fails_and_redacts(tmp_path):
    with pytest.raises(RuntimeError):
        saw.run(
            [{"name": "a", "namespace": "saw-a"}],
            lambda *_: "private-response",
            "url",
            tmp_path,
        )
    assert "private-response" not in (tmp_path / "saw-sessions.jsonl").read_text()
    assert json.loads((tmp_path / "saw-load.json").read_text())["completed"] == 0


def test_ten_agents_same_trace_streaming(tmp_path, monkeypatch):
    """Use a local CLI stand-in to run the model loop over the actual SSE API."""
    monkeypatch.delenv("MAP_TOOLS_TO_SANDBOX", raising=False)
    handler = mock_llm.make_handler(
        index(), mock_llm.EdgeRecorder(None), mode="saw", timing="instant"
    )
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    endpoint = f"http://127.0.0.1:{server.server_port}/v1"
    barrier = threading.Barrier(10, timeout=10)

    def send(vm, command, timeout):
        packed = shlex.split(shlex.split(command)[-1])[2]
        argv = shlex.split(base64.b64decode(packed).decode())
        assert argv[-5] == endpoint
        prompt = base64.b64decode(argv[-4]).decode()
        key = argv[-3]
        messages = [{"role": "user", "content": prompt},
                    {"role": "user", "content": "runtime context"}]
        barrier.wait()
        for _ in range(15):
            req = urllib.request.Request(
                endpoint + "/chat/completions",
                data=json.dumps(
                    {"model": "saw-replay", "messages": messages, "stream": True}
                ).encode(),
                headers={"Content-Type": "application/json"},
            )
            content = args = tool_name = ""
            with urllib.request.urlopen(req, timeout=10) as stream:
                for line in stream:
                    if not line.startswith(b"data: ") or b"[DONE]" in line:
                        continue
                    choices = json.loads(line[6:])["choices"]
                    if not choices:
                        continue
                    delta = choices[0]["delta"]
                    content += delta.get("content") or ""
                    for item in delta.get("tool_calls", []):
                        tool_name += item["function"].get("name", "")
                        args += item["function"].get("arguments", "")
            if not args:
                return content
            seq = len(messages) - 2
            assert tool_name == "read"
            assert json.loads(args) == {"path": f"saw-replay-{key}/{seq}_0.txt"}
            result = f"SAW_READ_{key}_{seq}_0_OK"
            messages.append({"role": "tool", "content": result})
        pytest.fail("unterminated session")

    try:
        vms = [{"name": str(i), "namespace": f"saw-{i}"} for i in range(10)]
        summary = saw.run(
            vms, send, endpoint, tmp_path, workload="research_deep_search"
        )
        assert summary["completed"] == 10 and summary["verified_tools"] == 130
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def test_multi_client_boundary_and_exhaustion():
    sid = "two"
    session = {
        "session_id": sid,
        "turns": [{}, {}],
        "client_events": [
            {"turn_index": 0, "content": "one"},
            {"turn_index": 1, "content": "two"},
        ],
    }
    server = mock_llm.ReplayIndex({"sessions": [session], "by_id": {sid: session}})
    messages = []
    for event, end in saw.events(session):
        messages.append(
            {
                "role": "user",
                "content": f"SAW_REPLAY=two:{1:032x}:{event['turn_index']}",
            }
        )
        assert server.resolve({"messages": messages}, "saw")["turn_seq"] == end
    with pytest.raises(ValueError):
        server.resolve({"messages": messages}, "saw")


def test_saw_only_accepts_user_markers_and_rejects_wrong_read():
    server = index()
    key = "1" * 32
    tag = f"SAW_REPLAY={saw.load()[0]['session_id']}:{key}:0"
    for role in ("assistant", "tool", "system"):
        with pytest.raises(ValueError, match="missing replay identity"):
            server.resolve({"messages": [{"role": role, "content": tag}]}, "saw")
    history = [{"role": "user", "content": [{"type": "text", "text": tag}]},
               {"role": "user", "content": "runtime context"}]
    with pytest.raises(ValueError, match="missing replay identity"):
        server.resolve({"messages": history + [{"role": "user", "content": "SAW_REPLAY=invalid"}]}, "saw")
    call = server.resolve({"messages": history}, "saw")["tool_calls"][0]
    assert call["name"] == "read"
    assert call["arguments"] == {"path": f"saw-replay-{key}/0_0.txt"}
    for wrong in (f"SAW_READ_{key}_1_0_OK", f"SAW_READ_{'2' * 32}_0_0_OK"):
        with pytest.raises(ValueError, match="unverified tool"):
            server.resolve({"messages": history + [{"role": "tool", "content": wrong}]}, "saw")
