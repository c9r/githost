-- The pulls-decisions aspect: decisions are gone, so no review is given through one, and pulls'
-- reviews no longer keep who handed one on (pulls/0003's column).
-- carried: nothing, on purpose. It held the ids of the accounts that had handed the review on. The review,
-- its verdict and its author stay.
ALTER TABLE reviews DROP COLUMN delegated_by;
