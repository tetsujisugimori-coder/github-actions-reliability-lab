import dataclasses
import multiprocessing as mp
import os
from pathlib import Path
import sqlite3
import shutil
import tempfile
import unittest

from armc import Hold, Ledger, Route, freshness, terminal_status

def consume(path, route, output, crash=False):
    db = Ledger(path, lambda: 100, guard_path=path + ".guard")
    try:
        db.transition(route, {route.name: route}, 2, "operation", "consume")
        if crash:
            os._exit(73)
        output.put("consumed")
    except Hold:
        output.put("held")

class Controls(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = str(Path(directory.name) / "trial.sqlite")
        self.now = 100
        self.ledger = Ledger(self.path, lambda: self.now, guard_path=self.path + ".guard", initialize=True)
        self.route = Route("pages-staging", "owner/repo", "publish", "publish.yml", "a"*40,
                           "b"*40, "artifact-1", "c"*64, "staging", "operator", "grant", 2, 130)
        self.routes = {self.route.name: self.route}

    def step(self, step, route=None, receipt=None):
        self.ledger.transition(route or self.route, self.routes, 2, "operation", step, receipt)

    def reserve(self):
        self.ledger.approve(self.route, self.routes, 2)
        self.step("reserve")

    def test_route_fields(self):
        for field, bad in {
            "name": "undetermined", "repository": "other/repo", "operation": "release",
            "workflow": "", "head": "d"*40, "tree": "g"*40, "artifact": "artifact-2",
            "sha256": "f"*64, "destination": "Staging", "actor": "operator ",
            "approval": "different", "generation": 1, "expires": 200,
        }.items():
            with self.subTest(field=field), self.assertRaises(Hold):
                self.ledger.approve(dataclasses.replace(self.route, **{field: bad}), self.routes, 2)

    def test_configuration_change_between_reserve_and_consume(self):
        self.reserve()
        revoked = dataclasses.replace(self.route, generation=3)
        with self.assertRaises(Hold):
            self.ledger.transition(self.route, {revoked.name: revoked}, 3, "operation", "consume")

    def test_expired_grant(self):
        self.reserve()
        self.now = self.route.expires
        self.assertEqual(self.ledger.state("grant"), "expired")
        with self.assertRaises(Hold):
            self.step("consume")

    def test_parallel_processes_and_restart(self):
        self.reserve()
        context = mp.get_context("spawn")
        output = context.Queue()
        workers = [context.Process(target=consume, args=(self.path, self.route, output))
                   for _ in range(6)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(10)
            if worker.is_alive():
                worker.terminate()
                worker.join()
            self.assertEqual(worker.exitcode, 0)
        self.assertEqual(sorted(output.get(timeout=2) for _ in workers), ["consumed"] + ["held"]*5)
        self.ledger = Ledger(self.path, lambda: 100, guard_path=self.path + ".guard")
        self.assertEqual(self.ledger.state("grant"), "consumed")
        with self.assertRaises(Hold):
            self.step("consume")

    def test_crash_after_durable_consumption(self):
        self.reserve()
        worker = mp.get_context("spawn").Process(target=consume, args=(self.path, self.route, None, True))
        worker.start()
        worker.join(10)
        if worker.is_alive():
            worker.terminate()
            worker.join()
        self.assertEqual(worker.exitcode, 73)
        self.assertEqual(self.ledger.state("grant"), "consumed")
        self.step("uncertain")
        with self.assertRaises(Hold):
            self.step("consume")

    def test_response_loss_and_readback(self):
        self.reserve()
        self.step("consume")
        self.step("uncertain")
        receipt = {"operation": "operation", "artifact": "artifact-1", "destination": "staging",
                   "sha256": "d"*64, "result": "applied"}
        with self.assertRaises(Hold):
            self.step("reconcile", receipt=receipt)
        self.assertEqual(self.ledger.state("grant"), "external_unknown")
        self.step("reconcile", receipt=dict(receipt, sha256=self.route.sha256))
        self.assertEqual(self.ledger.state("grant"), "reconciled")

    def test_cancel(self):
        self.assertEqual(self.ledger.state("grant"), "unapproved")
        self.ledger.approve(self.route, self.routes, 2)
        self.step("cancel")
        self.assertEqual(self.ledger.state("grant"), "cancelled")
        with self.assertRaises(Hold):
            self.step("reserve")

    def test_expiry_fencing_and_restart(self):
        first = self.ledger.acquire("target", "first", 5)
        with self.assertRaises(Hold):
            self.ledger.acquire("target", "second", 5)
        self.now = 105
        with self.assertRaises(Hold):
            self.ledger.write_target("target", "first", first, "expired")
        self.ledger = Ledger(self.path, lambda: self.now, guard_path=self.path + ".guard")
        second = self.ledger.acquire("target", "second", 5)
        self.assertGreater(second, first)
        self.ledger.write_target("target", "second", second, "accepted")
        with self.assertRaises(Hold):
            self.ledger.write_target("target", "first", first, "obsolete")

    def test_target_floor_and_missing_fence(self):
        first = self.ledger.acquire("target", "first", 5)
        with sqlite3.connect(self.path) as db:
            db.execute("UPDATE target SET generation=2")
        with self.assertRaises(Hold):
            self.ledger.write_target("target", "first", first, "stale")
        with self.assertRaises(Hold):
            self.ledger.acquire("target", "first", 5, renew_generation=first)
        with sqlite3.connect(self.path) as db:
            db.execute("DELETE FROM target")
        with self.assertRaises(Hold):
            self.ledger.write_target("target", "first", first, "missing-fence")

    def test_authority_unavailable_or_reversed(self):
        first = self.ledger.acquire("target", "first", 5)
        for invalid in (99, None):
            self.now = invalid
            with self.assertRaises(Hold):
                self.ledger.write_target("target", "first", first, "invalid-clock")
        with self.assertRaises(TypeError):
            self.ledger.write_target("target", "first", first, "caller-clock", now=99)

    def test_observed_expiry_cannot_reverse_after_restart(self):
        self.reserve()
        self.now = 200
        self.assertEqual(self.ledger.state("grant"), "expired")
        self.now = 110
        self.ledger = Ledger(self.path, lambda: self.now, guard_path=self.path + ".guard")
        with self.assertRaises(Hold):
            self.step("consume")

    def test_denied_expiry_cannot_reverse_after_restart(self):
        self.reserve()
        self.now = 200
        with self.assertRaises(Hold):
            self.step("consume")
        self.now = 110
        self.ledger = Ledger(self.path, lambda: self.now, guard_path=self.path + ".guard")
        with self.assertRaises(Hold):
            self.step("consume")

    def test_simultaneous_rollback(self):
        for ledger, receipt, floor, trusted, expected in (
            (5, 5, 5, True, "PASS"), (4, 5, 5, True, "HOLD"),
            (5, 4, 5, True, "HOLD"), (4, 4, 5, True, "HOLD"),
            (4, 4, None, True, "HOLD"), (4, 4, 4, False, "HOLD"),
            (4, 4, 4, True, "PASS"),
        ):
            with self.subTest(ledger=ledger, receipt=receipt, floor=floor, trusted=trusted):
                self.assertEqual(freshness(ledger, receipt, floor, trusted), expected)

    def test_restored_ledger_rejected_by_independent_epoch(self):
        self.reserve()
        backup = self.path + ".old"
        shutil.copyfile(self.path, backup)
        self.step("consume")
        shutil.copyfile(backup, self.path)
        with self.assertRaises(Hold):
            self.step("consume")

    def test_restored_lease_and_target_rejected(self):
        generation = self.ledger.acquire("target", "first", 5)
        backup = self.path + ".old"
        shutil.copyfile(self.path, backup)
        self.now = 106
        self.ledger.acquire("target", "second", 5)
        shutil.copyfile(backup, self.path)
        self.now = 100
        with self.assertRaises(Hold):
            self.ledger.write_target("target", "first", generation, "stale")

    def test_independent_guard_absent_or_ahead(self):
        with sqlite3.connect(self.path + ".guard") as guard:
            guard.execute("UPDATE checkpoint SET epoch=epoch+1")
        with self.assertRaises(Hold):
            self.ledger.state("grant")
        os.remove(self.path + ".guard")
        with self.assertRaises(Hold):
            self.ledger.state("grant")

    def test_stop_ack_and_evidence_binding(self):
        expected = {("run", 1, "job")}
        for rows in ([], [("run", 1, "job", "running")],
                     [("run", 2, "job", "completed")], [("run", 1, "job", "completed")]*2):
            self.assertEqual(terminal_status(expected, rows), "HOLD")
        self.assertEqual(terminal_status(expected, [("run", 1, "job", "cancelled")]), "PASS")

if __name__ == "__main__":
    unittest.main(verbosity=2)
