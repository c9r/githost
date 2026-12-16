-- A message's lane: its aspect, the part of its type before the slash. A message whose receiver threw
-- holds only its own lane until heldUntil; the other lanes go on. So a failing billing message can't
-- hold an agent's stop.
ALTER TABLE actor_queue ADD COLUMN lane TEXT GENERATED ALWAYS AS (substr(type, 1, instr(type, '/') - 1)) VIRTUAL;
CREATE INDEX actor_queue_held ON actor_queue (lane, heldUntil) WHERE heldUntil IS NOT NULL;
