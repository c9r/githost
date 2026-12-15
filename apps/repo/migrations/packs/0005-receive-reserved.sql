-- What a push reserved at the Tenant before its size was known (git-receive.ts pushReservation):
-- a pack stored bigger than it reserves the rest at commit, or is refused. Null: a receive sized
-- otherwise (an import's completed object, a merge's or a fork's own).
ALTER TABLE receives ADD COLUMN reserved INTEGER;
