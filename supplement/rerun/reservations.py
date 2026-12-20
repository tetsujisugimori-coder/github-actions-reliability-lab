"""Local synthetic run ledger. No network or process execution."""
from contextlib import contextmanager
import hashlib
import json
import re
import sqlite3


class Blocked(ValueError):
    """A request did not satisfy a transition or safety condition."""


SCHEMA = """
CREATE TABLE IF NOT EXISTS budget (id INTEGER PRIMARY KEY CHECK(id=1), cap INTEGER, reserve INTEGER);
CREATE TABLE IF NOT EXISTS attempts (
  experiment TEXT, attempt INTEGER, plan TEXT,
  maximum INTEGER, used INTEGER, state TEXT, outcome TEXT, evidence BLOB, sha256 TEXT,
  PRIMARY KEY(experiment, attempt)
);
"""


def require(condition, message):
    if not condition:
        raise Blocked(message)


def integer(value, minimum=0):
    return type(value) is int and minimum <= value <= 1_000_000


def trial_key(key, attempt):
    require(type(key) is str and re.fullmatch(r"[A-Za-z0-9._-]{1,100}", key) and
            integer(attempt, 1), "invalid attempt identity")


def valid_jobs(jobs):
    return type(jobs) is list and bool(jobs) and all(type(job) is str and job.strip() for job in jobs) and (
        len(jobs) == len(set(jobs)))


def validated_plan(plan, checkout):
    expected = {"commit": 40, "tree": 40, "runtime_sha256": 64, "workflow_sha256": 64}
    require(all(type(plan.get(k)) is str and re.fullmatch(f"[a-f0-9]{{{n}}}", plan[k]) and
                checkout.get(k) == plan[k] for k, n in expected.items()), "fixed identity mismatch")
    require(valid_jobs(plan.get("jobs")), "planned jobs invalid")
    return json.dumps({k: plan[k] for k in (*expected, "jobs")}, sort_keys=True, separators=(",", ":"))


def verify_evidence(row):
    if row["state"] == "TERMINAL":
        require(type(row["evidence"]) is bytes and hashlib.sha256(row["evidence"]).hexdigest() ==
                row["sha256"], "saved terminal evidence mismatch")


class Ledger:
    def __init__(self, filename, cap, reserve):
        require(integer(cap, 1) and integer(reserve) and reserve < cap, "invalid budget")
        self.filename = filename
        with self.transaction() as db:
            for statement in SCHEMA.strip().split(";"):
                if statement.strip():
                    db.execute(statement)
            db.execute("INSERT OR IGNORE INTO budget VALUES (1, ?, ?)", (cap, reserve))
            require(tuple(db.execute("SELECT cap,reserve FROM budget WHERE id=1").fetchone()) ==
                    (cap, reserve), "saved budget differs")

    @contextmanager
    def transaction(self):
        db = sqlite3.connect(self.filename, timeout=5, isolation_level=None)
        db.row_factory = sqlite3.Row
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

    def reserve(self, key, attempt, plan, checkout, maximum):
        trial_key(key, attempt)
        require(integer(maximum, 1), "invalid reservation")
        snapshot = validated_plan(plan, checkout)
        with self.transaction() as db:
            history = db.execute("SELECT * FROM attempts WHERE experiment=? ORDER BY attempt",
                                 (key,)).fetchall()
            if history:
                for row in history:
                    verify_evidence(row)
                prior = history[-1]
                require(prior["state"] == "TERMINAL" and prior["outcome"] == "FAIL"
                        and attempt == prior["attempt"] + 1 and prior["plan"] == snapshot,
                        "duplicate, unresolved or changed retry")
            else:
                require(attempt == 1, "first attempt is missing")
            self.guard_budget(db, maximum)
            db.execute("""INSERT INTO attempts (experiment,attempt,plan,maximum,state)
                          VALUES (?,?,?,?,'RESERVED')""", (key, attempt, snapshot, maximum))

    @staticmethod
    def guard_budget(db, additional=0):
        cap, reserve = db.execute("SELECT cap,reserve FROM budget WHERE id=1").fetchone()
        committed, = db.execute("""SELECT coalesce(sum(
            CASE WHEN state='TERMINAL' THEN used ELSE max(maximum, coalesce(used,0)) END),0) FROM attempts""").fetchone()
        require(committed + additional + reserve <= cap, "budget limit")

    def transition(self, key, attempt, change, checkout=None):
        trial_key(key, attempt)
        source, destination = {
            "started": ("RESERVED", "RUNNING"),
            "request_stop": ("RUNNING", "STOP_REQUESTED"),
            "ack_stop": ("STOP_REQUESTED", "STOP_ACKNOWLEDGED"),
        }[change]
        with self.transaction() as db:
            if change == "started":
                row = db.execute("SELECT plan FROM attempts WHERE experiment=? AND attempt=?",
                                 (key, attempt)).fetchone()
                require(row is not None and isinstance(checkout, dict), "checkout evidence required")
                validated_plan(json.loads(row["plan"]), checkout)
                self.guard_budget(db)
                for earlier in db.execute("SELECT * FROM attempts WHERE experiment=? AND attempt < ?",
                                          (key, attempt)):
                    verify_evidence(earlier)
            updated = db.execute("UPDATE attempts SET state=? WHERE experiment=? AND attempt=? AND state=?",
                                 (destination, key, attempt, source))
            require(updated.rowcount == 1, "invalid transition")

    def record_usage(self, key, attempt, used):
        trial_key(key, attempt)
        require(integer(used), "invalid usage")
        with self.transaction() as db:
            row = db.execute("SELECT * FROM attempts WHERE experiment=? AND attempt=?", (key, attempt)).fetchone()
            require(row is not None and row["state"] in ("RUNNING", "STOP_REQUESTED", "STOP_ACKNOWLEDGED")
                    and used >= (row["used"] or 0), "invalid or decreasing usage")
            db.execute("UPDATE attempts SET used=? WHERE experiment=? AND attempt=?", (used, key, attempt))
            return "STOP_RECOMMENDED" if used >= row["maximum"] else "CONTINUE"

    def finish(self, key, attempt, jobs, used, evidence):
        trial_key(key, attempt)
        require(integer(used) and type(evidence) is bytes and 0 < len(evidence) <= 1_048_576, "invalid evidence")
        require(type(jobs) is dict and jobs and all(result in ("PASS", "FAIL", "CANCELLED") for result in jobs.values()),
                "jobs are not all terminal")
        with self.transaction() as db:
            row = db.execute("SELECT * FROM attempts WHERE experiment=? AND attempt=?", (key, attempt)).fetchone()
            require(row is not None and row["state"] in ("RUNNING", "STOP_REQUESTED", "STOP_ACKNOWLEDGED"),
                    "end not attributable to an active run")
            require(set(jobs) == set(json.loads(row["plan"])["jobs"]), "job inventory mismatch")
            require(used >= (row["used"] or 0), "terminal usage precedes last observed usage")
            outcomes = set(jobs.values())
            verdict = "FAIL" if "FAIL" in outcomes else "CANCELLED" if "CANCELLED" in outcomes else "PASS"
            db.execute("""UPDATE attempts SET state='TERMINAL',outcome=?,used=?,evidence=?,sha256=?
                          WHERE experiment=? AND attempt=?""",
                       (verdict, used, evidence, hashlib.sha256(evidence).hexdigest(), key, attempt))

    def inspect(self, key):
        with self.transaction() as db:
            rows = db.execute("SELECT * FROM attempts WHERE experiment=? ORDER BY attempt", (key,)).fetchall()
            for row in rows:
                verify_evidence(row)
            return [dict(row) for row in rows]
