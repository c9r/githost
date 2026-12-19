-- An iteration field's iterations by when they start, so the window a Project keeps while awake (the
-- active ones, the next upcoming, the last completed) is read in that order with a LIMIT, not by
-- reading every iteration the field ever had (projects-sql.ts keptIterationsOf).
CREATE INDEX field_iterations_start ON field_iterations (field_id, start_date, iteration_id);
