import unittest

import rt_watcher


class ProjectFirstTest(unittest.TestCase):
    def test_listed_projects_go_first_in_their_order(self):
        first = ["pad-order", "acme-checkin"]
        ranks = [
            rt_watcher.project_rank({"project_id": p}, first)
            for p in ("pad-order", "acme-checkin", "acme-pms")
        ]
        self.assertEqual(ranks, [0, 1, 2])

    def test_no_list_ranks_every_project_the_same(self):
        self.assertEqual(rt_watcher.project_rank({"project_id": "pad-order"}, []), 0)
        self.assertEqual(rt_watcher.project_rank({}, []), 0)


if __name__ == "__main__":
    unittest.main()
