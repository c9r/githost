-- Its guesses someone answered, as a list (said.ts SaidAnswered), as the Tenant's status.answered.
ALTER TABLE said ADD COLUMN answered TEXT NOT NULL DEFAULT '[]';
