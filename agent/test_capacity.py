"""Run: python3 -m unittest discover agent"""

from __future__ import annotations

import unittest

import capacity
from capacity import Capacity, Limits, admit, assess

DAY = 86400
NOW = 1_800_000_000.0


def limits(
    used: float, day: float, five: float | None = None, age: float = 60
) -> Limits:
    """A reading taken `age` seconds ago, `day` days into the week."""
    return Limits(
        at=NOW - age,
        weekly=used,
        five_hour=five,
        weekly_reset=NOW + (7 - day) * DAY,
        five_reset=None,
    )


def cap(
    weekly: float,
    pace: float,
    five: float | None = None,
    used: float = 0,
    room: float = 10,
    load: float = 0.2,
    left: float = capacity.WEEK,
) -> Capacity:
    return Capacity(weekly, pace, five, False, room, used, load, False, left)


class AssessTest(unittest.TestCase):
    def setUp(self) -> None:
        self._gate = capacity.QUOTA_GATE
        capacity.QUOTA_GATE = True

    def tearDown(self) -> None:
        capacity.QUOTA_GATE = self._gate

    def test_pace_follows_the_reset_time(self) -> None:
        result = assess(NOW, limits(20, day=3.5), [], 0, 0.1)
        self.assertAlmostEqual(result.pace, 50, places=3)
        self.assertEqual(result.weekly, 20)
        self.assertFalse(result.estimated)
        self.assertEqual(result.max_units, capacity.MAX_UNITS)

    def test_work_handed_out_since_the_reading_is_added_as_an_estimate(self) -> None:
        ledger = [{"at": NOW - 30, "units": 4}, {"at": NOW - 3600, "units": 3}]
        result = assess(NOW, limits(20, day=2), ledger, 0, 0.1)
        self.assertEqual(result.weekly, 20 + 4 * capacity.UNIT_PCT)
        self.assertTrue(result.estimated)

    def test_a_reading_from_before_the_reset_no_longer_counts(self) -> None:
        old = Limits(
            at=NOW - 2 * DAY,
            weekly=95,
            five_hour=80,
            weekly_reset=NOW - DAY,
            five_reset=None,
        )
        result = assess(NOW, old, [{"at": NOW - 60, "units": 2}], 0, 0.1)
        self.assertEqual(result.weekly, 2 * capacity.UNIT_PCT)
        self.assertAlmostEqual(result.pace, 100 / 7, places=3)
        self.assertIsNone(result.five_hour)

    def test_without_any_reading_the_ledger_alone_is_used(self) -> None:
        result = assess(NOW, None, [{"at": NOW - 10, "units": 10}], 0, 0.1)
        self.assertTrue(result.estimated)
        self.assertEqual(result.weekly, 10 * capacity.UNIT_PCT)

    def test_room_shrinks_when_ahead_of_pace_and_when_the_machine_is_loaded(
        self,
    ) -> None:
        self.assertEqual(
            assess(NOW, limits(40, day=1.4), [], 0, 0.1).max_units, capacity.MAX_UNITS / 2
        )  # 20 points ahead
        self.assertEqual(
            assess(NOW, limits(90, day=1), [], 0, 0.1).max_units, capacity.MAX_UNITS * 0.4
        )  # never below 40%
        self.assertEqual(assess(NOW, limits(10, day=3), [], 0, 1.6).max_units, capacity.MAX_UNITS / 2)


class NoQuotaGateTest(unittest.TestCase):
    """Owner 2026-11-20: below the 90% reserve the plan allowance holds nothing back; room, load and emergency ceiling still do."""

    def test_full_allowance_still_admits_every_rank(self) -> None:
        self.assertFalse(capacity.QUOTA_GATE)
        for rank in range(4):
            self.assertEqual(admit(cap(89, 40, five=95), rank, 2, True), "")
        self.assertEqual(assess(NOW, limits(98, day=3), [], 0, 0.1).max_units, capacity.MAX_UNITS)
        self.assertIn("room", admit(cap(89, 40, used=capacity.MAX_UNITS), 2, 2, True))


class AdmitTest(unittest.TestCase):
    def setUp(self) -> None:
        self._gate = capacity.QUOTA_GATE
        capacity.QUOTA_GATE = True

    def tearDown(self) -> None:
        capacity.QUOTA_GATE = self._gate

    def test_on_pace_everything_is_taken(self) -> None:
        for rank in range(4):
            self.assertEqual(admit(cap(30, 40), rank, 2, True), "")

    def test_ahead_of_pace_the_least_pressing_waits_first(self) -> None:
        ahead = cap(45, 30)  # 15 points ahead on day two
        self.assertEqual(admit(ahead, 0, 3, True), "")
        self.assertEqual(admit(ahead, 1, 3, True), "")
        self.assertIn("weekly", admit(ahead, 2, 2, True))
        self.assertIn("weekly", admit(ahead, 3, 1, True))

    def test_a_lifted_pace_lets_every_rank_run_up_to_the_urgent_cap(self) -> None:
        lifted = Capacity(78, 42, None, False, 10, 0, 0.2, True)
        for rank in range(4):
            self.assertEqual(admit(lifted, rank, 2, True), "")
        self.assertIn("weekly", admit(Capacity(97, 42, None, False, 10, 0, 0.2, True), 3, 2, True))
        self.assertTrue(assess(NOW, limits(78, day=3), [], 0, 0.1, NOW + 60).pace_off)
        self.assertEqual(assess(NOW, limits(78, day=3), [], 0, 0.1, NOW + 60).max_units, capacity.MAX_UNITS)
        self.assertFalse(assess(NOW, limits(78, day=3), [], 0, 0.1, NOW - 60).pace_off)

    def test_the_last_of_the_week_is_kept_for_urgent_work(self) -> None:
        late = cap(93, 95, left=0.3 * DAY)
        self.assertEqual(admit(late, 0, 3, True), "")
        self.assertIn("weekly", admit(late, 1, 3, True))
        self.assertIn("weekly", admit(cap(98, 99), 0, 3, True))

    def test_the_first_hours_of_a_week_do_not_block_normal_work(self) -> None:
        self.assertEqual(admit(cap(6, 0.5), 3, 2, True), "")

    def test_the_five_hour_window_narrows_intake(self) -> None:
        self.assertIn("five-hour", admit(cap(10, 50, five=80), 2, 2, False))
        self.assertEqual(admit(cap(10, 50, five=80), 1, 2, False), "")
        self.assertIn("urgent only", admit(cap(10, 50, five=95), 1, 2, False))
        self.assertEqual(admit(cap(10, 50, five=95), 0, 2, False), "")

    def test_sessions_leave_a_reserve_for_urgent_work(self) -> None:
        busy = cap(10, 50, used=6)
        self.assertIn("sessions", admit(busy, 2, 2, True))  # 6 + 2 > 10 - 3
        self.assertEqual(admit(busy, 0, 3, True), "")
        self.assertEqual(
            admit(busy, 2, 2, False), ""
        )  # a message to an open session needs no room

    def test_an_emergency_is_never_held_back_by_open_sessions(self) -> None:
        full = cap(10, 50, used=10, load=4)
        self.assertEqual(admit(full, 0, 3, True), "")
        self.assertIn("sessions", admit(full, 1, 2, True))
        self.assertIn(
            "weekly", admit(cap(99, 50, used=10), 0, 3, True)
        )  # the weekly ceiling still holds

    def test_one_session_is_always_possible(self) -> None:
        self.assertEqual(admit(cap(10, 50, used=0, room=4), 2, 3, True), "")


class WeeklyReserveTest(unittest.TestCase):
    """Owner 2026-11-21: from 90% of the week on, the rest is rationed until the reset, pace-off or not."""

    def test_below_the_reserve_nothing_changes(self) -> None:
        self.assertEqual(admit(cap(89, 70), 3, 2, True), "")

    def test_at_the_reserve_only_emergencies_open_sessions(self) -> None:
        reserve = Capacity(90, 70, None, False, 10, 0, 0.2, True, 2 * DAY)
        self.assertIn("emergencies only", admit(reserve, 1, 2, True))
        self.assertIn("emergencies only", admit(reserve, 2, 2, False))
        self.assertEqual(admit(reserve, 1, 2, False), "")  # begun high work in an open session finishes
        self.assertEqual(admit(reserve, 0, 3, True), "")

    def test_emergencies_stop_at_a_line_that_rises_towards_the_reset(self) -> None:
        early = Capacity(94, 70, None, False, 10, 0, 0.2, False, 3.5 * DAY)
        late = Capacity(94, 95, None, False, 10, 0, 0.2, False, 6 * 3600)
        self.assertAlmostEqual(capacity.reserve_line(early), 94.0)
        self.assertIn("line", admit(early, 0, 3, True))
        self.assertEqual(admit(late, 0, 3, True), "")
        self.assertEqual(assess(NOW, limits(91, day=5), [], 0, 0.1).week_left, 2 * DAY)


class EmergencyCeilingTest(unittest.TestCase):
    def setUp(self) -> None:
        self._gate = capacity.QUOTA_GATE
        capacity.QUOTA_GATE = True

    def tearDown(self) -> None:
        capacity.QUOTA_GATE = self._gate

    def test_emergency_passes_the_normal_room(self) -> None:
        self.assertEqual(admit(cap(10, 50, used=20, room=20), 0, 3, True), "")

    def test_emergency_stops_at_65_percent_of_the_machine(self) -> None:
        near = capacity.EMERGENCY_MAX_UNITS - 2
        self.assertIn("emergency ceiling", admit(cap(10, 50, used=near, room=20), 0, 3, True))

    def test_ceiling_is_65_percent_of_the_machine(self) -> None:
        self.assertEqual(capacity.EMERGENCY_MAX_UNITS, round(capacity.MACHINE_UNITS * 0.65))


class BlockerLaneTest(unittest.TestCase):
    def test_a_request_others_are_parked_on_ranks_as_an_emergency(self) -> None:
        import rt_watcher

        grant = {"id": 7, "status": "approved", "priority": "normal"}
        parked = {"id": 9, "status": "in_progress", "waiting_on": "hub", "priority": "high",
                  "waiting_blocked_by": {"id": 7, "code": "RT-0007"}}
        other = {"id": 11, "status": "approved", "priority": "normal", "waiting_blocked_by": None}
        rt_watcher.mark_blockers([grant, parked, other])
        self.assertEqual(capacity.rank_of(grant, "start"), 0)
        self.assertEqual(capacity.rank_of(other, "start"), 2)
        self.assertFalse(parked["blocks_others"])

    def test_a_request_marked_unblocker_goes_first_whatever_its_priority(self) -> None:
        self.assertEqual(capacity.rank_of({"id": 3, "priority": "low", "unblocker": True}, "start"), 0)
        self.assertEqual(capacity.rank_of({"id": 4, "priority": "low", "unblocker": False}, "start"), 3)


class ImacOnlyTest(unittest.TestCase):
    """Owner 2026-11-22: a request only the iMac can work is never held back by quota rules."""

    def test_weekly_reserve_does_not_hold_imac_only_work(self) -> None:
        full = cap(99, 80, five=95, left=3600)
        self.assertIn("reserve", admit(full, 3, 2, True))
        self.assertEqual(admit(full, 3, 2, True, imac_only=True), "")

    def test_machine_ceiling_still_holds_imac_only_work(self) -> None:
        busy = cap(10, 50, used=capacity.EMERGENCY_MAX_UNITS)
        self.assertIn("emergency ceiling", admit(busy, 2, 2, True, imac_only=True))


if __name__ == "__main__":
    unittest.main()
