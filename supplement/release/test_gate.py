from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
import tempfile
import unittest

from gate import Gate, Held

M = {"target": "prod", "base": "b"*40, "candidate": "c"*40, "tree": "d"*40}
I = {**M, "merge": "e"*40, "routes": "INDEPENDENT"}
C = {k: I[k] for k in ("target", "merge", "tree")} | {"run": "run-1", "attempt": 1}
ARTIFACT = b"fixed build"
P = {**C, "artifact": sha256(ARTIFACT).hexdigest()}
READY = {**P, "routes": "INDEPENDENT"}
RESULT = {**P, "result": "PASS", "complete": True}
M2 = {**M, "base": I["merge"], "candidate": "f"*40}
GRANTS = {n: {"phase": phase, "scope": scope, "expires": 50} for n, phase, scope in
          [("i", "integrate", M), ("i2", "integrate", M2), ("c", "ci", C), ("p", "publish", P), ("q", "publish", P)]}


class Cases(unittest.TestCase):
    def setUp(self):
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "gate.db"
        self.now = 10
        self.gate = Gate(self.path, GRANTS, lambda: self.now)

    def ready(self):
        self.gate.integrate("i", M, I)
        self.gate.authorize_ci("c", C, {**C, "routes": "INDEPENDENT"})
        self.gate.verify_ci(C, RESULT)

    def test_three_separate_permissions(self):
        self.gate.integrate("i", M, I)
        for f in (lambda: self.gate.verify_ci(C, RESULT),
                  lambda: self.gate.authorize_ci("i", C, {**C, "routes": "INDEPENDENT"}),
                  lambda: self.gate.publish("p", P, READY, ARTIFACT)):
            with self.assertRaises(Held):
                f()
        self.gate.authorize_ci("c", C, {**C, "routes": "INDEPENDENT"})
        self.gate.verify_ci(C, RESULT)
        self.gate.publish("p", P, READY, ARTIFACT)

    def test_wrong_scope_and_unknown_routes(self):
        for bad in ({**I, "tree": "x"*40}, {**I,"routes":"UNKNOWN"}, {**I,"routes":"COUPLED"}):
            with self.assertRaises(Held):
                self.gate.integrate("i", M, bad)
        self.gate.integrate("i", M, I)

    def test_ci_wrong_run_attempt_and_incomplete(self):
        self.gate.integrate("i", M, I)
        self.gate.authorize_ci("c", C, {**C, "routes":"INDEPENDENT"})
        for bad in ({**RESULT,"run":"other"}, {**RESULT,"attempt":2},
                    {**RESULT,"complete":False}):
            with self.assertRaises(Held):
                self.gate.verify_ci(C, bad)

    def test_artifact_stale_or_moved_blocks(self):
        self.ready()
        with self.assertRaises(Held):
            self.gate.publish("p", P, READY, b"wrong")
        self.now = 51
        with self.assertRaises(Held):
            self.gate.publish("p", P, READY, ARTIFACT)
        self.now = 12
        self.gate.integrate("i2", M2, {**M2, "merge":"0"*40, "routes":"INDEPENDENT"})
        with self.assertRaises(Held):
            self.gate.publish("p", P, READY, ARTIFACT)

    def test_concurrent_publish_is_unique_after_reopen(self):
        self.ready()
        def publish(nonce):
            try:
                Gate(self.path, GRANTS, lambda: self.now).publish(nonce, P, READY, ARTIFACT)
                return True
            except Held:
                return False
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sum(pool.map(publish, ["p", "q"])), 1)

    def test_unknown_route_after_ci_stops_publication(self):
        self.ready()
        with self.assertRaises(Held):
            self.gate.publish("p", P, {**READY, "routes": "UNKNOWN"}, ARTIFACT)
        self.gate.publish("p", P, READY, ARTIFACT)

    def test_completed_fail_cannot_be_relabelled_pass(self):
        self.gate.integrate("i", M, I)
        self.gate.authorize_ci("c", C, {**C, "routes": "INDEPENDENT"})
        self.gate.verify_ci(C, {**RESULT, "result": "FAIL", "artifact": None})
        with self.assertRaises(Held):
            self.gate.verify_ci(C, RESULT)
        with self.assertRaises(Held):
            self.gate.publish("p", P, READY, ARTIFACT)
