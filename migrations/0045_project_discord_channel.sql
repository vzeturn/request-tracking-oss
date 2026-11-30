-- RT-0275: a project may have its own Discord channel or forum for its request cards; NULL = its organisation's channel.
ALTER TABLE projects ADD COLUMN discord_channel_id TEXT;
