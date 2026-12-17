import assert from "node:assert/strict";
import { test } from "node:test";
import { zoneNames, zoneOf } from "./zone.ts";

const reach =
  (...names: string[]) =>
  (name: string) =>
    Promise.resolve(
      names
        .filter((n) => n === name)
        .map((n) => ({
          id: `zone of ${n}`,
          name: n,
          account: { id: `account of ${n}` },
        })),
    );

void test("a hostname's possible zones, longest first", () => {
  assert.deepEqual(zoneNames("git.example.co.uk"), [
    "git.example.co.uk",
    "example.co.uk",
    "co.uk",
  ]);
});

void test("the zone is the longest the sign-in reaches", async () => {
  const name = async (host: string, ...zones: string[]) =>
    (await zoneOf(host, reach(...zones)))?.name;
  assert.equal(await name("githost.ai", "githost.ai"), "githost.ai");
  assert.equal(
    await name("git.example.co.uk", "example.co.uk"),
    "example.co.uk",
  );
  assert.equal(
    await name("code.team.example.com", "example.com", "team.example.com"),
    "team.example.com",
  );
  assert.equal(await name("git.example.com", "example.org"), undefined);
});
