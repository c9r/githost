-- A whole cover built as a flight (packs/cover-ops.ts, program cover-flight.md): its key is its parts'
-- prefix, `<repo>/cover-<ms>-<uuid>`, its parts after the first `flight_size` bytes each, and, once
-- ready, how many there are (`parts`): concat reads each with one get, and collect deletes each.
-- NULL for a cover stored whole.
ALTER TABLE pack_covers ADD COLUMN flight_size INTEGER;
ALTER TABLE pack_covers ADD COLUMN parts INTEGER;
