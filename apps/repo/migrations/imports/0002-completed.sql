-- The imports aspect, version 2: an import outlives its first complete. `size` is the completed
-- object's (null while the upload is open), and `receive` the receive a complete has open for it.
-- The row goes only when a commit applied it, or at `until` (imports/expire deletes the object
-- then, or aborts the upload): a refusal or a failure leaves the upload to complete again.
ALTER TABLE imports ADD COLUMN size INTEGER;
ALTER TABLE imports ADD COLUMN receive TEXT;
