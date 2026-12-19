-- A failed turn's own error text is part of its session's transcript, which only the agent, its owner
-- and its chain read. The queue's view of a session is shown to whoever sees its runner, and a move
-- on its way carries the text to the agent's Account. Each such text becomes the cause githostd says
-- now or said before (packages/lib/src/failed-turn.ts), the general one where it can't be placed. Every row stays, with its
-- order and what kind of failure it was. A wait on the limit that gave up loses the raw words it
-- quoted in parentheses. Patterns stay under the 50 bytes a Durable Object's LIKE and GLOB take.
-- carried: which cause each was; the raw text goes on purpose.
UPDATE sessions SET why = 'failed: its last turn failed: ' || CASE
  WHEN ltrim(substr(why, 30)) LIKE '%budget is spent%'
    THEN 'this agent''s budget is spent, so the call wasn''t made: whoever is above it can raise it'
  WHEN (ltrim(substr(why, 30)) LIKE '%hit your %limit%' OR ltrim(substr(why, 30)) LIKE '%usage limit%' OR ltrim(substr(why, 30)) LIKE '%limit reached%')
    AND ltrim(substr(why, 30)) NOT LIKE '%context limit%'
    THEN 'Claude''s usage limit was reached'
  WHEN instr(ltrim(substr(why, 30)), 'API Error: ') = 0
    OR substr(ltrim(substr(why, 30)), instr(ltrim(substr(why, 30)), 'API Error: ') + 11, 3) NOT GLOB '[0-9][0-9][0-9]'
    THEN 'Claude''s API refused the turn'
  WHEN substr(ltrim(substr(why, 30)), instr(ltrim(substr(why, 30)), 'API Error: ') + 11, 3) IN ('401', '403') THEN 'Claude refused its sign-in'
  WHEN substr(ltrim(substr(why, 30)), instr(ltrim(substr(why, 30)), 'API Error: ') + 11, 3) = '429' THEN 'Claude was busy and asked it to wait'
  WHEN substr(ltrim(substr(why, 30)), instr(ltrim(substr(why, 30)), 'API Error: ') + 11, 3) >= '500' THEN 'Claude was unavailable (' || substr(ltrim(substr(why, 30)), instr(ltrim(substr(why, 30)), 'API Error: ') + 11, 3) || ')'
  ELSE 'Claude''s API refused the turn (' || substr(ltrim(substr(why, 30)), instr(ltrim(substr(why, 30)), 'API Error: ') + 11, 3) || ')'
END
WHERE substr(why, 1, 29) = 'failed: its last turn failed:'
  AND ltrim(substr(why, 30)) NOT IN (
    'Claude''s usage limit was reached', 'Claude refused its sign-in',
    'Claude was busy and asked it to wait', 'Claude''s API refused the turn',
    'Its budget is spent: funding it wakes it, with its memory.',
    'It has no working sign-in for the model.',
    'The model refused its last turn, and would refuse it again.'
  )
  AND ltrim(substr(why, 30)) NOT GLOB 'Claude was unavailable ([0-9][0-9][0-9])'
  AND ltrim(substr(why, 30)) NOT GLOB 'Claude''s API refused the turn ([0-9][0-9][0-9])';
UPDATE sessions SET why = substr(why, 1, instr(why, 'isn''t woken again until someone does') + 35)
WHERE instr(why, 'isn''t woken again until someone does (') > 0;
UPDATE outbox SET why = 'failed: its last turn failed: ' || CASE
  WHEN ltrim(substr(why, 30)) LIKE '%budget is spent%'
    THEN 'this agent''s budget is spent, so the call wasn''t made: whoever is above it can raise it'
  WHEN (ltrim(substr(why, 30)) LIKE '%hit your %limit%' OR ltrim(substr(why, 30)) LIKE '%usage limit%' OR ltrim(substr(why, 30)) LIKE '%limit reached%')
    AND ltrim(substr(why, 30)) NOT LIKE '%context limit%'
    THEN 'Claude''s usage limit was reached'
  WHEN instr(ltrim(substr(why, 30)), 'API Error: ') = 0
    OR substr(ltrim(substr(why, 30)), instr(ltrim(substr(why, 30)), 'API Error: ') + 11, 3) NOT GLOB '[0-9][0-9][0-9]'
    THEN 'Claude''s API refused the turn'
  WHEN substr(ltrim(substr(why, 30)), instr(ltrim(substr(why, 30)), 'API Error: ') + 11, 3) IN ('401', '403') THEN 'Claude refused its sign-in'
  WHEN substr(ltrim(substr(why, 30)), instr(ltrim(substr(why, 30)), 'API Error: ') + 11, 3) = '429' THEN 'Claude was busy and asked it to wait'
  WHEN substr(ltrim(substr(why, 30)), instr(ltrim(substr(why, 30)), 'API Error: ') + 11, 3) >= '500' THEN 'Claude was unavailable (' || substr(ltrim(substr(why, 30)), instr(ltrim(substr(why, 30)), 'API Error: ') + 11, 3) || ')'
  ELSE 'Claude''s API refused the turn (' || substr(ltrim(substr(why, 30)), instr(ltrim(substr(why, 30)), 'API Error: ') + 11, 3) || ')'
END
WHERE substr(why, 1, 29) = 'failed: its last turn failed:'
  AND ltrim(substr(why, 30)) NOT IN (
    'Claude''s usage limit was reached', 'Claude refused its sign-in',
    'Claude was busy and asked it to wait', 'Claude''s API refused the turn',
    'Its budget is spent: funding it wakes it, with its memory.',
    'It has no working sign-in for the model.',
    'The model refused its last turn, and would refuse it again.'
  )
  AND ltrim(substr(why, 30)) NOT GLOB 'Claude was unavailable ([0-9][0-9][0-9])'
  AND ltrim(substr(why, 30)) NOT GLOB 'Claude''s API refused the turn ([0-9][0-9][0-9])';
UPDATE outbox SET why = substr(why, 1, instr(why, 'isn''t woken again until someone does') + 35)
WHERE instr(why, 'isn''t woken again until someone does (') > 0;
