-- Account aspect "account" v7 (V2-3, program agents-tree.md "Retiring hands back"): a retired
-- agent. retired_at: when (it's revoked too, and never restored). retire: the hand-back's state,
-- JSON {by, to, started_at, phase: "children" | "work" | "done", after, handed, items}, worked a
-- bounded page per alarm (api/retire.ts).
ALTER TABLE account ADD COLUMN retired_at INTEGER;
ALTER TABLE account ADD COLUMN retire TEXT;
