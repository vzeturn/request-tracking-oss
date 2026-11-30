-- RT-1182: why a call left its preferred key (gateway_<status>, gateway_unreadable, gateway_resting, structured_direct, usage_limit, overload_<status>); '' = it did not.
ALTER TABLE ai_usage ADD COLUMN fallback_reason TEXT NOT NULL DEFAULT '';
