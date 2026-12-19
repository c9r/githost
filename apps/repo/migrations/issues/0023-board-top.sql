-- The top of a repository's own order (record-top.ts, GET /record/top): open numbered issues by
-- their column and their rank as a number (the board's NUMERIC test), so Home's "What comes first" seeks the first
-- few instead of reading the whole board. record-top.ts's ISSUES_INDEX is this text.
CREATE INDEX issues_board_top ON issues (COALESCE(board_state, 'open'), (CASE WHEN ((CASE WHEN substr(board_rank, 1, 1) = '-' THEN substr(board_rank, 2) ELSE board_rank END) GLOB '[0-9]*' AND (CASE WHEN substr(board_rank, 1, 1) = '-' THEN substr(board_rank, 2) ELSE board_rank END) NOT GLOB '*[^0-9.]*' AND board_rank NOT GLOB '*.*.*' AND board_rank NOT GLOB '*.') THEN CAST(board_rank AS REAL) END), number) WHERE state = 'open' AND is_pull = 0;
