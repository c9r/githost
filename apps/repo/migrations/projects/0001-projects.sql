-- A Project's own tables (src/projects): the Project, its fields with their options and iterations,
-- its items with their content's facts, and their values. One object is one Project.
CREATE TABLE project (
  id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  owner_login TEXT NOT NULL,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('User', 'Organization')),
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  short_description TEXT,
  readme TEXT,
  public INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0, 1)),
  closed_at INTEGER,
  creator TEXT NOT NULL,
  base_role TEXT NOT NULL CHECK (base_role IN ('none', 'read', 'write', 'admin')),
  folder TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE fields (
  field_id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL UNIQUE,
  data_type TEXT NOT NULL,
  position INTEGER NOT NULL,
  -- An iteration field's start day and length: {startDay, duration}.
  config TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE field_options (
  field_id INTEGER NOT NULL,
  option_id TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  description TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (field_id, option_id)
);

CREATE TABLE field_iterations (
  field_id INTEGER NOT NULL,
  iteration_id TEXT NOT NULL,
  title TEXT NOT NULL,
  start_date TEXT NOT NULL,
  duration INTEGER NOT NULL,
  PRIMARY KEY (field_id, iteration_id)
);

-- An item: an issue or pull request by repository and number, with its facts as last told, or a
-- draft, whose title, body and assignees are its own (`facts` holds either, as JSON).
CREATE TABLE items (
  item_id INTEGER PRIMARY KEY AUTOINCREMENT,
  content_type TEXT NOT NULL CHECK (content_type IN ('Issue', 'PullRequest', 'DraftIssue')),
  repo_id INTEGER,
  number INTEGER,
  facts TEXT NOT NULL,
  title TEXT NOT NULL,
  position REAL NOT NULL,
  archived_at INTEGER,
  creator TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((content_type = 'DraftIssue') = (repo_id IS NULL))
);
CREATE UNIQUE INDEX items_content ON items (repo_id, number) WHERE repo_id IS NOT NULL;
CREATE INDEX items_position ON items (position, item_id);

CREATE TABLE item_values (
  item_id INTEGER NOT NULL,
  field_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'number', 'date', 'option', 'iteration')),
  text TEXT,
  number REAL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, field_id)
);
CREATE INDEX item_values_field ON item_values (field_id);
