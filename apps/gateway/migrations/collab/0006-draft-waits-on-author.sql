-- Repo aspect "collab" v6: a draft pull request waits on its author (pulls/store.ts waitingOn),
-- not its reviewers. Open drafts stored before that read `reviewers`: rewrite them to what
-- waitingOn now returns, so GET pull is right at once, and mark every draft dirty so the review
-- index gets the row again, now carrying `draft` (index rows sent before it have no `draft`, read
-- as not a draft; only drafts need sending again). One statement each, in this DO: no subrequests.
UPDATE reviews SET waiting_on = json_object('kind', 'author', 'logins', json_array(author))
  WHERE draft = 1 AND state NOT IN ('merged', 'closed');
UPDATE reviews SET dirty = dirty + 1 WHERE draft = 1;
