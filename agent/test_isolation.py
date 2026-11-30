import os
import tempfile
import unittest
from unittest import mock

import isolation


class IsolationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        patcher = mock.patch.dict(
            os.environ,
            {"RT_WATCH_ISOLATION_DIR": self.tmp.name, "RT_WATCH_PORT_BASE": "42000"},
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.tmp.cleanup)

    def test_allocations_do_not_overlap(self):
        a, b = isolation.allocate(1), isolation.allocate(2)
        self.assertNotEqual(a["port_base"], b["port_base"])
        self.assertGreaterEqual(abs(a["port_base"] - b["port_base"]), isolation.BLOCK)
        self.assertNotEqual(a["db_name"], b["db_name"])
        self.assertEqual(isolation.allocate(1), a)

    def test_release_reclaims_after_crash(self):
        with mock.patch("isolation.os.getpid", return_value=99999991):
            first = isolation.allocate(7)
        with mock.patch("isolation.alive", return_value=False):
            second = isolation.allocate(8)
        self.assertEqual(second["port_base"], first["port_base"])
        isolation.release(8)
        self.assertEqual(isolation.allocate(9)["port_base"], first["port_base"])


if __name__ == "__main__":
    unittest.main()
