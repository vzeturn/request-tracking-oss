import unittest

import rt_watcher


class ParkedRequests(unittest.TestCase):
    def test_only_in_progress_requests_that_wait_count(self):
        rows = [
            {
                "id": 1,
                "code": "RT-0001",
                "status": "in_progress",
                "waiting_on": "scheduled",
            },
            {"id": 2, "code": "RT-0002", "status": "in_progress", "waiting_on": ""},
            {
                "id": 3,
                "code": "RT-0003",
                "status": "in_progress",
                "waiting_on": "owner",
            },
            {"id": 4, "code": "RT-0004", "status": "approved", "waiting_on": "owner"},
            {"id": 5, "code": "RT-0005", "status": "in_progress"},
        ]
        self.assertEqual(set(rt_watcher.parked_requests(rows)), {"RT-0001", "RT-0003"})


if __name__ == "__main__":
    unittest.main()
