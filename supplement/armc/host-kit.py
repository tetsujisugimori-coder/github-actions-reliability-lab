"""Read-only host inventory and JSON relay for an isolated coordinator over existing SSH.

The coordinator accepts only the built-in synthetic target. No remote service actions.
"""
import argparse
import json
import platform
from pathlib import Path
import sys
import time

from armc import Hold, Ledger

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("inventory", "initialize", "coordinator", "request"))
    parser.add_argument("--db", type=Path)
    parser.add_argument("--actor", choices=("cloud", "galleria", "linux"))
    parser.add_argument("--action", choices=("acquire", "renew", "write"))
    parser.add_argument("--generation", type=int)
    args = parser.parse_args()
    if args.mode == "inventory":
        print(json.dumps({"host": platform.node(), "os": platform.platform(),
                          "python": platform.python_version(), "utc_seconds": int(time.time())}))
        return
    if args.mode == "request":
        print(json.dumps({"actor": args.actor, "action": args.action,
                          "generation": args.generation}))
        return
    if args.db is None or not args.db.is_absolute() or args.db.is_symlink():
        parser.error("an absolute path to a disposable test DB is required")
    if args.db.name != "armc-host-synthetic.sqlite":
        parser.error("use the dedicated armc-host-synthetic.sqlite filename")
    guard = args.db.with_suffix(".guard.sqlite")
    if args.mode == "initialize":
        Ledger(args.db, guard_path=guard, initialize=True)
        return
    raw = sys.stdin.readline(4097)
    try:
        if len(raw) > 4096:
            raise Hold("input too large")
        request = json.loads(raw)
        actor = request["actor"]
        if actor not in ("cloud", "galleria", "linux"):
            raise Hold("unknown synthetic actor")
        ledger = Ledger(args.db, guard_path=guard)
        operation = request["action"]
        generation = request["generation"]
        if operation == "acquire":
            result = ledger.acquire("synthetic", actor, 20)
        elif operation == "renew" and type(generation) is int:
            result = ledger.acquire("synthetic", actor, 20, renew_generation=generation)
        elif operation == "write" and type(generation) is int:
            ledger.write_target("synthetic", actor, generation, "synthetic update")
            result = generation
        else:
            raise Hold("invalid action or missing generation")
        print(json.dumps({"result": "ALLOWED", "generation": result}))
    except (Hold, KeyError, TypeError, ValueError) as exc:
        print(json.dumps({"result": "HOLD", "reason": str(exc)}))

if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    main()
