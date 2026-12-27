"""The Node user driver is tested without installing OpenClaw locally."""

import shutil
import subprocess
from pathlib import Path

import pytest

from trace_replay_sim import saw_user


def test_driver_layout():
    assert saw_user.cli_path().is_file()
    assert saw_user.engine_path().is_file()


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js is not installed")
def test_node_driver_unit_tests():
    result = subprocess.run(
        ["node", "--test", "test/*.test.mjs"],
        cwd=saw_user.driver_directory(),
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert result.returncode == 0, result.stdout + result.stderr
