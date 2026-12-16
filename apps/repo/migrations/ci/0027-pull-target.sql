-- The ci aspect, version 27: pull_request_target allowed (ci-target-ops.ts). One row once an admin
-- has set it; none reads as not allowed, which holds its runs in a public repository (GitHub's
-- default since December 2026). A private repository runs them whatever it says.

CREATE TABLE ci_pull_target (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  allowed INTEGER NOT NULL
);
