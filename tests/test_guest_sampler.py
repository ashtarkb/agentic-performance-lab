"""Guest sampler and summary run locally without cluster or external packages."""

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_sampler_once_and_summary(tmp_path):
    raw = tmp_path / "guest.jsonl"
    summary = tmp_path / "summary.json"
    subprocess.run(
        [sys.executable, str(ROOT / "scripts/guest_sampler.py"), "--output", str(raw), "--once"],
        check=True,
        timeout=30,
    )
    rows = [json.loads(line) for line in raw.read_text().splitlines()]
    assert len(rows) == 1
    assert {"timestamp", "cpu", "memory", "pressure", "network", "processes", "cgroups"} <= set(rows[0])
    subprocess.run(
        [
            sys.executable,
            str(ROOT / "scripts/guest_summary.py"),
            "--input",
            str(raw),
            "--output",
            str(summary),
        ],
        check=True,
        timeout=30,
    )
    result = json.loads(summary.read_text())
    assert result["samples"] == 1
    assert "processes" in result and "system" in result
