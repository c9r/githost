-- An iteration field's iterations by title, case aside, so a filter naming an iteration by its title
-- finds one outside the window a Project keeps while awake with one point read
-- (projects-sql.ts fieldsTitled).
CREATE INDEX field_iterations_title ON field_iterations (field_id, title COLLATE NOCASE);
