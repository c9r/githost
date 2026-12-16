-- Sending the audit log's copies to the owner's Tenant (keys-audit.ts), a page each time the object's alarm
-- goes off: how many tries in a row have failed, which sets the wait before the next. A purge waits until
-- every copy has arrived.
CREATE TABLE keys_audit_send (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  failed INTEGER NOT NULL
);
