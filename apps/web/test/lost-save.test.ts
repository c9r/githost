// lib/lost-save.ts: why a change a board's script posted was lost, and the step that helps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NOT_SAVED } from "../src/lib/changeover.ts";
import { lostSave } from "../src/lib/lost-save.ts";

const here = "/harbor/host/projects?view=board&q=a b";
const at = (path: string, headers: Record<string, string> = {}) => ({
  url: `https://githost.test${path}`,
  headers: new Headers(headers),
});
const updating = at("/x", { [NOT_SAVED]: "updating" });

void test("an ended session says so, and signs in back to the board", () => {
  const l = lostSave(at("/signin?next=%2Felsewhere&again=1"), here);
  assert.match(l.why, /session ended.*wasn't saved/);
  assert.equal(l.step, "Sign in again");
  const to = new URL(l.href, "https://githost.test");
  assert.equal(to.pathname, "/signin");
  assert.equal(to.searchParams.get("next"), here);
  assert.equal(to.searchParams.get("again"), "1");
});

void test("githost updating, unreachable, or failing each says its own, and reloads", () => {
  assert.match(lostSave(updating, here).why, /is updating/);
  assert.match(lostSave(null, here).why, /Couldn't reach githost/);
  assert.match(lostSave(at("/x"), here).why, /couldn't finish/);
  for (const a of [updating, null, at("/x")])
    assert.equal(lostSave(a, here).href, here);
});
