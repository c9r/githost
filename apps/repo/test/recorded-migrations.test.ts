// A Repo records each migration it applies, by aspect and version, and every export of it names them
// (manifest.json's `migrations`). A restore refuses an export naming a migration this githost doesn't
// have (restore-sql.ts versionRefusal), so a migration that leaves the list or changes its number makes
// every backup taken before that unrestorable. recorded-migrations.json lists the versions a deployed
// githost may have recorded: anything on main may be deployed. A key is added when its migration lands
// and is never taken out; an aspect whose code goes keeps its list in retired-migrations.ts.
import { describe, expect, it } from "vitest";
import { versionRefusal } from "../src/export/restore-sql.ts";
import { MIGRATIONS } from "../src/repo/repo-domain.ts";
import recorded from "./recorded-migrations.json";

const keys = MIGRATIONS.map((m) => m.aspect + "/" + String(m.version));

describe("recorded migrations", () => {
  it("a restore takes an export naming every version a deployed githost may have recorded", () => {
    expect(
      versionRefusal({ migrations: recorded.repo, tables: [] }, MIGRATIONS),
    ).toBeUndefined();
  });

  it("lists every migration on main, so a deploy can't record one this file doesn't hold", () => {
    const missing = keys.filter((k) => !recorded.repo.includes(k));
    expect(missing, "add these to recorded-migrations.json").toEqual([]);
  });
});
