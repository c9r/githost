-- The item's Status in its Project (its option's id and name), as the Project last told it: so an
-- issue's `projectItems` answers gh's `fieldValueByName(name: "Status")` without opening each
-- Project. Told when a write sets or clears it, and with each facts message's answer. A renamed
-- option reaches it at the item's next change.
ALTER TABLE project_items ADD COLUMN status_option TEXT;
ALTER TABLE project_items ADD COLUMN status_name TEXT;
