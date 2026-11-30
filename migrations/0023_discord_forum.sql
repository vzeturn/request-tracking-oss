-- ADR 0023: a request card can live in a forum (one post per request, tagged by status and project).
-- discord_card_channel: the channel that holds the card (text channel or forum); a card outside its organisation's
-- current channel is moved there while the request is open. discord_tag: the status tag last applied to a forum post.
ALTER TABLE requests ADD COLUMN discord_card_channel TEXT NOT NULL DEFAULT '';
ALTER TABLE requests ADD COLUMN discord_tag TEXT NOT NULL DEFAULT '';

-- Every card posted so far sits in its organisation's channel as configured today.
UPDATE requests
SET discord_card_channel = COALESCE(
  (SELECT o.discord_channel_id FROM projects p JOIN orgs o ON o.id = p.org WHERE p.id = requests.project_id), '')
WHERE discord_message_id IS NOT NULL;
