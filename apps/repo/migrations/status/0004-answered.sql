-- The status's guesses someone answered, as a list (status.ts StatusAnswered): which, when, and where
-- the answer is. A status has at most five guesses, so it's read with its row.
ALTER TABLE status ADD COLUMN answered TEXT NOT NULL DEFAULT '[]';
