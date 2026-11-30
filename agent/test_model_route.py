import unittest

import model_route
import rt_watcher


class ModelRoute(unittest.TestCase):
    """RT-1526: the hub's model route is used only when applied, inside what this machine runs; Fable keeps precedence."""

    def test_applied_route_starts_that_model(self):
        request = {
            "model_route": {
                "model": "opus",
                "effort": "xhigh",
                "applied": True,
                "risky": True,
            }
        }
        self.assertEqual(
            rt_watcher.worker_run(request, "start", "simple"),
            ("claude-opus-5-5", "xhigh"),
        )

    def test_haiku_maps_to_sonnet_for_the_lead(self):
        request = {"model_route": {"model": "haiku", "effort": "low", "applied": True}}
        self.assertEqual(
            rt_watcher.worker_run(request, "start", "standard"),
            ("claude-sonnet-5-5", "low"),
        )

    def test_shadow_route_changes_nothing_and_is_logged(self):
        request = {
            "code": "RT-1",
            "model_route": {"model": "haiku", "effort": "low", "applied": False},
        }
        self.assertEqual(
            rt_watcher.worker_run(request, "start", "hard"), rt_watcher.TIERS["hard"]
        )
        note = model_route.shadow_note(request, "claude-opus-5-5", "high")
        self.assertEqual(note["rec"], "haiku/low")
        self.assertIsNone(
            model_route.shadow_note({"model_route": {"applied": True}}, "m", "e")
        )
        self.assertIsNone(model_route.shadow_note({}, "m", "e"))

    def test_fable_and_check_keep_precedence(self):
        route = {"model": "sonnet", "effort": "low", "applied": True}
        self.assertEqual(
            rt_watcher.worker_run(
                {"fable_route": True, "model_route": route}, "start", ""
            ),
            rt_watcher.FABLE_RUN,
        )
        self.assertEqual(
            rt_watcher.worker_run({"model_route": route}, "check", ""),
            rt_watcher.TIERS["simple"],
        )

    def test_unknown_values_fall_back_to_the_watcher(self):
        for route in (
            {"model": "fable", "effort": "high", "applied": True},
            {"model": "opus", "effort": "max", "applied": True},
            {"model": "opus", "effort": "high", "applied": "yes"},
            "opus",
        ):
            self.assertIsNone(model_route.routed_run({"model_route": route}), route)


if __name__ == "__main__":
    unittest.main()
