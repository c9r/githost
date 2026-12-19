-- What every member of the owning organization may do on this Project, changed: an entry beside the
-- collaborators' (0001), in the act that changed it.
CREATE TRIGGER audit_project_base_au AFTER UPDATE OF base_role ON project WHEN old.base_role IS NOT new.base_role BEGIN
  INSERT INTO audit_entry VALUES ('base-role', 'everyone', new.owner_id, 'project', new.id,
    CASE WHEN old.base_role = 'none' THEN NULL ELSE json_object('role', old.base_role) END,
    CASE WHEN new.base_role = 'none' THEN NULL ELSE json_object('role', new.base_role) END);
END;
