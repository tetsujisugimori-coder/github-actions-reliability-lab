"""Offline publication contract. All effects are rows in a synthetic SQLite ledger."""
from hashlib import sha256
import json
import re
import sqlite3
from contextlib import contextmanager


class Held(ValueError):
    pass


def need(ok, reason):
    if not ok:
        raise Held(reason)


def hex_id(value, length):
    return type(value) is str and re.fullmatch(fr"[a-f0-9]{{{length}}}", value)


def snapshot(value):
    return json.loads(json.dumps(value, allow_nan=False))


class Gate:
    def __init__(self, path, approvals, clock):
        self.path, self.approvals, self.clock = path, snapshot(approvals), clock
        with self.tx() as db:
            db.execute("CREATE TABLE IF NOT EXISTS authorization (nonce TEXT PRIMARY KEY)")
            db.execute("CREATE TABLE IF NOT EXISTS release (target TEXT, revision TEXT, state TEXT, "
                       "PRIMARY KEY(target,revision))")
            db.execute("CREATE TABLE IF NOT EXISTS current (target TEXT PRIMARY KEY, revision TEXT)")
            db.execute("CREATE TABLE IF NOT EXISTS published (target TEXT, asset TEXT, provenance TEXT, PRIMARY KEY(target,asset))")

    @contextmanager
    def tx(self):
        db = sqlite3.connect(self.path, timeout=3, isolation_level=None)
        try:
            db.execute("PRAGMA synchronous=FULL")
            db.execute("BEGIN IMMEDIATE")
            yield db
            db.commit()
        finally:
            db.close()

    def consume(self, db, nonce, phase, scope):
        grant = self.approvals.get(nonce)
        need(isinstance(grant, dict) and grant.get("phase") == phase and grant.get("scope") == scope
             and type(grant.get("expires")) is int and self.clock() <= grant["expires"],
             "missing, stale or differently scoped approval")
        changed = db.execute("INSERT OR IGNORE INTO authorization VALUES (?)", (nonce,)).rowcount
        need(changed == 1, "approval already consumed")

    @staticmethod
    def identity(scope, fields):
        need(type(scope.get("target")) is str and scope["target"].strip()
             and all(hex_id(scope.get(key), 40) for key in fields), "target or Git identity unknown")

    def integrate(self, nonce, scope, observed):
        self.identity(scope, ("base", "candidate", "tree"))
        need(isinstance(observed, dict) and all(scope[k] == observed.get(k)
             for k in ("target", "base", "candidate", "tree")) and hex_id(observed.get("merge"), 40),
             "integration evidence unknown or mismatched")
        need(observed.get("routes") == "INDEPENDENT", "integration may trigger CI or publication")
        state = {"merge": observed["merge"], "tree": scope["tree"], "pending": None, "ci": None}
        with self.tx() as db:
            current = db.execute("SELECT revision FROM current WHERE target=?", (scope["target"],)).fetchone()
            need(current is None or current[0] == scope["base"], "integration base is stale")
            self.consume(db, nonce, "integrate", scope)
            updated = db.execute("INSERT OR IGNORE INTO release VALUES (?,?,?)",
                                 (scope["target"], state["merge"], json.dumps(state))).rowcount
            need(updated == 1, "merge already registered")
            db.execute("INSERT OR REPLACE INTO current VALUES (?,?)", (scope["target"], state["merge"]))

    @staticmethod
    def current(db, scope, observed):
        need(isinstance(observed, dict) and all(observed.get(k) == scope[k] for k in ("target", "merge", "tree")),
             "current merge or tree unverified")
        current = db.execute("SELECT revision FROM current WHERE target=?", (scope["target"],)).fetchone()
        need(current == (scope["merge"],), "revision superseded")
        row = db.execute("SELECT state FROM release WHERE target=? AND revision=?",
                         (scope["target"], scope["merge"])).fetchone()
        need(row is not None, "no recorded integration")
        state = json.loads(row[0])
        need(state["tree"] == scope["tree"], "integrated tree mismatch")
        return state

    def authorize_ci(self, nonce, scope, observed):
        self.identity(scope, ("merge", "tree"))
        need(isinstance(observed, dict) and observed.get("routes") == "INDEPENDENT"
             and type(scope.get("run")) is str and scope["run"].strip()
             and type(scope.get("attempt")) is int and scope["attempt"] > 0, "CI scope or routes unknown")
        with self.tx() as db:
            state = self.current(db, scope, observed)
            need(state["pending"] is None and state["ci"] is None, "CI already authorized")
            self.consume(db, nonce, "ci", scope)
            state["pending"] = {k: scope[k] for k in ("run", "attempt")}
            self.save(db, scope, state)

    @staticmethod
    def save(db, scope, state):
        db.execute("UPDATE release SET state=? WHERE target=? AND revision=?",
                   (json.dumps(state), scope["target"], scope["merge"]))

    def verify_ci(self, scope, observed):
        self.identity(scope, ("merge", "tree"))
        need(isinstance(observed, dict) and observed.get("result") in ("PASS", "FAIL", "CANCELLED") and observed.get("complete") is True
             and scope.get("run") == observed.get("run") and type(scope.get("run")) is str and scope["run"].strip()
             and type(scope.get("attempt")) is int and type(observed.get("attempt")) is int
             and observed["attempt"] == scope["attempt"] > 0
             and (observed["result"] != "PASS" or hex_id(observed.get("artifact"), 64)), "CI proof incomplete or foreign")
        with self.tx() as db:
            state = self.current(db, scope, observed)
            need(state["ci"] is None and state["pending"] == {k: scope[k] for k in ("run", "attempt")},
                 "CI attempt was not independently authorized or is already recorded")
            state["ci"] = {"run": scope["run"], "attempt": scope["attempt"], "artifact": observed.get("artifact"),
                           "result": observed["result"]}
            self.save(db, scope, state)

    def publish(self, nonce, scope, observed, artifact):
        self.identity(scope, ("merge", "tree"))
        need(isinstance(observed, dict) and observed.get("routes") == "INDEPENDENT", "publication route unknown")
        need(type(artifact) is bytes and bool(artifact) and sha256(artifact).hexdigest() == scope.get("artifact"),
             "actual artifact differs")
        with self.tx() as db:
            state = self.current(db, scope, observed)
            need(state["ci"] is not None and state["ci"]["result"] == "PASS" and all(scope.get(k) == state["ci"][k]
                 for k in ("run", "attempt", "artifact")) and type(scope.get("attempt")) is int,
                 "CI approval or artifact evidence missing")
            self.consume(db, nonce, "publish", scope)
            updated = db.execute("INSERT OR IGNORE INTO published VALUES (?,?,?)",
                                 (scope["target"], scope["artifact"], json.dumps({**scope, "approval": nonce}))).rowcount
            need(updated == 1, "artifact already published to this target")
