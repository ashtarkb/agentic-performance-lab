#!/usr/bin/env python3
"""Reduce guest_sampler.py JSONL to per-process sizing statistics."""

import argparse
import json
import math
from pathlib import Path

CLK_TCK = 100
try:
    import os

    CLK_TCK = os.sysconf("SC_CLK_TCK")
except (ValueError, OSError, AttributeError):
    pass


def percentile(values, percent):
    values = sorted(values)
    if not values:
        return None
    return values[math.ceil(len(values) * percent / 100) - 1]


def stats(values):
    values = [value for value in values if isinstance(value, (int, float))]
    if not values:
        return {}
    return {
        "p50": percentile(values, 50),
        "p95": percentile(values, 95),
        "max": max(values),
        "mean": sum(values) / len(values),
    }


def load(path):
    rows = []
    with Path(path).open() as stream:
        for line in stream:
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return rows


def summarize(rows):
    if not rows:
        return {"samples": 0, "processes": []}
    rows.sort(key=lambda row: row.get("timestamp", 0))
    duration = max(0.0, rows[-1].get("timestamp", 0) - rows[0].get("timestamp", 0))
    system_cpu = []
    for previous, current in zip(rows, rows[1:]):
        elapsed = current.get("timestamp", 0) - previous.get("timestamp", 0)
        if elapsed <= 0:
            continue
        before = previous.get("cpu", {})
        after = current.get("cpu", {})
        total_before = sum(value for key, value in before.items() if key != "steal")
        total_after = sum(value for key, value in after.items() if key != "steal")
        system_cpu.append((total_after - total_before) / CLK_TCK / elapsed)
    process_series = {}
    for row in rows:
        for name, values in (row.get("processes") or {}).items():
            process_series.setdefault(name, []).append((row.get("timestamp", 0), values))
    processes = []
    for name, samples in process_series.items():
        samples.sort()
        cpu_rates = []
        read_rates = []
        write_rates = []
        for (before_time, before), (after_time, after) in zip(samples, samples[1:]):
            elapsed = after_time - before_time
            if elapsed <= 0:
                continue
            cpu_rates.append(
                max(0, after.get("cpu_ticks", 0) - before.get("cpu_ticks", 0)) / CLK_TCK / elapsed
            )
            read_rates.append(
                max(0, after.get("read_bytes", 0) - before.get("read_bytes", 0)) / elapsed
            )
            write_rates.append(
                max(0, after.get("write_bytes", 0) - before.get("write_bytes", 0)) / elapsed
            )
        processes.append(
            {
                "name": name,
                "samples": len(samples),
                "cpu_cores": stats(cpu_rates),
                "rss_bytes": stats([values.get("rss_bytes", 0) for _, values in samples]),
                "read_bytes_per_second": stats(read_rates),
                "write_bytes_per_second": stats(write_rates),
            }
        )
    processes.sort(key=lambda item: item["cpu_cores"].get("p95", 0), reverse=True)
    memory_available = [row.get("memory", {}).get("MemAvailable", 0) for row in rows]
    cpu_pressure = [
        row.get("pressure", {}).get("cpu", {}).get("some", {}).get("avg10", 0)
        for row in rows
    ]
    io_pressure = [
        row.get("pressure", {}).get("io", {}).get("some", {}).get("avg10", 0)
        for row in rows
    ]
    return {
        "samples": len(rows),
        "duration_seconds": duration,
        "system": {
            "cpu_cores": stats(system_cpu),
            "memory_available_bytes_min": min(memory_available) if memory_available else None,
            "cpu_pressure_some_avg10": stats(cpu_pressure),
            "io_pressure_some_avg10": stats(io_pressure),
        },
        "processes": processes,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    result = summarize(load(args.input))
    Path(args.output).write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")


if __name__ == "__main__":
    main()
