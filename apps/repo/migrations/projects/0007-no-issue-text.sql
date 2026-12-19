-- An item keeps what a Project sorts, filters and draws of its issue or pull request, and never its
-- text: a copy went on showing words since taken out of the issue. The text is read from the issue's
-- own repository when it's asked for (GET /items/texts). A draft's text lives only here, and stays.
UPDATE items SET facts = json_remove(facts, '$.body') WHERE content_type <> 'DraftIssue';
