-- A failed turn's own error text is part of its session's transcript, which only the agent, its owner
-- and its chain read, and the timeline has more readers. Each such text becomes the cause githostd
-- says now or said before (packages/lib/src/failed-turn.ts), the general one where it can't be placed. Every row stays, with
-- its times and what kind of failure it was. A wait on the limit that gave up loses the raw words it
-- quoted in parentheses. Patterns stay under the 50 bytes a Durable Object's LIKE and GLOB take.
-- carried: which cause each was; the raw text goes on purpose.
UPDATE timeline_session SET detail = CASE
  WHEN detail LIKE '%budget is spent%'
    THEN 'this agent''s budget is spent, so the call wasn''t made: whoever is above it can raise it'
  WHEN (detail LIKE '%hit your %limit%' OR detail LIKE '%usage limit%' OR detail LIKE '%limit reached%')
    AND detail NOT LIKE '%context limit%'
    THEN 'Claude''s usage limit was reached'
  WHEN instr(detail, 'API Error: ') = 0
    OR substr(detail, instr(detail, 'API Error: ') + 11, 3) NOT GLOB '[0-9][0-9][0-9]'
    THEN 'Claude''s API refused the turn'
  WHEN substr(detail, instr(detail, 'API Error: ') + 11, 3) IN ('401', '403') THEN 'Claude refused its sign-in'
  WHEN substr(detail, instr(detail, 'API Error: ') + 11, 3) = '429' THEN 'Claude was busy and asked it to wait'
  WHEN substr(detail, instr(detail, 'API Error: ') + 11, 3) >= '500' THEN 'Claude was unavailable (' || substr(detail, instr(detail, 'API Error: ') + 11, 3) || ')'
  ELSE 'Claude''s API refused the turn (' || substr(detail, instr(detail, 'API Error: ') + 11, 3) || ')'
END
WHERE why = 'turn' AND detail IS NOT NULL
  AND detail NOT IN (
    'Claude''s usage limit was reached', 'Claude refused its sign-in',
    'Claude was busy and asked it to wait', 'Claude''s API refused the turn',
    'Its budget is spent: funding it wakes it, with its memory.',
    'It has no working sign-in for the model.',
    'The model refused its last turn, and would refuse it again.'
  )
  AND detail NOT GLOB 'Claude was unavailable ([0-9][0-9][0-9])'
  AND detail NOT GLOB 'Claude''s API refused the turn ([0-9][0-9][0-9])';
UPDATE timeline_session SET detail = substr(detail, 1, instr(detail, 'isn''t woken again until someone does') + 35)
WHERE why = 'wake-refused' AND instr(detail, 'isn''t woken again until someone does (') > 0;
