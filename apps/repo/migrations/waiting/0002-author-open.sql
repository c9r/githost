-- An author's open pull requests, newest first: what an agent may be waiting on at a turn's end
-- (src/tenant/waiting/).
CREATE INDEX reviews_author_open ON reviews (author_id, updated_at)
  WHERE kind = 'pull' AND state = 'open';
