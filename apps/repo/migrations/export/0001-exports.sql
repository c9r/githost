-- A repository's export (design/export-restore.md): the one snapshot open, if any. `tops` holds
-- each exported table's highest rowid at its moment (JSON {table: rowid}); while it's open,
-- triggers save a row's first change into `_x_o_<table>`, and a table without rowids is copied
-- whole into `_x_c_<table>`. Those are made and dropped with the snapshot, so no migration names
-- them. Its packs are pinned against collection (export_pins), and `export_people` holds every
-- account id its rows name, so the `people` page can resolve them in order.
CREATE TABLE exports (
  export_id TEXT PRIMARY KEY,
  manifest TEXT NOT NULL,
  tops TEXT NOT NULL,
  until INTEGER NOT NULL
);

CREATE TABLE export_pins (
  key TEXT PRIMARY KEY
);

CREATE TABLE export_people (
  account_id INTEGER PRIMARY KEY
);
