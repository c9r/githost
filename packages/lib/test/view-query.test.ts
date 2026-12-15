// The Projects page's written query (@githost/lib/view-query): what it parses, what it
// matches, how the shortcuts edit it, and what it says about a typo.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dayRange,
  hasQualifier,
  matcher,
  parseQuery,
  setQualifier,
  strangeKeys,
  toggleQualifier,
  type Item,
} from "../src/view-query.ts";

const ctx = { me: "ines", today: "2026-12-14" };
const item = (over: Partial<Item> = {}): Item => ({
  title: "Rate limit the push path",
  path: "issues/rate-limit.md",
  project: "billing",
  state: "doing",
  closed: false,
  assignees: ["@ines"],
  labels: ["bug", "push"],
  parent: { path: "issues/launch.md", title: "Launch the front door" },
  due: "2026-12-20",
  start: "2026-12-01",
  updated: "2026-12-13T10:00:00Z",
  fields: { priority: "high", estimate: "3" },
  ...over,
});
const ok = (q: string, it: Item = item()) => {
  const m = matcher(q, ctx);
  assert.deepEqual(m.query.errors, [], `${q}: no errors`);
  return m.test(it);
};

void test("an empty query matches everything", () => {
  assert.equal(ok(""), true);
  assert.equal(ok("   "), true);
});

void test("words and phrases match the title, case aside", () => {
  assert.equal(ok("rate PUSH"), true);
  assert.equal(ok('"rate limit"'), true);
  assert.equal(ok('"limit rate"'), false);
  assert.equal(ok("-rate"), false);
});

void test("is: open, closed, past-due", () => {
  assert.equal(ok("is:open"), true);
  assert.equal(ok("is:closed"), false);
  assert.equal(ok("is:closed", item({ closed: true })), true);
  assert.equal(ok("is:past-due"), false);
  assert.equal(ok("is:past-due", item({ due: "2026-12-10" })), true);
  assert.equal(
    ok("is:past-due", item({ due: "2026-12-10", closed: true })),
    false,
  );
  assert.equal(ok("-is:open"), false);
});

void test("assignee: matches as written, with @me and a leading @", () => {
  assert.equal(ok("assignee:@me"), true);
  assert.equal(ok("assignee:INES"), true);
  assert.equal(ok("assignees:@ines"), true);
  assert.equal(ok("assignee:noor"), false);
  assert.equal(ok("assignee:noor,ines"), true);
  assert.equal(
    matcher("assignee:@me", { me: undefined, today: ctx.today }).test(item()),
    false,
  );
});

void test("label:, a comma is OR, - negates, and space is AND", () => {
  assert.equal(ok("label:bug"), true);
  assert.equal(ok("label:ui,bug"), true);
  assert.equal(ok("label:bug label:ui"), false);
  assert.equal(ok("-label:wontfix"), true);
  assert.equal(ok("-label:bug"), false);
});

void test("has: and no:", () => {
  assert.equal(ok("has:due"), true);
  assert.equal(ok("no:assignee"), false);
  assert.equal(ok("no:assignee", item({ assignees: [] })), true);
  assert.equal(ok("has:priority"), true);
  assert.equal(ok("has:estimate,due"), true);
  assert.equal(ok("-has:due"), false);
});

void test("state:, and status: as its alias, match the state", () => {
  assert.equal(ok("state:doing"), true);
  assert.equal(ok("status:Doing"), true);
  assert.equal(ok("state:todo"), false);
});

void test("project: is the project and those below it", () => {
  assert.equal(ok("project:billing"), true);
  assert.equal(
    ok("project:billing", item({ project: "billing/regions" })),
    true,
  );
  assert.equal(ok("project:bill"), false);
});

void test("parent: by path or title", () => {
  assert.equal(ok("parent:issues/launch.md"), true);
  assert.equal(ok('parent:"Launch the front door"'), true);
  assert.equal(ok("parent:other.md"), false);
});

void test("any front-matter key, and numbers compared", () => {
  assert.equal(ok("priority:high"), true);
  assert.equal(ok("priority:low"), false);
  assert.equal(ok("estimate:>2"), true);
  assert.equal(ok("estimate:>3"), false);
  assert.equal(ok("estimate:>=3"), true);
  assert.equal(ok("estimate:1..3"), true);
  assert.equal(ok("estimate:4..*"), false);
});

void test("dates: days, comparisons, ranges, @today with offsets", () => {
  assert.equal(ok("due:2026-12-20"), true);
  assert.equal(ok("due:<@today+7d"), true); // 12-20 < 12-21
  assert.equal(ok("due:<@today+6d"), false); // 12-20 is not before 12-20
  assert.equal(ok("due:<=@today+6d"), true);
  assert.equal(ok("due:>@today"), true);
  assert.equal(ok("due:2026-12"), true);
  assert.equal(ok("due:2027-q1"), false);
  assert.equal(ok("due:2026-12-15..2026-12-20"), true);
  assert.equal(ok("updated:>=@today-1d"), true);
  assert.equal(ok("updated:>@today-1d"), false);
  assert.equal(ok("due:<@today", item({ due: null })), false);
});

void test("dayRange reads months, quarters and moving dates", () => {
  assert.deepEqual(dayRange("2026-12", ctx.today), {
    lo: "2026-12-01",
    hi: "2027-01-01",
  });
  assert.deepEqual(dayRange("2027-Q1", ctx.today), {
    lo: "2027-01-01",
    hi: "2027-04-01",
  });
  assert.deepEqual(dayRange("@this-quarter", ctx.today), {
    lo: "2026-10-01",
    hi: "2027-01-01",
  });
  assert.deepEqual(dayRange("@today+2w", ctx.today), {
    lo: "2026-12-28",
    hi: "2026-12-29",
  });
  assert.deepEqual(dayRange("@today+1m", "2026-01-31"), {
    lo: "2026-02-28",
    hi: "2026-03-01",
  });
  assert.equal(dayRange("2026-02-30", ctx.today), undefined);
  assert.equal(dayRange("tomorrow", ctx.today), undefined);
});

void test("during: matches a span that overlaps the range, or one date in it", () => {
  assert.equal(ok("during:2026-12"), true);
  assert.equal(ok("during:2026-11-01..2026-12-01"), true); // starts on the range's last day
  assert.equal(ok("during:2026-11"), false);
  assert.equal(ok("during:@this-quarter"), true);
  assert.equal(ok("during:2026-12-25..*", item({ start: null })), false);
  assert.equal(ok("during:2026-12-20..*", item({ start: null })), true);
  assert.equal(ok("during:2026-12", item({ start: null, due: null })), false);
});

void test("sort: is lifted out for Display, not a filter", () => {
  const q = parseQuery("is:open sort:due");
  assert.equal(q.sort, "due");
  assert.equal(q.terms.length, 1);
});

void test("a malformed token is an error, and the rest still applies", () => {
  const m = matcher("label:bug is:opne due:<tomorow", ctx);
  assert.deepEqual(
    m.query.errors.map((e) => e.token),
    ["is:opne", "due:<tomorow"],
  );
  assert.match(m.query.errors[0]!.message, /open, closed or past-due/);
  assert.equal(m.query.errors[0]!.start, 10);
  assert.equal(m.test(item()), true);
  assert.equal(m.test(item({ labels: [] })), false);
  assert.deepEqual(
    parseQuery('label:"bug').errors.map((e) => e.message),
    ["A quote isn't closed."],
  );
  assert.deepEqual(
    parseQuery("label:").errors.map((e) => e.message),
    ["`label:` needs a value."],
  );
});

void test("a key nothing has is a hint, not an error", () => {
  const q = parseQuery("labl:bug has:estimat priority:high");
  assert.deepEqual(q.errors, []);
  assert.deepEqual(
    strangeKeys(q, ["priority", "estimate"]).map((s) => [s.key, s.suggest]),
    [
      ["labl", "label"],
      ["estimat", "estimate"],
    ],
  );
  assert.equal(matcher("labl:bug", ctx).test(item()), false);
});

void test("the shortcuts edit one qualifier and keep the rest as written", () => {
  assert.equal(
    setQualifier("is:open label:bug", "label", "ui"),
    "is:open label:ui",
  );
  assert.equal(
    setQualifier("is:open label:bug -label:x", "label", null),
    "is:open -label:x",
  );
  assert.equal(
    setQualifier("", "project", "billing/regions"),
    "project:billing/regions",
  );
  assert.equal(
    setQualifier("is:open", "label", "needs review"),
    'is:open label:"needs review"',
  );
  assert.equal(
    setQualifier('"rate limit"  assignees:noor', "assignee", "ines"),
    '"rate limit" assignee:ines',
  );
  assert.equal(
    toggleQualifier("is:open", "assignee", "@me"),
    "is:open assignee:@me",
  );
  assert.equal(
    toggleQualifier("is:open assignee:@me", "assignee", "@me"),
    "is:open",
  );
  assert.equal(hasQualifier("label:ui,bug", "labels", "BUG"), true);
  assert.equal(hasQualifier("-label:bug", "label", "bug"), false);
});

void test("applies the first TERMS_MAX terms and VALUES_MAX values a term, and says so", () => {
  const many = Array.from({ length: 40 }, (_, i) => "-w" + String(i)).join(" ");
  const q = parseQuery(many);
  assert.equal(q.terms.length, 32);
  assert.ok(
    q.errors.some((e) => e.message === "Only the first 32 terms apply."),
  );
  const labels =
    "label:" + Array.from({ length: 25 }, (_, i) => "l" + String(i)).join(",");
  const l = parseQuery(labels);
  const t = l.terms[0];
  assert.ok(
    t?.kind === "field" && t.cmp.op === "eq" && t.cmp.values.length === 20,
  );
  assert.ok(
    l.errors.some((e) => e.message === "Only the first 20 values apply."),
  );
  // Matching is unchanged, case and @me included.
  const m = matcher("Label:BUG assignee:@ME", ctx);
  assert.equal(m.test(item({ labels: ["bug"], assignees: ["Ines"] })), true);
  assert.equal(m.test(item({ labels: ["bug"], assignees: ["bob"] })), false);
});
