"""RT-1526 (ADR 0164): the hub's model router as the iMac watcher reads it.

list_requests carries `model_route` {model, effort, applied, risky} for the AI: the recommendation of a Haiku reading
clamped to the hub's deterministic risk floor. `applied` is true only after the owner switched the router on (shadow
until 50 requests are compared); then a started session runs on it. Haiku maps to Sonnet: the session started here is
the lead itself, and a lead on Haiku would cost more in rework than it saves. Fable and RT_WORKER_MODEL keep precedence
(worker_run checks them first).
"""

from __future__ import annotations

ROUTED_MODELS = {
    "haiku": "claude-sonnet-5-5",
    "sonnet": "claude-sonnet-5-5",
    "opus": "claude-opus-5-5",
}
EFFORTS = ("low", "medium", "high", "xhigh")


def routed_run(request: dict) -> tuple[str, str] | None:
    """The hub's applied route as (model id, effort), or None: no route, shadow, or a value this machine does not run."""
    route = request.get("model_route")
    if not isinstance(route, dict) or route.get("applied") is not True:
        return None
    model = ROUTED_MODELS.get(str(route.get("model", "")))
    effort = route.get("effort")
    if not model or effort not in EFFORTS:
        return None
    return model, effort


def shadow_note(request: dict, picked: str, effort: str) -> dict | None:
    """Fields of the `worker_model_shadow` log line: the router's recommendation next to the watcher's own pick."""
    route = request.get("model_route")
    if not isinstance(route, dict) or route.get("applied") is True:
        return None
    return {
        "request": request.get("code", ""),
        "rec": f"{route.get('model', '')}/{route.get('effort', '')}",
        "risky": bool(route.get("risky")),
        "model": picked,
        "effort": effort,
    }
