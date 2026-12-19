-- The ledger in the order its books are added up (ledger-sql.ts selectBooks, booksAt): read through
-- this index, not sorted after the read.
CREATE INDEX Ledger_order ON Ledger (accountId, at, id);
