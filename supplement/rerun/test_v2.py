import hashlib
import multiprocessing
from pathlib import Path
import sqlite3
import tempfile
import unittest

from reservations import Blocked
from v2 import Ledger, Witness, derive, digest, encode

TREE = b"100644 fixture\0" + b"a" * 20
OID = hashlib.sha1(f"tree {len(TREE)}\0".encode() + TREE).hexdigest().encode()
MATERIAL = (b"tree " + OID + b"\n\nfixture\n", TREE, b"runtime bytes", b"workflow bytes")
PLAN = {"identity": derive(*MATERIAL), "jobs": ["build", "test"]}
METER = {"used": 0, "at": 100}
PLAN2 = {**PLAN, "jobs": ["build"]}


def approval(run, attempt, plan=PLAN, maximum=15, nonce=None, expires=200):
    return {"nonce": nonce or f"{run}:{attempt}", "intent": digest(encode([run, attempt, plan, maximum])),
            "expires": expires}


def job(run="r", attempt=1, name="build", outcome="FAIL", origin="EXECUTED"):
    fields = {"run": run, "attempt": attempt, "identity": PLAN["identity"], "job": name, "outcome": outcome}
    raw = encode({**fields, "origin": origin, "output": "synthetic original"}).decode()
    return {**fields, "raw": raw, "sha256": digest(raw.encode())}


def crash_inside(path, ready):
    with sqlite3.connect(path) as db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("DELETE FROM snapshot")
        ready.set()
        multiprocessing.Event().wait()


class Cases(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = self.folder / "ledger.db"
        self.witness = Witness(self.folder / "receipt.db")
        self.now = 100
        self.grants = {x["nonce"]: x for x in (approval("r", 1), approval("r", 2),
                       approval("peer", 1), approval("other", 1, nonce="independent"))}
        self.ledger = self.open()

    def open(self):
        return Ledger(self.path, self.witness, 45, 5, lambda: self.now, self.grants)

    def reserve(self, run="r", attempt=1, meter=METER):
        self.ledger.reserve_run(run, attempt, PLAN, MATERIAL, approval(run, attempt), 15, meter)

    def start(self):
        self.reserve()
        self.ledger.start("r", 1, MATERIAL, METER)

    def finish_failed(self):
        self.start()
        self.ledger.ingest("r", 1, 2, 2, [job(name="test", outcome="PASS")])
        with self.assertRaises(Blocked):
            self.ledger.finish("r", 1, 3, METER)
        self.ledger.ingest("r", 1, 1, 2, [job()])
        self.assertEqual("FAIL", self.ledger.finish("r", 1, 4, METER))

    def test_foreign_relabelled_rehashed_original_and_inherited_refused(self):
        self.start()
        for row in ({**job("old"), "run": "r"}, job(origin="INHERITED"), job(attempt=2)):
            with self.subTest(row=row), self.assertRaises(Blocked):
                self.ledger.ingest("r", 1, 1, 1, [row])

    def test_pages_duplicate_late_and_old_original_preserved(self):
        self.finish_failed()
        self.reserve(attempt=2)
        with self.assertRaises(Blocked):
            self.ledger.ingest("r", 1, 1, 2, [job()])
        old = self.open().inspect()["runs"]["r"][0]
        self.assertEqual(old["pages"]["1"], [job()])
        self.assertEqual(old["outcome"], "FAIL")

    def test_duplicate_job_and_conflicting_total_are_atomic(self):
        self.start()
        self.ledger.ingest("r", 1, 2, 2, [job()])
        for page, total, row in ((2, 2, job(name="test")), (1, 2, job()), (1, 3, job(name="test"))):
            with self.assertRaises(Blocked):
                self.ledger.ingest("r", 1, page, total, [row])
        self.assertEqual(set(self.ledger.inspect()["runs"]["r"][0]["pages"]), {"2"})

    def test_unknown_stale_budget_and_peers(self):
        for meter in (None, {"used": 1, "at": 39}, {"used": 0, "at": 101}):
            with self.assertRaises(Blocked):
                self.reserve(meter=meter)
        self.start()
        self.reserve("peer")
        self.ledger.start("peer", 1, MATERIAL, METER)
        self.assertEqual(self.ledger.usage("r", 1, 27, METER), ("OVER", [("peer", 1), ("r", 1)]))
        self.assertEqual(self.ledger.usage("r", 1, 27, None)[0], "UNKNOWN")

    def test_separate_stop_receipts_and_no_relaunch(self):
        self.start()
        self.ledger.stop("r", 1, "normal")
        self.ledger.stop("r", 1, "normal_ack")
        with self.assertRaises(Blocked):
            self.ledger.stop("r", 1, "force")
        self.now += 3
        self.ledger.stop("r", 1, "force")
        self.ledger.stop("r", 1, "force_ack")
        for call in (lambda: self.reserve(attempt=2), lambda: self.ledger.finish("r", 1, 4, METER)):
            with self.assertRaises(Blocked):
                call()

    def test_nonce_and_actual_content(self):
        self.reserve()
        with self.assertRaises(Blocked):
            self.ledger.reserve_run("other", 1, PLAN, MATERIAL, approval("r",1), 15, METER)
        with self.assertRaises(Blocked):
            self.ledger.start("r", 1, (*MATERIAL[:2], b"fake", MATERIAL[3]), METER)
        self.now = 201
        with self.assertRaises(Blocked):
            self.ledger.start("r", 1, MATERIAL, {"used": 0, "at": self.now})

    def test_external_receipt_detects_rollback_and_fresh_restore(self):
        previous = self.path.read_bytes()
        self.finish_failed()
        self.path.write_bytes(previous)
        with self.assertRaises(Blocked):
            self.open()
        recovered = Ledger.restore(self.folder / "restored.db", self.witness, 45, 5, lambda: self.now,
                                   self.grants, self.witness.read()[:2])
        self.assertEqual(recovered.inspect()["runs"]["r"][0]["pages"]["1"], [job()])

    def test_missing_external_history_detected(self):
        self.start()
        with sqlite3.connect(self.witness.path) as db:
            db.execute("DELETE FROM history WHERE seq=2")
        with self.assertRaises(Blocked):
            self.open()

    def test_force_death_inside_sqlite_transaction(self):
        self.reserve()
        ready = multiprocessing.Event()
        worker = multiprocessing.Process(target=crash_inside, args=(self.path, ready))
        worker.start()
        try:
            self.assertTrue(ready.wait(3))
        finally:
            worker.kill()
            worker.join(3)
        self.assertEqual(self.open().inspect()["runs"]["r"][0]["status"], "RESERVED")

    def test_operator_pinned_receipt_rejects_stale_recovery(self):
        earlier = self.witness.read()[:2]
        self.start()
        with self.assertRaises(Blocked):
            Ledger.restore(self.folder / "stale.db", self.witness, 45, 5, lambda: self.now,
                           self.grants, earlier)

    def test_terminal_budget_unknown_does_not_free_capacity(self):
        self.start()
        self.ledger.ingest("r", 1, 1, 1, [job(), job(name="test")])
        with self.assertRaises(Blocked):
            self.ledger.finish("r", 1, 1, None)
        self.assertEqual(self.ledger.inspect()["runs"]["r"][0]["status"], "RUNNING")

    def test_external_commit_interrupted_before_local_commit(self):
        self.start()
        self.ledger.ingest("r", 1, 1, 1, [job(), job(name="test")])
        operations = (
            ("stop", lambda led: led.stop("r", 1, "normal")),
            ("terminal", lambda led: led.finish("r", 1, 2, METER)),
        )
        for label, operation in operations:
            with self.subTest(operation=label):
                ready = multiprocessing.Event()
                def partial_commit():
                    class PausedWitness(Witness):
                        def append(self, expected, payload):
                            result = super().append(expected, payload)
                            ready.set()
                            multiprocessing.Event().wait()
                            return result
                    witness = PausedWitness(self.witness.path)
                    operation(Ledger(self.path, witness, 45, 5, lambda: self.now, self.grants))
                worker = multiprocessing.get_context("fork").Process(target=partial_commit)
                worker.start()
                try:
                    self.assertTrue(ready.wait(3))
                finally:
                    worker.kill()
                    worker.join(3)
                with self.assertRaises(Blocked):
                    self.open()
                self.path = self.folder / (label + ".recovered.db")
                self.ledger = Ledger.restore(self.path, self.witness, 45, 5, lambda: self.now,
                                             self.grants, self.witness.read()[:2])
        self.assertEqual(self.ledger.inspect()["runs"]["r"][0]["outcome"], "FAIL")

    def test_real_git_fixture_object_id_matches(self):
        import subprocess
        def git(*args, data=None):
            return subprocess.run(["git", "-C", self.folder, *args], input=data, capture_output=True,
                                  check=True).stdout
        git("init", "-q", "--object-format=sha1")
        blob = git("hash-object", "-w", "--stdin", data=b"fixture").strip()
        tree = git("mktree", data=b"100644 blob " + blob + b"\tfixture\n").strip()
        commit = git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                     "commit-tree", tree.decode(), "-m", "subject").strip()
        identity = derive(git("cat-file", "commit", commit.decode()), git("cat-file", "tree", tree.decode()),
                          b"runtime fixture", b"workflow fixture")
        self.assertEqual(identity["commit"], commit.decode())
        self.assertEqual(identity["tree"], tree.decode())
