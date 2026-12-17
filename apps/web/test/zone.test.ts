// The reader's zone per request (lib/zone.ts): which zones are taken, and which requests a stranger's
// cached page may still answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { moment } from "../src/lib/format.ts";
import {
  knownZone,
  onlyZoneCookie,
  runInZone,
  zoneOf,
} from "../src/lib/zone.ts";

const dec3 = Date.UTC(2026, 11, 3, 14, 3);

void test("a zone is taken only when the runtime knows it", () => {
  assert.equal(knownZone("America/Los_Angeles"), "America/Los_Angeles");
  assert.equal(knownZone("UTC"), "UTC");
  assert.equal(knownZone("Mars/Olympus"), undefined);
  assert.equal(knownZone("<script>"), undefined);
  assert.equal(knownZone(""), undefined);
  assert.equal(knownZone(undefined), undefined);
});

void test("the cookie's zone first, then Cloudflare's guess", () => {
  assert.equal(
    zoneOf("America%2FLos_Angeles", "Europe/Berlin"),
    "America/Los_Angeles",
  );
  assert.equal(zoneOf(undefined, "Europe/Berlin"), "Europe/Berlin");
  assert.equal(zoneOf("%E0%A4%A", "Europe/Berlin"), "Europe/Berlin");
  assert.equal(zoneOf("nowhere", undefined), undefined);
});

void test("the zone cookie alone keeps a stranger's page cacheable; any other cookie doesn't", () => {
  assert.equal(onlyZoneCookie(null), true);
  assert.equal(onlyZoneCookie("tz=America%2FLos_Angeles"), true);
  assert.equal(onlyZoneCookie("tz=Europe%2FBerlin; tz=UTC"), true);
  assert.equal(onlyZoneCookie("tz=UTC; bm=abc"), false);
  assert.equal(onlyZoneCookie("tzx=1"), false);
});

void test("each request's zone stays its own across awaits", async () => {
  const read = (zone: string | undefined) =>
    runInZone({ zone }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return moment(dec3, dec3);
    });
  const [la, tokyo, none] = await Promise.all([
    read("America/Los_Angeles"),
    read("Asia/Tokyo"),
    read(undefined),
  ]);
  assert.equal(la, "Dec 3, 2026, 6:03 AM PST");
  assert.equal(tokyo, "Dec 3, 2026, 11:03 PM GMT+9");
  assert.equal(none, "just now");
});
