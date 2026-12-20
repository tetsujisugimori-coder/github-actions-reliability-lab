import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from reservations import Blocked, Ledger

FIXED = {"commit": "a" * 40, "tree": "b" * 40, "workflow_sha256": "c" * 64, "runtime_sha256": "d" * 64}
PLAN = {**FIXED, "jobs": ["validate", "observe"]}


class ReservationTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.file = Path(folder) / "ledger.db"
        self.ledger = Ledger(self.file, 40, 8)

    def reserve(self, key="a", attempt=1, maximum=10):
        self.ledger.reserve(key, attempt, PLAN, FIXED, maximum)

    def race(self, keys, maximum):
        barrier = Barrier(len(keys))
        def run(key):
            barrier.wait()
            try:
                Ledger(self.file, 40, 8).reserve(key, 1, PLAN, FIXED, maximum)
                return True
            except Blocked:
                return False
        with ThreadPoolExecutor(max_workers=len(keys)) as pool:
            return sum(pool.map(run, keys))

    def test_fixed_fields(self):
        for field in FIXED:
            with self.subTest(field=field), self.assertRaises(Blocked):
                self.ledger.reserve("a", 1, PLAN, {**FIXED, field: "x"}, 10)

    def test_no_duplicate(self):
        self.assertEqual(self.race(["a", "a"], 10), 1)

    def test_atomic_budget(self):
        self.assertEqual(self.race(["a", "b"], 20), 1)
        self.reserve("c", maximum=12)
        with self.assertRaises(Blocked):
            self.reserve("d", maximum=1)

    def test_restart_keeps_reservation(self):
        self.reserve()
        self.ledger = Ledger(self.file, 40, 8)
        for attempt in (1, 2):
            with self.assertRaises(Blocked):
                self.reserve(attempt=attempt)
        self.assertEqual(self.ledger.inspect("a")[0]["state"], "RESERVED")

    def test_stop_ack_is_not_terminal(self):
        self.reserve()
        for transition in ("started", "request_stop", "ack_stop"):
            self.ledger.transition("a", 1, transition, FIXED)
        self.ledger = Ledger(self.file, 40, 8)
        with self.assertRaises(Blocked):
            self.ledger.finish("a", 1, {"validate": "PASS"}, 7, b"partial")
        with self.assertRaises(Blocked):
            self.reserve(attempt=2)
        self.assertEqual(self.ledger.inspect("a")[0]["state"], "STOP_ACKNOWLEDGED")

    def test_preserve_failure_across_retry(self):
        self.reserve()
        self.ledger.transition("a", 1, "started", FIXED)
        self.ledger.finish("a", 1, {"validate": "FAIL", "observe": "PASS"}, 7, b"first FAIL")
        self.reserve(attempt=2)
        self.ledger.transition("a", 2, "started", FIXED)
        self.ledger.finish("a", 2, {"validate": "PASS", "observe": "PASS"}, 7, b"retry PASS")
        self.assertEqual([(r["outcome"], r["evidence"]) for r in self.ledger.inspect("a")],
                         [("FAIL", b"first FAIL"), ("PASS", b"retry PASS")])
        with self.assertRaises(Blocked):
            self.ledger.finish("a", 1, {"validate": "PASS", "observe": "PASS"}, 1, b"replacement")

    def test_overrun_blocks_next_reservation(self):
        self.reserve()
        self.ledger.transition("a", 1, "started", FIXED)
        self.ledger.finish("a", 1, {"validate": "FAIL", "observe": "FAIL"}, 33, b"overrun")
        with self.assertRaises(Blocked):
            self.reserve("b", maximum=1)

    def test_recheck_identity_before_start_and_live_overrun(self):
        self.reserve(maximum=20)
        with self.assertRaises(Blocked):
            self.ledger.transition("a", 1, "started", {**FIXED, "tree": "f" * 40})
        self.ledger.transition("a", 1, "started", FIXED)
        self.assertEqual(self.ledger.record_usage("a", 1, 19), "CONTINUE")
        self.assertEqual(self.ledger.record_usage("a", 1, 23), "STOP_RECOMMENDED")
        with self.assertRaises(Blocked):
            self.reserve("b", maximum=10)
        with self.assertRaises(Blocked):
            self.ledger.finish("a", 1, {"validate": "PASS", "observe": "PASS"}, 22, b"stale")
        self.ledger.finish("a", 1, {"validate": "CANCELLED", "observe": "PASS"}, 23, b"cancelled")
        self.assertEqual(self.ledger.inspect("a")[0]["outcome"], "CANCELLED")

    def test_overrun_blocks_previously_reserved_start(self):
        self.reserve("a", maximum=17)
        self.reserve("b", maximum=15)
        self.ledger.transition("a", 1, "started", FIXED)
        self.assertEqual(self.ledger.record_usage("a", 1, 18), "STOP_RECOMMENDED")
        with self.assertRaises(Blocked):
            self.ledger.transition("b", 1, "started", FIXED)
