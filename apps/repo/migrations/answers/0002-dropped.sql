-- The answers aspect, version 2, its last: decision files are gone, and with them what followed an
-- answer (record/15 dropped these tables on every object that had them). The aspect keeps its list
-- (src/retired-migrations.ts) so an object, or an export, that recorded answers/1 is still this
-- githost's, and a new object makes and drops them in one start.
DROP TABLE IF EXISTS answer_replies;
DROP TABLE IF EXISTS answer_told;
DROP TABLE IF EXISTS answers;
