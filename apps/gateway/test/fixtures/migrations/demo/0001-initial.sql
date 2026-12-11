-- A test migration (test/migrate.test.ts).
CREATE TABLE demo (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE INDEX demo_name ON demo(name);
