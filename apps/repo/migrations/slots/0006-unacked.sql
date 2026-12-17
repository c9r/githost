-- What fired and isn't acknowledged: the channel's ready set, a hello's count and the wake's causes
-- read through it, so their cost follows live state and not the slots history kept (MECHANISMS.md
-- rule 4). Queries name it (INDEXED BY) and drive from it.
CREATE INDEX slots_unacked ON slots (key) WHERE fired IS NOT NULL AND (delivered IS NULL OR delivered != fired);
