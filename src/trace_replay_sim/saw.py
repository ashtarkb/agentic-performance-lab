"""Standard-library SAW adapter. The caller owns guest transport and lifecycle."""

import base64
import json
import math
import random
import re
import shlex
import time
import uuid
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SERVER = Path(__file__).with_name("mock_llm.py")
CORPUS = ROOT / "data/replay.json"
API_VERSION = 1

# Everything inside this program runs in the sandbox. Use the installed CLI
# configuration and never return gateway credentials to the benchmark runner.
_PROGRAM = r"""
set -eu
export HOME=/sandbox OPENCLAW_HOME=/sandbox
export OPENCLAW_CONFIG_PATH=/sandbox/.openclaw/openclaw.json
export TMPDIR=/sandbox/.openclaw/state SQLITE_TMPDIR=/sandbox/.openclaw/state
node -e '
const c=require(process.env.OPENCLAW_CONFIG_PATH)
const m=c.agents.defaults.model
const id=(m.primary || m).split("/")[0]
const p=c.models.providers[id]
if(!p || p.baseUrl.replace(/\/$/,"")!==process.argv[1] || p.api!=="openai-completions") process.exit(1)
' "$1"
# Per-call fixtures contain no trace text. Only the read result carries the receipt.
dir=/sandbox/.openclaw/workspace/saw-replay-$3
mkdir -m 700 "$dir"
trap 'rm -f "$dir"/*.txt; rmdir "$dir"' EXIT
node -e '
const fs=require("fs")
const [dir,key,counts]=process.argv.slice(1)
JSON.parse(counts).forEach((count,seq)=>{
  for(let i=0;i<count;i++) fs.writeFileSync(dir+"/"+seq+"_"+i+".txt",
    "SAW_READ_"+key+"_"+seq+"_"+i+"_OK\n",{flag:"wx",mode:0o600})
})
' "$dir" "$3" "$5"
prompt=$(printf '%s' "$2" | base64 -d)
openclaw agent --agent main --session-id "$3" --timeout "$4" --message "$prompt"
"""


def guest_command(endpoint, prompt, key, seconds, session):
    if not re.fullmatch("[0-9a-f]{32}", key):
        raise ValueError("invalid run key")
    counts = json.dumps([len(t.get("tool_calls") or []) for t in session["turns"]])
    encoded = base64.b64encode(prompt.encode()).decode()
    script = shlex.join(
        ["sh", "-c", _PROGRAM, "saw", endpoint, encoded, key, str(seconds), counts]
    )
    packed = base64.b64encode(script.encode()).decode()
    if len(packed) > 120000:
        raise ValueError("prompt exceeds guest command limit")
    return (
        f'XDG_CONFIG_HOME="$HOME/.config" timeout {seconds}s openshell --gateway saw-relay '
        "sandbox exec -n openclaw --workspace default --no-tty -- sh -c "
        + shlex.quote(f"printf %s {packed} | base64 -d | sh")
    )


def events(session):
    turns = session["turns"]
    entries = session.get("client_events") or [
        {"turn_index": 0, "content": session["user_prompt"]}
    ]
    entries = sorted(entries, key=lambda e: e["turn_index"])
    ends = [i for i, t in enumerate(turns) if not t.get("tool_calls")]
    if (
        not turns
        or not ends
        or ends[-1] != len(turns) - 1
        or [e["turn_index"] for e in entries] != [0] + [i + 1 for i in ends[:-1]]
    ):
        raise ValueError("trace must close each client turn")
    return list(zip(entries, ends, strict=True))


def load(path=CORPUS):
    sessions = json.loads(Path(path).read_text())["sessions"]
    ids = [s["session_id"] for s in sessions]
    if (
        not ids
        or len(set(ids)) != len(ids)
        or any(not re.fullmatch(r"[\w.-]+", sid) for sid in ids)
    ):
        raise ValueError("expected unique replay session IDs")
    for session in sessions:
        events(session)
    return sessions


def now():
    return datetime.now(timezone.utc).isoformat()


def replay(vm, session, send, endpoint, timeout):
    key = uuid.uuid4().hex
    started = time.monotonic()
    sid = session["session_id"]
    row = dict(
        vm=vm["name"],
        namespace=vm["namespace"],
        run_key=key,
        session_id=sid,
        workload=session["workload"],
        started_at_utc=now(),
        expected_calls=len(session["turns"]),
        verified_calls=0,
        verified_tools=0,
        client_seconds=[],
        status="failed",
    )
    try:
        for event, end in events(session):
            start = event["turn_index"]
            prompt = f"SAW_REPLAY={sid}:{key}:{start}\n{event['content']}"
            before = time.monotonic()
            remaining = math.floor(timeout - (before - started))
            if remaining < 1:
                raise TimeoutError
            output = send(
                vm, guest_command(endpoint, prompt, key, remaining, session), remaining + 5
            )
            if time.monotonic() - started > timeout:
                raise TimeoutError
            if f"SAW_DONE_{key}_{end}_OK" not in output:
                raise ValueError("missing completion receipt")
            row["client_seconds"].append(time.monotonic() - before)
            row["verified_calls"] += end - start + 1
            row["verified_tools"] += sum(
                len(t.get("tool_calls") or [])
                for t in session["turns"][start : end + 1]
            )
        row["status"] = "completed"
    except (TimeoutError, RuntimeError, ValueError) as error:
        row["error_type"] = type(error).__name__
    row.update(seconds=time.monotonic() - started, finished_at_utc=now())
    return row


def run(
    vms,
    send,
    endpoint,
    directory,
    *,
    concurrency=10,
    repetitions=1,
    timeout_seconds=900,
    seed=42,
    workload="mixed",
    corpus=CORPUS,
):
    """Closed loop, one active session per VM. Flush each result immediately."""
    sessions = [s for s in load(corpus) if workload in ("mixed", s["workload"])]
    if not sessions or not vms or len({v["name"] for v in vms}) != len(vms):
        raise ValueError("expected distinct VMs and matching workload")
    if any(
        type(n) is not int or n < 1 for n in (concurrency, repetitions, timeout_seconds)
    ):
        raise ValueError("expected positive concurrency, repetitions and timeout")
    random.Random(seed).shuffle(sessions)
    directory = Path(directory)
    rows = []
    started = time.monotonic()
    summary = dict(
        started_at_utc=now(),
        concurrency=min(concurrency, len(vms)),
        seed=seed,
        expected_sessions=len(vms) * repetitions,
        status="failed",
    )
    try:
        with (
            (directory / "saw-sessions.jsonl").open("x") as stream,
            ThreadPoolExecutor(summary["concurrency"]) as pool,
        ):
            for rep in range(repetitions):
                futures = [
                    pool.submit(
                        replay,
                        vm,
                        sessions[(rep * len(vms) + i) % len(sessions)],
                        send,
                        endpoint,
                        timeout_seconds,
                    )
                    for i, vm in enumerate(vms)
                ]
                for future in as_completed(futures):
                    row = future.result()
                    rows.append(row)
                    stream.write(json.dumps(row) + "\n")
                    stream.flush()
        if any(r["status"] != "completed" for r in rows):
            raise RuntimeError("SAW replay failed, inspect saw-sessions.jsonl")
        summary["status"] = "completed"
    finally:
        seconds = time.monotonic() - started
        latencies = sorted(r["seconds"] for r in rows if r["status"] == "completed")
        summary.update(
            finished_at_utc=now(),
            seconds=seconds,
            completed=len(latencies),
            sessions_per_second=len(latencies) / max(seconds, 1e-9),
            verified_tools=sum(r["verified_tools"] for r in rows),
            latency_seconds={
                f"p{p}": latencies[math.ceil(p * len(latencies) / 100) - 1]
                for p in (50, 95, 99)
            }
            if latencies
            else {},
        )
        (directory / "saw-load.json").write_text(json.dumps(summary, indent=2) + "\n")
    return summary
