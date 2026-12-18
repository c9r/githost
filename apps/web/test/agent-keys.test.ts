// What an agent's page shows of what it may use (src/lib/account/agent-keys.ts): its keys by repository, each with
// its own page to change it on; refused, left out.
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { shownOf } from "../src/lib/account/agent-keys.ts";

const given = (name: string, number: number, lastUsedAt: number | null) => ({
  key: "r12." + String(number),
  number,
  name,
  hosts: ["api.example.test"],
  givenBy: 5,
  givenByLogin: "rhea",
  givenAt: 1_000,
  until: null,
  lastUsedAt,
});

void test("each key is a row with its repository, who gave it, when it was last used, and its own page", () => {
  const shown = shownOf({
    repos: [
      {
        repoId: 12,
        fullName: "rhea/ledger",
        mayTakeAway: true,
        keys: [given("SITE_TOKEN", 7, 2_000), given("MAPS_KEY", 3, null)],
      },
      {
        repoId: 13,
        fullName: null,
        mayTakeAway: null,
        keys: [given("GONE", 1, null)],
      },
    ],
    next: 13,
  });
  deepStrictEqual(
    shown.keys?.map((k) => [
      k.name,
      k.repository,
      k.href,
      k.givenBy,
      k.lastUsedAt,
    ]),
    [
      ["MAPS_KEY", "rhea/ledger", "/rhea/ledger/settings/keys/3", "rhea", null],
      [
        "SITE_TOKEN",
        "rhea/ledger",
        "/rhea/ledger/settings/keys/7",
        "rhea",
        2_000,
      ],
      ["GONE", null, null, "rhea", null],
    ],
  );
  strictEqual(shown.next, 13);
});

void test("a refused read leaves the keys out", () => {
  deepStrictEqual(shownOf(null), { keys: null, next: null });
});
