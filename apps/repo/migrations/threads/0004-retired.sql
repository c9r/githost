-- A retired agent's notice (auth's tree/notice) is ready for its creator only where it handed them
-- work, and then opens it; otherwise it's information. Those told before that, put as new ones are.
UPDATE threads SET reason = 'state_change'
WHERE key LIKE 'account|AccountNotice|retired:%'
  AND json_extract(subject, '$.title') NOT LIKE '%handed to you%';
UPDATE threads SET subject = json_set(subject, '$.url', '/search?type=issues&q=is%3Aopen')
WHERE key LIKE 'account|AccountNotice|retired:%'
  AND json_extract(subject, '$.title') LIKE '%handed to you%';
