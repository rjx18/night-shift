#!/usr/bin/env python3
"""Exit with one line per problem when this computer is under sustained pressure, or a message to the
director is stuck in the Telegram bridge. The director keeps it running in the background.

  watch.py [--once] [--queue PATH]
Limits can be changed with environment variables: RAM_GB, DISK_GB, GPU_FREE_MB, TEMP_C, MEM_PSI, IO_PSI.
A reading this computer cannot give (no NVIDIA card, no sensors, no pressure files) is skipped.
"""
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time

STEP = float(os.environ.get("STEP", 20))
NEED = int(os.environ.get("NEED", 4))
LIMITS = dict(ram_gb=4, disk_gb=15, gpu_free_mb=350, temp_c=97, mem_psi=10, io_psi=40)
for key in LIMITS:
    LIMITS[key] = float(os.environ.get(key.upper(), LIMITS[key]))
QUEUE = sys.argv[sys.argv.index("--queue") + 1] if "--queue" in sys.argv else None
seen = {}


def output(*command):
    try:
        return subprocess.run(command, capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def read(path):
    try:
        with open(path, encoding="utf-8") as handle:
            return handle.read()
    except OSError:
        return ""


def sample():
    now = {"disk_gb": shutil.disk_usage(os.path.expanduser("~")).free / 2**30}
    memory = re.search(r"MemAvailable:\s+(\d+)", read("/proc/meminfo"))
    if memory:
        now["ram_gb"] = int(memory[1]) / 2**20
    for key, name in (("mem_psi", "memory"), ("io_psi", "io")):
        pressure = re.search(r"some .*?avg60=([\d.]+)", read("/proc/pressure/" + name))
        if pressure:
            now[key] = float(pressure[1])
    card = re.findall(r"\d+", output("nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"))
    if card:
        now["gpu_free_mb"] = int(card[0])
    heat = re.search(r"Package id 0:\s+\+([\d.]+)", output("sensors"))
    if heat:
        now["temp_c"] = float(heat[1])
    bad = {}
    for key, value in now.items():
        low = key in ("ram_gb", "disk_gb", "gpu_free_mb")
        if (value < LIMITS[key]) if low else (value >= LIMITS[key]):
            bad[key] = f"{key} {'low' if low else 'high'}: {value:.0f}"
    return now, bad


def stuck():
    """Messages to the director that have stayed undelivered for four minutes."""
    if not QUEUE or not os.path.exists(QUEUE):
        return []
    db = sqlite3.connect(f"file:{QUEUE}?mode=ro", uri=True, timeout=5)
    try:
        rows = db.execute("SELECT id FROM jobs WHERE kind='reply' AND status!='done'").fetchall()
    finally:
        db.close()
    now = time.time()
    for job, in rows:
        seen.setdefault(job, now)
    return [f"a message to the director is stuck in the bridge: job {job}" for job, in rows if now - seen[job] >= 240]


count = {}
while True:
    try:
        readings, bad = sample()
        late = stuck()
    except Exception as error:
        readings, bad, late = {}, {"watch": f"the watch itself is failing: {type(error).__name__}"}, []
    count = {key: count.get(key, 0) + 1 for key in bad}
    hit = [bad[key] for key in bad if count[key] >= NEED or "--once" in sys.argv] + late
    if hit or "--once" in sys.argv:
        print("\n".join(hit) or "ok")
        print({key: round(value, 1) for key, value in readings.items()})
        sys.exit(1 if hit else 0)
    time.sleep(STEP)
