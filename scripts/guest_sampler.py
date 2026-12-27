#!/usr/bin/env python3
"""Sample guest OS, process and cgroup-v2 counters to local JSONL.

Run inside a SAW VM. No network, no external packages, no secrets. Start before
the measured window and collect the file afterward so sampling does not use the
Kubernetes API console channel during the measurement.
"""

import argparse
import json
import os
import signal
import time
from pathlib import Path

try:
    CLK_TCK = os.sysconf("SC_CLK_TCK")
except (ValueError, OSError, AttributeError):
    CLK_TCK = 100


def read_text(path):
    try:
        return Path(path).read_text()
    except (OSError, UnicodeDecodeError):
        return ""


def read_int(path):
    try:
        return int(Path(path).read_text().strip())
    except (OSError, ValueError):
        return 0


def psi(path):
    result = {}
    for line in read_text(path).splitlines():
        fields = line.split()
        if not fields:
            continue
        values = {}
        for field in fields[1:]:
            key, _, value = field.partition("=")
            try:
                values[key] = float(value)
            except ValueError:
                continue
        result[fields[0]] = values
    return result


def meminfo():
    values = {}
    for line in read_text("/proc/meminfo").splitlines():
        key, _, rest = line.partition(":")
        try:
            values[key] = int(rest.strip().split()[0]) * 1024
        except (ValueError, IndexError):
            continue
    return {
        key: values.get(key, 0)
        for key in (
            "MemTotal",
            "MemAvailable",
            "Buffers",
            "Cached",
            "SwapTotal",
            "SwapFree",
        )
    }


def cpu_stat():
    fields = read_text("/proc/stat").splitlines()
    if not fields:
        return {}
    parts = fields[0].split()
    names = ("user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal")
    return {name: int(value) for name, value in zip(names, parts[1:])}


def netdev():
    result = {}
    for line in read_text("/proc/net/dev").splitlines()[2:]:
        name, _, data = line.partition(":")
        fields = data.split()
        if len(fields) < 16:
            continue
        result[name.strip()] = {
            "rx_bytes": int(fields[0]),
            "rx_packets": int(fields[1]),
            "rx_errors": int(fields[2]),
            "rx_drops": int(fields[3]),
            "tx_bytes": int(fields[8]),
            "tx_packets": int(fields[9]),
            "tx_errors": int(fields[10]),
            "tx_drops": int(fields[11]),
        }
    return result


def processes():
    result = {}
    if not Path("/proc").exists():
        return result
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            stat = (entry / "stat").read_text()
            # comm is parenthesized and may contain spaces.
            close = stat.rfind(")")
            comm = stat[stat.find("(") + 1 : close]
            fields = stat[close + 2 :].split()
            utime, stime = int(fields[11]), int(fields[12])
            threads = int(fields[17])
            status = read_text(entry / "status")
            rss_kb = 0
            for line in status.splitlines():
                if line.startswith("VmRSS:"):
                    rss_kb = int(line.split()[1])
                    break
            io = {}
            for line in read_text(entry / "io").splitlines():
                key, _, value = line.partition(":")
                if key in ("read_bytes", "write_bytes"):
                    io[key] = int(value.strip())
        except (OSError, ValueError, IndexError):
            continue
        item = result.setdefault(
            comm,
            {"pids": 0, "cpu_ticks": 0, "rss_bytes": 0, "threads": 0, "read_bytes": 0, "write_bytes": 0},
        )
        item["pids"] += 1
        item["cpu_ticks"] += utime + stime
        item["rss_bytes"] += rss_kb * 1024
        item["threads"] += threads
        item["read_bytes"] += io.get("read_bytes", 0)
        item["write_bytes"] += io.get("write_bytes", 0)
    return result


def cgroups():
    result = {}
    root = Path("/sys/fs/cgroup")
    if not root.exists():
        return result
    interesting = ("saw-ui-", "openshell", "openclaw", "podman", "machine.slice", "user.slice", "system.slice")
    for current, directories, files in os.walk(root):
        depth = Path(current).relative_to(root).parts
        if len(depth) > 4:
            directories[:] = []
            continue
        if "cpu.stat" not in files and "memory.current" not in files:
            continue
        relative = str(Path(current).relative_to(root))
        if relative != "." and not any(token in relative for token in interesting):
            continue
        cpu = {}
        for line in read_text(Path(current) / "cpu.stat").splitlines():
            key, _, value = line.partition(" ")
            try:
                cpu[key] = int(value)
            except ValueError:
                continue
        memory_stat = {}
        for line in read_text(Path(current) / "memory.stat").splitlines():
            key, _, value = line.partition(" ")
            try:
                memory_stat[key] = int(value)
            except ValueError:
                continue
        io_stat = {}
        for line in read_text(Path(current) / "io.stat").splitlines():
            fields = line.split()
            values = {}
            for field in fields[1:]:
                key, _, value = field.partition("=")
                try:
                    values[key] = int(value)
                except ValueError:
                    continue
            io_stat[fields[0]] = values
        result[relative] = {
            "cpu": cpu,
            "memory_current": read_int(Path(current) / "memory.current"),
            "memory_stat": {
                key: memory_stat.get(key, 0) for key in ("anon", "file", "inactive_file", "kernel_stack")
            },
            "io": io_stat,
        }
    return result


def sample():
    return {
        "timestamp": time.time(),
        "cpu": cpu_stat(),
        "memory": meminfo(),
        "pressure": {
            "cpu": psi("/proc/pressure/cpu"),
            "memory": psi("/proc/pressure/memory"),
            "io": psi("/proc/pressure/io"),
        },
        "network": netdev(),
        "processes": processes(),
        "cgroups": cgroups(),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", required=True)
    parser.add_argument("--interval", type=float, default=5.0)
    parser.add_argument("--pidfile", default="")
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    if args.interval <= 0:
        raise SystemExit("interval must be positive")
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    if args.pidfile:
        Path(args.pidfile).write_text(str(os.getpid()))
    stopping = False

    def stop(*_):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    with output.open("a", buffering=1) as stream:
        while not stopping:
            stream.write(json.dumps(sample(), separators=(",", ":")) + "\n")
            if args.once:
                break
            time.sleep(args.interval)
    if args.pidfile:
        Path(args.pidfile).unlink(missing_ok=True)


if __name__ == "__main__":
    main()
