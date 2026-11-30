-- RT-0419: the AI hub approves every tier up to 40 h unless the request is concerning.
UPDATE approval_policy SET tiers = 'simple,standard,hard', max_hours = 40;
