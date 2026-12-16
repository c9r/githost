-- What the agent said became of the guesses it stopped making (status.ts StatusSettled): which, whether
-- it was confirmed, found wrong or no longer mattered, how it knows, and when. Kept on the status that
-- made the guess, beside what others answered (answered).
ALTER TABLE status ADD COLUMN settled TEXT NOT NULL DEFAULT '[]';
