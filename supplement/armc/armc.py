"""Offline ARMC controls. Only local SQLite writes and synthetic side effects."""
from contextlib import contextmanager, closing
from dataclasses import dataclass, asdict
import json
import re
import sqlite3
import time
import uuid

class Hold(ValueError):
    """The observation does not authorize progress."""

@dataclass(frozen=True)
class Route:
    name: str
    repository: str
    operation: str
    workflow: str
    head: str
    tree: str
    artifact: str
    sha256: str
    destination: str
    actor: str
    approval: str
    generation: int
    expires: int

    def identity(self):
        return json.dumps(asdict(self), sort_keys=True, separators=(",", ":"))

def require_route(route, routes, generation, now):
    if type(route) is not Route or type(generation) is not int:
        raise Hold("unknown route")
    for name, value in asdict(route).items():
        if name in {"generation", "expires"}:
            if type(value) is not int or value <= 0:
                raise Hold("invalid generation or expiry")
        elif type(value) is not str or not value or value.strip() != value:
            raise Hold("empty or ambiguous route field")
    if any(not re.fullmatch("[0-9a-f]{%d}" % length, value)
           for length, value in [(40, route.head), (40, route.tree), (64, route.sha256)]):
        raise Hold("invalid fixed identity")
    if (route != routes.get(route.name) or route.generation != generation
            or now >= route.expires):
        raise Hold("route not permitted for this generation")

class LocalClock:
    """OS wall time and monotonic time with a process-local drift check."""
    def __init__(self):
        self.wall = time.time()
        self.elapsed = time.monotonic()

    def __call__(self):
        now = time.time()
        if abs((now - self.wall) - (time.monotonic() - self.elapsed)) > 2:
            raise Hold("clock disagreement")
        return int(now)

class Ledger:
    def __init__(self, path, clock=None, *, guard_path=None, initialize=False):
        from pathlib import Path
        self.path = Path(path).resolve()
        if guard_path is None:
            raise Hold("independent generation record required")
        self.guard_path = Path(guard_path).resolve()
        if self.path == self.guard_path:
            raise Hold("guard and ledger must be separate")
        self.clock = LocalClock() if clock is None else clock
        if initialize:
            pair = uuid.uuid4().hex
            # Exclusive creation. An interrupted bootstrap requires manual recovery.
            for item in (self.path, self.guard_path):
                with item.open("xb"):
                    pass
            with closing(sqlite3.connect(self.guard_path)) as guard, guard:
                guard.execute("CREATE TABLE checkpoint (id INTEGER PRIMARY KEY, epoch INTEGER, pair TEXT)")
                guard.execute("INSERT INTO checkpoint VALUES (1, 0, ?)", (pair,))
            with closing(sqlite3.connect(self.path)) as db, db:
                for statement in (
                    "CREATE TABLE clock (id INTEGER PRIMARY KEY CHECK(id=1), tick INTEGER, epoch INTEGER, pair TEXT)",
                    "CREATE TABLE approval (id TEXT PRIMARY KEY, identity TEXT, expiry INTEGER, state TEXT, op TEXT UNIQUE, changed INTEGER, receipt TEXT)",
                    "CREATE TABLE lease (target TEXT PRIMARY KEY, actor TEXT, generation INTEGER, expiry INTEGER)",
                    "CREATE TABLE target (id TEXT PRIMARY KEY, generation INTEGER, value TEXT)",
                ):
                    db.execute(statement)
                db.execute("INSERT INTO clock VALUES (1, 0, 0, ?)", (pair,))

    @staticmethod
    def connect_existing(path):
        return sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=5, isolation_level=None)

    @contextmanager
    def transaction(self):
        try:
            with closing(self.connect_existing(self.guard_path)) as guard:
                with closing(self.connect_existing(self.path)) as db:
                    guard.execute("PRAGMA synchronous=FULL")
                    db.execute("PRAGMA synchronous=FULL")
                    guard.execute("BEGIN IMMEDIATE")
                    db.execute("BEGIN IMMEDIATE")
                    previous, epoch, pair = db.execute("SELECT tick,epoch,pair FROM clock WHERE id=1").fetchone()
                    if guard.execute("SELECT epoch,pair FROM checkpoint WHERE id=1").fetchone() != (epoch, pair):
                        raise Hold("independent generation disagrees with ledger")
                    try:
                        tick = self.clock()
                    except (OSError, ValueError) as exc:
                        raise Hold("clock unavailable") from exc
                    if type(tick) is not int or tick <= 0 or tick < previous:
                        raise Hold("clock unavailable or reversed")
                    db.execute("UPDATE clock SET tick=?,epoch=? WHERE id=1", (tick, epoch + 1))
                    db.execute("SAVEPOINT operation")
                    refusal = None
                    try:
                        yield db
                    except Hold as exc:
                        db.execute("ROLLBACK TO operation")
                        refusal = exc
                    db.execute("RELEASE operation")
                    guard.execute("UPDATE checkpoint SET epoch=? WHERE id=1", (epoch + 1,))
                    guard.commit()
                    # A crash before this commit leaves a mismatch that requires reconciliation.
                    db.commit()
                    if refusal is not None:
                        raise refusal
        except (sqlite3.Error, OSError, TypeError) as exc:
            raise Hold("generation or ledger unavailable") from exc

    def approve(self, route, routes, generation):
        with self.transaction() as db:
            now, = db.execute("SELECT tick FROM clock").fetchone()
            require_route(route, routes, generation, now)
            try:
                db.execute("INSERT INTO approval VALUES (?,?,?,'approved',NULL,?,NULL)",
                           (route.approval, route.identity(), route.expires, now))
            except sqlite3.IntegrityError as exc:
                raise Hold("approval already registered") from exc

    def state(self, approval):
        with self.transaction() as db:
            row = db.execute("SELECT state, expiry FROM approval WHERE id=?", (approval,)).fetchone()
            now, = db.execute("SELECT tick FROM clock").fetchone()
            if row is None:
                return "unapproved"
            state, expiry = row
            if now >= expiry and state in {"approved", "reserved"}:
                return "expired"
            return state

    def transition(self, route, routes, generation, operation, step, receipt=None):
        transitions = {
            "reserve": ("approved", "reserved"),
            "cancel": ("approved", "cancelled"),
            "consume": ("reserved", "consumed"),
            "uncertain": ("consumed", "external_unknown"),
            "reconcile": ("external_unknown", "reconciled"),
        }
        if type(operation) is not str or not operation or operation.strip() != operation:
            raise Hold("operation identity missing")
        if step not in transitions:
            raise Hold("unknown transition")
        before, after = transitions[step]
        with self.transaction() as db:
            now, = db.execute("SELECT tick FROM clock").fetchone()
            if step in {"reserve", "consume"}:
                require_route(route, routes, generation, now)
            row = db.execute("SELECT identity,state,op FROM approval WHERE id=?",
                             (route.approval,)).fetchone()
            expected_op = None if before == "approved" else operation
            if row != (route.identity(), before, expected_op):
                raise Hold("approval identity, operation or state mismatch")
            if step == "reconcile":
                expected = {"operation": operation, "artifact": route.artifact,
                            "sha256": route.sha256, "destination": route.destination}
                if type(receipt) is not dict or any(receipt.get(k) != v for k, v in expected.items()):
                    raise Hold("external receipt mismatch")
                if receipt.get("result") not in {"applied", "absent_confirmed"}:
                    raise Hold("external result uncertain")
            try:
                db.execute("UPDATE approval SET state=?,op=?,changed=?,receipt=? WHERE id=?",
                           (after, operation, now, json.dumps(receipt) if receipt else None, route.approval))
            except sqlite3.IntegrityError as exc:
                raise Hold("operation already bound") from exc

    def acquire(self, target, actor, ttl, *, renew_generation=None):
        if not target or not actor or type(ttl) is not int or not 1 <= ttl <= 300:
            raise Hold("invalid lease request")
        with self.transaction() as db:
            now, = db.execute("SELECT tick FROM clock").fetchone()
            row = db.execute("SELECT actor,generation,expiry FROM lease WHERE target=?", (target,)).fetchone()
            floor = db.execute("SELECT generation FROM target WHERE id=?", (target,)).fetchone()
            if row and (floor is None or floor[0] != row[1]):
                raise Hold("lease generation differs from target")
            if row and row[2] > now:
                if (actor, renew_generation) != row[:2]:
                    raise Hold("lease held")
                generation = row[1]
            else:
                if renew_generation is not None:
                    raise Hold("lease expired")
                generation = max(row[1] if row else 0, floor[0] if floor else 0) + 1
            db.execute("INSERT OR REPLACE INTO lease VALUES (?,?,?,?)",
                       (target, actor, generation, now + ttl))
            db.execute("""INSERT INTO target VALUES (?, ?, NULL)
                          ON CONFLICT(id) DO UPDATE SET generation=excluded.generation""",
                       (target, generation))
            return generation

    def write_target(self, target, actor, generation, value):
        with self.transaction() as db:
            now, = db.execute("SELECT tick FROM clock").fetchone()
            row = db.execute("SELECT actor,generation,expiry FROM lease WHERE target=?", (target,)).fetchone()
            if not row or row[:2] != (actor, generation) or now >= row[2]:
                raise Hold("obsolete or expired lease")
            changed = db.execute("UPDATE target SET value=? WHERE id=? AND generation=?",
                                 (value, target, generation)).rowcount
            if changed != 1:
                raise Hold("target rejected generation")

def freshness(ledger, receipt, independent_floor, trusted):
    """Only a separately authenticated and current floor supports a decision."""
    if trusted is not True or type(independent_floor) is not int:
        return "HOLD"
    if any(type(value) is not int or value < 1 for value in (ledger, receipt, independent_floor)):
        return "HOLD"
    return "PASS" if ledger == receipt == independent_floor else "HOLD"

def terminal_status(expected, observations):
    """Inputs are exact (run, attempt, job, terminal-state) observations."""
    if not expected or len({item[:3] for item in observations}) != len(observations):
        return "HOLD"
    if {item[:3] for item in observations} != expected:
        return "HOLD"
    return "PASS" if all(item[3] in {"completed", "cancelled", "failed"}
                         for item in observations) else "HOLD"
