-- The mirror's outbox (src/mirror.ts): keys of rows changed since they last reached the DO's D1
-- read copy. A writer DO (Registry, Index) applies this as aspect "mirror", version 1.
CREATE TABLE IF NOT EXISTS mirror_outbox (n INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, k TEXT NOT NULL, UNIQUE (tbl, k));
