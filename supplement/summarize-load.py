#!/usr/bin/env python3
"""Aggregate fixed R4-F output. Retain outliers and surface missing observations."""
import argparse
import json
import statistics
from collections import Counter
from pathlib import Path

METRICS = [
    "durationMs", "stopDriverMs", "receiptLowerMs", "receiptUpperMs",
    "stopHandlerMs", "activeGenerationPeriodMs", "directGenerationIntervalMs",
    "timerDelayMs", "cpuMs", "rssPeakMiB", "bytes", "traceBytes",
]

def quantile(items, fraction):
    point = (len(items) - 1) * fraction
    lower = int(point)
    return items[lower] + (items[min(lower + 1, len(items) - 1)] - items[lower]) * (point - lower)

def describe(values):
    observed = sorted(v for v in values if v is not None)
    if not observed:
        return {"n": 0, "missing": len(values)}
    q1, q3 = [quantile(observed, f) for f in (.25, .75)]
    return {
        "n": len(observed), "missing": len(values) - len(observed),
        "median": statistics.median(observed), "q1": q1, "q3": q3, "iqr": q3 - q1,
        "min": observed[0], "max": observed[-1], "p90": quantile(observed, .9),
        "p95": quantile(observed, .95),
    }

def read(path):
    return json.loads(path.read_text())

def trial_values(result):
    m = result["metrics"]
    receipt = m.get("requestToReceptionMs") or [None, None]
    lower, upper = receipt if receipt[1] is None or receipt[1] >= receipt[0] else [None, None]
    return {
        **m,
        "stopDriverMs": next((d["durationMs"] for d in m["durations"] if d["control"] == "stop"), None),
        "receiptLowerMs": lower, "receiptUpperMs": upper,
        "directGenerationIntervalMs": statistics.median(m["directGenerationIntervalsMs"])
            if m["directGenerationIntervalsMs"] else None,
        "timerDelayMs": statistics.median(m["timerDelayMs"]) if m.get("timerDelayMs") else None,
    }

def summarize(path):
    plan = read(path / "load-plan.json")
    totals = {}
    raw = {}
    result_ids = {p.name.removesuffix(".result.json") for p in path.glob("*.result.json")}
    expected_ids = {item["id"] for item in plan["plans"]}
    if not result_ids <= expected_ids or len(expected_ids) != len(plan["plans"]):
        raise ValueError("Unexpected or duplicated trial identity")
    for stimulus in ("normal", "extra"):
        for mode in ("off", "minimal", "full"):
            trials = [item for item in plan["plans"] if item["benchmark"] == stimulus and item["mode"] == mode]
            results = [read(path / (item["id"] + ".result.json"))
                       for item in trials if item["id"] in result_ids]
            if any(item["plan"]["mode"] != mode or item["plan"]["benchmark"] != stimulus for item in results):
                raise ValueError("Trial crossed strata")
            observed = [trial_values(item) for item in results]
            raw[stimulus, mode] = {r["plan"]["block"]: trial_values(r) for r in results}
            common = Counter(item["external"] for item in results)
            target = Counter(item["assessment"]["status"] for item in results)
            totals[stimulus + "/" + mode] = {
                "planned": len(trials), "recorded": len(results), "missingTrials": len(trials) - len(results),
                "interrupted": sum(bool(r.get("error")) for r in results),
                "commonEndpoint": dict(common), "eventVerdict": dict(target),
                "commonFalsePass": common["PASS"] if stimulus == "extra" else 0,
                "commonFalseFail": common["FAIL"] if stimulus == "normal" else 0,
                "commonUnknown": common["UNKNOWN"],
                "eventFalsePass": target["PASS"] if stimulus == "extra" else 0,
                "eventFalseFail": target["FAIL"] if stimulus == "normal" else 0,
                "eventUnknown": target["UNKNOWN"],
                "detected": common["FAIL"] if stimulus == "extra" else None,
                "hostEvidence": sum(r["metrics"]["hostCheckpoints"] == 7 for r in results),
                "browserEvidence": None if mode == "off" else sum(
                    r["metrics"]["browserEvidenceComplete"] is True for r in results),
                "metrics": {name: describe([s.get(name) for s in observed]
                    + [None] * (len(trials) - len(results))) for name in METRICS},
            }
    contrasts = {}
    for stimulus in ("normal", "extra"):
        reference = raw[stimulus, "off"]
        for mode in ("minimal", "full"):
            active = raw[stimulus, mode]
            def combine(name, ratio=False):
                pairs = [(active[b].get(name), reference[b].get(name))
                         for b in sorted(set(active) | set(reference)) if b in active and b in reference]
                return describe([None if a is None or h is None or (ratio and not h) else
                                 a / h if ratio else a - h for a, h in pairs])
            contrasts[stimulus + "/" + mode] = {
                "pairedDifference": {name: combine(name) for name in METRICS},
                "pairedLogRatio": combine("bytes", ratio=True),
            }
    return {"environment": read(path / "environment.json"), "suite": read(path / "suite.json"),
            "strata": totals, "versusOff": contrasts}

if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("chromium", type=Path)
    cli.add_argument("webkit", type=Path)
    cli.add_argument("output", type=Path)
    args = cli.parse_args()
    with args.output.open("x") as file:
        json.dump({"chromium": summarize(args.chromium), "webkit": summarize(args.webkit)}, file, indent=2)
        file.write("\n")
