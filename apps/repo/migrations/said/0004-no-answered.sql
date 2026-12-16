-- Nobody answers a status's guesses through githost any more (a person comments on its issue), so
-- nothing marks them.
ALTER TABLE said DROP COLUMN answered;
