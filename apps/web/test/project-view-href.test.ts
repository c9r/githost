// A Project view's address (lib/projects/view-href.ts): the overrides the view menu and the table's
// "+" put in it, read back, and dropped where they equal the saved view.
import { test } from "node:test";
import assert from "node:assert/strict";
import { viewHref } from "../src/lib/projects/view-href.ts";

const at = (q: string) =>
  viewHref(new URL("https://h.test/orgs/acme/projects/1/views/2" + q));

void test("the fields a view shows ride the address, in order, and none is none", () => {
  assert.deepEqual(at("?fields=3,1,3").overrides.visibleFields, [3, 1]);
  assert.deepEqual(at("?fields=none").overrides.visibleFields, []);
  assert.equal(at("?fields=3,x").overrides.visibleFields, undefined);
  assert.equal(at("?fields=3,1").unsaved, true);
  assert.equal(
    at("").with({ visibleFields: [4, 5] }),
    "/orgs/acme/projects/1/views/2?fields=4%2C5",
  );
});

void test("sort=none clears the view's sort, and round-trips", () => {
  const h = at("?sort=none");
  assert.deepEqual(h.overrides.sortBy, []);
  assert.equal(h.unsaved, true);
  assert.equal(h.with({}), "/orgs/acme/projects/1/views/2?sort=none");
  assert.deepEqual(at("?sort=4:desc").overrides.sortBy, [
    { fieldId: 4, direction: "desc" },
  ]);
});

void test("a slice and sums ride the address; the slice's value is never an unsaved change", () => {
  const h = at("?slice=7&value=t%3Aa%3A+b&sums=count,4");
  assert.equal(h.overrides.sliceBy, 7);
  assert.equal(h.overrides.sliceValue, "t:a: b");
  assert.deepEqual(h.overrides.fieldSums, { count: true, fields: [4] });
  assert.deepEqual(at(h.with({}).slice(h.base.length)).overrides, h.overrides);
  const q = h.query();
  assert.deepEqual(
    [q.sliceBy, q.slice, q.fieldSums],
    [{ field: 7 }, "t:a: b", { count: true, fields: [4] }],
  );
  const only = at("?value=abc");
  assert.equal(only.unsaved, false);
  assert.equal(only.saved(), only.base);
});

void test("a later page of groups rides the address, read by the grid and the roadmap, never an unsaved change", () => {
  const h = at("?group=7&groups=RzoyMA");
  const window = { from: "2026-01-01", to: "2026-12-31" };
  const page = { groups: { after: "RzoyMA" } };
  assert.deepEqual(h.query().page, page);
  assert.deepEqual(h.roadmapQuery(window).page, page);
  assert.equal(at("?groups=RzoyMA").unsaved, false);
  assert.equal(at("").groupsAt("RzoyMA"), h.base + "?groups=RzoyMA");
  assert.equal(h.groupsAt(undefined), h.base + "?group=7");
  // A write, a group's Show more and a zoom come back to the same groups.
  assert.equal(h.with({}), h.base + "?group=7&groups=RzoyMA");
  assert.match(h.with({ zoom: "year" }), /groups=RzoyMA/);
  assert.match(
    h.loadMore({ group: "g", column: "all", after: "c" }),
    /groups=RzoyMA&more=g%3Aall%3Ac$/,
  );
  // Another filter or grouping has other groups: its first page.
  assert.doesNotMatch(h.with({ filter: "is:open" }), /groups=/);
  assert.doesNotMatch(h.with({ groupBy: [8] }), /groups=/);
  assert.equal(at("?groups=a%20b").groups, undefined);
});

void test("slice=none and sums=none turn the view's own off; what doesn't parse is left out", () => {
  const none = at("?slice=none&sums=none");
  assert.equal(none.overrides.sliceBy, null);
  assert.deepEqual(none.overrides.fieldSums, { count: false, fields: [] });
  assert.equal(none.unsaved, true);
  assert.equal(none.with({}), none.base + "?slice=none&sums=none");
  const bad = at("?slice=x&sums=4,x");
  assert.equal(bad.overrides.sliceBy, undefined);
  assert.equal(bad.overrides.fieldSums, undefined);
});
