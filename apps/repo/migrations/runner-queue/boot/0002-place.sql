-- RunnerQueue aspect "boot" v2 (src/runner-queue/boot/boot-sql.ts): until when a `container` runner holds a
-- place among its owner's agents running at once (the Tenant's places, kind "session"); null when it
-- holds none. Taken before it boots for a session, renewed by its reports, given back as it ends.
ALTER TABLE boot ADD COLUMN place_until INTEGER;
