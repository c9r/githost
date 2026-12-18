-- The issues-decisions aspect: decisions are gone, and so are their timeline items in issues'
-- issue_events (event 'decision'), as nothing reads them.
-- carried: nothing, on purpose. Each said what happened to a decision on the issue or pull request (asked,
-- handed on, taken back, decided, reopened, withdrawn or restored), who held it then, and who did it.
DELETE FROM issue_events WHERE event = 'decision';
