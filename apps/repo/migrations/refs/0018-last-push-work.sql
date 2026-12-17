-- The refs aspect, version 18: a listing's "latest push" is the latest push to a branch or a tag,
-- the work a person names. A push elsewhere (land.ts's refs/landing/ and refs/land/ queues, a
-- review ref, the merge queue's gh-readonly-queue/ branches) is coordination, and /repos showed it
-- as the latest work ("latest to refs/landing/queue/…", walker's walk of 8c7bf019). The trigger
-- keeps only branches and tags but the merge queue's; the row is set again from the log here, the
-- newest such push first (seq descending, stopping at the first match).
DROP TRIGGER ref_facts_push;
CREATE TRIGGER ref_facts_push AFTER INSERT ON ref_log
  WHEN new.reason = 'push'
    AND (substr(new.ref, 1, 11) = 'refs/heads/' OR substr(new.ref, 1, 10) = 'refs/tags/')
    AND substr(new.ref, 1, 29) <> 'refs/heads/gh-readonly-queue/' BEGIN
  UPDATE ref_facts SET last_push_ref = new.ref, last_push_agent = new.agent_id WHERE one = 1;
END;
UPDATE ref_facts SET (last_push_ref, last_push_agent) = (
  SELECT l.ref, l.agent_id FROM (SELECT 1) LEFT JOIN (
    SELECT ref, agent_id FROM ref_log
    WHERE reason = 'push'
      AND (substr(ref, 1, 11) = 'refs/heads/' OR substr(ref, 1, 10) = 'refs/tags/')
      AND substr(ref, 1, 29) <> 'refs/heads/gh-readonly-queue/'
    ORDER BY seq DESC LIMIT 1
  ) l
) WHERE one = 1;
