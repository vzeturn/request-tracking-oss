-- RT-0484 (ADR 0070): the hub no longer forwards alerts to Discord, and projects no longer have their own channel;
-- request cards fall back to the organisation's channel.
UPDATE alert_hooks SET forward_cipher = '';
UPDATE projects SET discord_channel_id = NULL WHERE discord_channel_id IS NOT NULL;
