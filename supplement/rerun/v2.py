"""Offline fixture for run identity, budget and externally witnessed state."""
from contextlib import contextmanager
from hashlib import sha1, sha256
import json
import sqlite3

from reservations import integer, require, trial_key, valid_jobs


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def digest(value):
    return sha256(value).hexdigest()


def derive(commit, tree, runtime, workflow):
    def oid(kind, content):
        return sha1(f"{kind} {len(content)}\0".encode() + content).hexdigest()
    require(all(type(item) is bytes and item for item in (commit, tree, runtime, workflow)),
            "execution material missing")
    tree_id = oid("tree", tree)
    require(commit.split(b"\n", 1)[0] == f"tree {tree_id}".encode(), "commit does not name the supplied tree")
    return {"commit": oid("commit", commit), "tree": tree_id,
            "runtime_sha256": digest(runtime), "workflow_sha256": digest(workflow)}


@contextmanager
def locked(path):
    db = sqlite3.connect(path, timeout=3, isolation_level=None)
    try:
        db.execute("PRAGMA synchronous=FULL")
        db.execute("BEGIN IMMEDIATE")
        yield db
        db.commit()
    except BaseException:
        db.rollback()
        raise
    finally:
        db.close()


class Witness:
    """Separate simulated custody. Only the trusted operator supplies its path."""
    def __init__(self, path):
        self.path = path
        with locked(path) as db:
            db.execute("CREATE TABLE IF NOT EXISTS history (seq INTEGER PRIMARY KEY, previous TEXT, receipt TEXT, payload BLOB)")

    @staticmethod
    def verify(db):
        previous = ""
        last = None
        for expected, (seq, parent, receipt, payload) in enumerate(
                db.execute("SELECT * FROM history ORDER BY seq"), 1):
            require(seq == expected and parent == previous and
                    receipt == digest(encode([seq, parent, digest(payload)])), "witness history broken")
            previous = receipt
            last = (seq, receipt, payload)
        return last

    def append(self, expected, payload):
        with locked(self.path) as db:
            last = self.verify(db)
            require((last[:2] if last else None) == expected, "witness changed")
            seq, parent = (last[0] + 1, last[1]) if last else (1, "")
            receipt = digest(encode([seq, parent, digest(payload)]))
            db.execute("INSERT INTO history VALUES (?,?,?,?)", (seq, parent, receipt, payload))
            return seq, receipt, payload

    def read(self):
        with locked(self.path) as db:
            return self.verify(db)


class Ledger:
    def __init__(self, path, witness, cap, reserve, clock, grants):
        require(integer(cap, 1) and integer(reserve) and cap > reserve, "invalid budget")
        self.path, self.witness, self.cap, self.reserve, self.clock = path, witness, cap, reserve, clock
        self.grants = json.loads(encode(grants))
        require(path.resolve() != witness.path.resolve(), "witness must be separate")
        with locked(path) as db:
            db.execute("CREATE TABLE IF NOT EXISTS snapshot (id INTEGER PRIMARY KEY CHECK(id=1), seq INTEGER, receipt TEXT, payload BLOB)")
            local = db.execute("SELECT seq,receipt,payload FROM snapshot").fetchone()
            external = witness.read()
            if local is None and external is None:
                payload = encode({"cap": cap, "reserve": reserve, "runs": {}, "spent": [], "meter": None})
                db.execute("INSERT INTO snapshot VALUES (1,?,?,?)", witness.append(None, payload))
            else:
                self.check(local, external)

    def check(self, local, external):
        require(local is not None and local == external, "local snapshot does not match external custody")
        state = json.loads(local[2])
        require((state["cap"], state["reserve"]) == (self.cap, self.reserve), "budget contract changed")
        return state

    @classmethod
    def restore(cls, fresh, witness, cap, reserve, clock, grants, expected_receipt):
        # Authority-backed explicit recovery never modifies the suspect database.
        require(fresh.resolve() != witness.path.resolve(), "restore cannot use witness path")
        fresh.touch(exist_ok=False)
        with locked(fresh) as db:
            latest = witness.read()
            require(latest is not None and latest[:2] == expected_receipt, "external recovery snapshot differs from pinned receipt")
            db.execute("CREATE TABLE snapshot (id INTEGER PRIMARY KEY CHECK(id=1), seq INTEGER, receipt TEXT, payload BLOB)")
            db.execute("INSERT INTO snapshot VALUES (1,?,?,?)", latest)
        return cls(fresh, witness, cap, reserve, clock, grants)

    @contextmanager
    def change(self, write=True):
        with locked(self.path) as db:
            local = db.execute("SELECT seq,receipt,payload FROM snapshot").fetchone()
            state = self.check(local, self.witness.read())
            yield state
            if write:
                updated = self.witness.append(local[:2], encode(state))
                db.execute("UPDATE snapshot SET seq=?,receipt=?,payload=? WHERE id=1", updated)

    def budget(self, state, sample, additional=0):
        if (not isinstance(sample, dict) or not integer(sample.get("used")) or
                type(sample.get("at")) is not int or not 0 <= self.clock() - sample["at"] <= 60):
            return "UNKNOWN"
        prior = state["meter"]
        if prior and (sample["at"] < prior["at"] or sample["used"] < prior["used"]):
            return "UNKNOWN"
        state["meter"] = {"at": sample["at"], "used": sample["used"]}
        total = sum(r["used"] if r["status"] == "TERMINAL" else max(r["maximum"], r["used"])
                    for attempts in state["runs"].values() for r in attempts)
        return "OVER" if sample["used"] + total + self.reserve + additional > self.cap else "OK"

    def reserve_run(self, run, attempt, plan, material, approval, maximum, meter):
        trial_key(run, attempt)
        require(integer(maximum, 1) and valid_jobs(plan.get("jobs")), "invalid reservation plan")
        require(isinstance(approval, dict) and type(approval.get("nonce")) is str and
                self.grants.get(approval["nonce"]) == approval, "approval not issued by fixture authority")
        require(type(approval.get("expires")) is int and self.clock() <= approval["expires"] and
                approval.get("intent") == digest(encode([run, attempt, plan, maximum])) and
                type(approval.get("nonce")) is str and bool(approval["nonce"]), "invalid or stale approval")
        require(plan.get("identity") == derive(*material), "fixed execution differs")
        with self.change() as state:
            history = state["runs"].setdefault(run, [])
            require(attempt == len(history) + 1 and (not history or
                    history[-1]["status"] == "TERMINAL" and history[-1]["outcome"] == "FAIL" and
                    history[-1]["plan"] == plan),
                    "run already reserved or earlier attempt incomplete")
            require(approval["nonce"] not in state["spent"], "approval already used")
            require(self.budget(state, meter, maximum) == "OK", "budget unavailable or exceeded")
            state["spent"].append(approval["nonce"])
            history.append({"plan": plan, "maximum": maximum, "used": 0, "expires": approval["expires"],
                            "status": "RESERVED", "pages": {}, "stops": {}})

    @staticmethod
    def row(state, run, attempt):
        trial_key(run, attempt)
        history = state["runs"].get(run, [])
        require(attempt == len(history), "unknown or late attempt")
        return history[-1]

    def start(self, run, attempt, material, meter):
        with self.change() as state:
            row = self.row(state, run, attempt)
            require(row["status"] == "RESERVED" and self.clock() <= row["expires"] and
                    row["plan"]["identity"] == derive(*material), "start identity or authorization invalid")
            require(self.budget(state, meter) == "OK", "budget unavailable or exceeded")
            row["status"] = "RUNNING"

    def usage(self, run, attempt, used, meter):
        with self.change() as state:
            row = self.row(state, run, attempt)
            require(row["status"] == "RUNNING" and integer(used) and used >= row["used"], "invalid usage")
            row["used"] = used
            result = self.budget(state, meter)
            stop = [(key, len(seq)) for key, seq in state["runs"].items() if seq[-1]["status"] == "RUNNING"
                    and (result != "OK" or seq[-1]["used"] >= seq[-1]["maximum"])]
            return result, stop

    def stop(self, run, attempt, action):
        with self.change() as state:
            row = self.row(state, run, attempt)
            stops = row["stops"]
            required = {"normal_ack": "normal", "force": "normal", "force_ack": "force"}
            require(row["status"] == "RUNNING" and action in {"normal", *required} and action not in stops,
                    "invalid stop event")
            if action in required:
                require(required[action] in stops, "stop has no request")
            if action == "force":
                require(self.clock() - stops["normal"] >= 3, "normal stop grace still active")
            stops[action] = self.clock()

    def ingest(self, run, attempt, page, total, jobs):
        require(integer(page, 1) and integer(total, 1) and page <= total <= 100 and
                isinstance(jobs, list) and bool(jobs), "invalid evidence page")
        with self.change() as state:
            row = self.row(state, run, attempt)
            pages = row["pages"]
            require(row["status"] == "RUNNING" and str(page) not in pages and
                    row.get("total", total) == total, "late, duplicate or conflicting page")
            names = {j["job"] for batch in pages.values() for j in batch}
            for job in jobs:
                require(job.get("run") == run and type(job.get("attempt")) is int and job["attempt"] == attempt
                        and job.get("identity") == row["plan"]["identity"] and
                        job.get("job") in row["plan"]["jobs"] and job["job"] not in names and
                        job.get("outcome") in ("PASS", "FAIL", "CANCELLED") and
                        type(job.get("raw")) is str and bool(job["raw"]) and
                        job.get("sha256") == digest(job["raw"].encode()), "foreign, duplicate or malformed job")
                try:
                    raw = json.loads(job["raw"])
                    canonical = encode(raw).decode() == job["raw"]
                except (ValueError, TypeError):
                    canonical = False
                require(canonical and isinstance(raw, dict) and
                        all(raw.get(field) == job[field] for field in ("run", "attempt", "identity", "job", "outcome")),
                        "job original disagrees with receipt")
                require(type(raw["attempt"]) is int and raw.get("origin") == "EXECUTED",
                        "inherited or unverified job evidence")
                names.add(job["job"])
            row["total"] = total
            pages[str(page)] = jobs

    def finish(self, run, attempt, used, meter):
        with self.change() as state:
            row = self.row(state, run, attempt)
            jobs = [j for batch in row["pages"].values() for j in batch]
            require(row["status"] == "RUNNING" and len(row["pages"]) == row.get("total") and
                    {j["job"] for j in jobs} == set(row["plan"]["jobs"]), "terminal evidence incomplete")
            require(integer(used) and used >= row["used"], "terminal usage missing or decreased")
            row["used"] = used
            require(self.budget(state, meter) != "UNKNOWN", "terminal budget evidence unavailable")
            outcomes = {j["outcome"] for j in jobs}
            row["outcome"] = next(value for value in ("FAIL", "CANCELLED", "PASS") if value in outcomes)
            row["status"] = "TERMINAL"
            return row["outcome"]

    def inspect(self):
        with self.change(write=False) as state:
            return state
