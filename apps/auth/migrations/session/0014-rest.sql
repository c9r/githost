-- How its turns end against its agent's goal (MECHANISMS.md, "The goal"), as githost's plugin says:
-- the nudges given at a turn's end, and how many of them got work done.
ALTER TABLE Session ADD COLUMN nudges INTEGER NOT NULL DEFAULT 0 CHECK (nudges >= 0);
ALTER TABLE Session ADD COLUMN nudgesWorked INTEGER NOT NULL DEFAULT 0 CHECK (nudgesWorked >= 0);
-- Its last rest with the goal unmet, and what it rested on (session.ts Rest); NULL before one.
ALTER TABLE Session ADD COLUMN rest TEXT;
