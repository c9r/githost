-- What fired and isn't acknowledged: the channel's ready set, a hello's count and the wake's causes
-- read through it, so their cost follows live state and not the slots history kept (MECHANISMS.md
-- rule 4). Queries name it (INDEXED BY) and drive from it, oldest first by the slot's newest event,
-- so their order comes from it and nothing sorts.
CREATE INDEX slots_unacked ON slots (at, key) WHERE fired IS NOT NULL AND (delivered IS NULL OR delivered != fired);
