"""Real-user Gateway WebSocket driver for SAW.

The Node driver lives beside the Lab so Forge can run it without installing the
Lab's dataset dependencies. It uses OpenClaw's official Gateway client; the Lab
owns the replay corpus and the driver owns user behavior and measurements.
"""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DRIVER = ROOT / "artillery-engine-openclaw"
API_VERSION = 1


def driver_directory() -> Path:
    if not (DRIVER / "package.json").is_file():
        raise FileNotFoundError(f"SAW user driver is missing at {DRIVER}")
    return DRIVER


def cli_path() -> Path:
    return driver_directory() / "src" / "cli.mjs"


def engine_path() -> Path:
    return driver_directory() / "index.cjs"
