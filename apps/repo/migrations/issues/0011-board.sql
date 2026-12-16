-- A numbered issue's place on the repository's board (projects-ux, 2026-12-16), kept here as the
-- rest of a numbered issue is, like GitHub Projects' Status field; an issue file keeps its own in
-- its front matter. board_state: the column it was moved to, null for none (an open issue then
-- stands in the board's first open column, a closed one in its closed column); a close or reopen
-- clears it, so the card follows. board_rank: its order in the column, a number as written, as a file's rank is.
ALTER TABLE issues ADD COLUMN board_state TEXT;
ALTER TABLE issues ADD COLUMN board_rank TEXT;
