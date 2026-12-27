"""Protect the live-data writers' trade history and collecting cooldowns.

Keep while a stale publication could erase signals. Review 2027-03-20 and
retire when the storage layer enforces the same checks for all writers.
"""
import json
import subprocess
import sys
from datetime import datetime


def read(revision, path):
    return json.loads(subprocess.check_output(["git", "show", f"{revision}:{path}"]))


def timestamp(record):
    value = datetime.fromisoformat(record["at"].replace("Z", "+00:00"))
    if value.tzinfo is None:
        raise ValueError("Missing cooldown timezone")
    return value


def history(revision):
    trades = read(revision, "data/cache/trade-logs.json")
    if trades != read(revision, "web/public/api/trade-logs.json"):
        raise ValueError("Public and cached trade logs disagree")
    rows = trades["rows"]
    slots = {row["slotId"] for row in rows}
    if not slots or not all(slots) or len(slots) != len(rows):
        raise ValueError("Empty trade log or missing/duplicate trade identifiers")
    state = read(revision, "data/cache/web-notification-state.json")
    last = state.get("collectingLastBuy")
    if not last or not state.get("collecting", {}).get("sentKeys"):
        raise ValueError("Missing collecting history")
    for record in last.values():
        timestamp(record)
    return slots, last


def validate(previous, candidate):
    slots, last = previous
    new_slots, new_last = candidate
    if not slots <= new_slots:
        raise ValueError("Publication would drop existing trades")
    for key, record in last.items():
        if key not in new_last or timestamp(new_last[key]) < timestamp(record):
            raise ValueError("Publication would roll back a collecting cooldown")
        if record.get("price") is not None and (
            new_last[key].get("price") is None
            or (timestamp(new_last[key]) == timestamp(record) and new_last[key]["price"] != record["price"])
        ):
            raise ValueError("Publication would lose or rewrite a collecting reference price")


if __name__ == "__main__":
    previous = history(sys.argv[1])
    if len(sys.argv) == 3:
        validate(previous, history(sys.argv[2]))
