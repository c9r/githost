-- The deployments aspect, version 1: GitHub's environments, deployments and deployment statuses.
-- Ids are never reused (AUTOINCREMENT), as GitHub's aren't. Environment names compare without case,
-- as GitHub's do; a deployment and a status keep the name as it was written.
CREATE TABLE environments (
  environment_id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE deployments (
  deployment_id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL,
  sha TEXT NOT NULL,
  ref TEXT NOT NULL,
  task TEXT NOT NULL,
  -- The payload as JSON: an object or a string, as it was sent.
  payload TEXT NOT NULL,
  -- Where it is now (a status may move it), and where it was first made for.
  environment TEXT NOT NULL COLLATE NOCASE,
  original_environment TEXT NOT NULL,
  description TEXT NOT NULL,
  creator_id INTEGER NOT NULL,
  creator_owner_id INTEGER,
  transient INTEGER NOT NULL,
  production INTEGER NOT NULL,
  -- Its newest status's state, null before any: GitHub keeps the current state on the deployment.
  state TEXT CHECK (
    state IN ('error', 'failure', 'inactive', 'in_progress', 'queued', 'pending', 'success')
  ),
  -- Its newest status's environment_url, description and log_url, '' before any: what the page and
  -- the instance's line show without reading the statuses.
  environment_url TEXT NOT NULL DEFAULT '',
  status_description TEXT NOT NULL DEFAULT '',
  log_url TEXT NOT NULL DEFAULT '',
  statuses INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- An environment's deployments newest first (the page, auto_inactive, journey 10's last deploy).
CREATE INDEX deployments_environment ON deployments (environment, deployment_id);
CREATE INDEX deployments_sha ON deployments (sha, deployment_id);

CREATE TABLE deployment_statuses (
  status_id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL,
  deployment_id INTEGER NOT NULL REFERENCES deployments (deployment_id),
  state TEXT NOT NULL CHECK (
    state IN ('error', 'failure', 'inactive', 'in_progress', 'queued', 'pending', 'success')
  ),
  description TEXT NOT NULL,
  environment TEXT NOT NULL,
  target_url TEXT NOT NULL,
  log_url TEXT NOT NULL,
  environment_url TEXT NOT NULL,
  creator_id INTEGER NOT NULL,
  creator_owner_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX deployment_statuses_deployment ON deployment_statuses (deployment_id, status_id);
