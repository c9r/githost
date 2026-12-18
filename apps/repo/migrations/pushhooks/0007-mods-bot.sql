-- A repository's mods act as its own bot, within what register.ts declares: its `permissions` (JSON;
-- null: it declares none, and the default holds).
ALTER TABLE push_hook_registration ADD COLUMN permissions TEXT;
-- What's queued as this lands goes on under the bot: a comment's writer, whoever landed the file, is who
-- answers for it.
UPDATE actor_queue SET payload = json_set(payload, '$.permissions',
  json('{"contents":"write","issues":"write","pull_requests":"write"}'))
WHERE type IN ('pushhooks/effects', 'pushhooks/comment-file');
UPDATE actor_queue SET payload = json_set(payload, '$.landedBy',
  json_object('accountId', payload ->> '$.writer.accountId', 'ownerId', payload ->> '$.writer.ownerId'))
WHERE type = 'pushhooks/comment-file';
