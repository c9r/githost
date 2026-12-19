// Home's opening line (lib/home/answer.ts): what's wrong first, one entry a cause, and never "all is
// well" from something that couldn't be read.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  answerOf,
  troublesOf,
  usualOf,
  type Incident,
} from "../src/lib/home/answer.ts";
import type { Spend, Stops } from "@githost/rest/home";
import {
  failingOf,
  failingTitle,
  type Failing,
} from "../src/lib/home/failing.ts";

const incident = (
  cause: string,
  n: number,
  about: Partial<Incident["about"]> = {},
  by_itself = false,
): Incident => ({
  owner: "harbor",
  cause,
  about: {
    type: "Bot",
    login: "harbor/launch-lead",
    id: "7",
    html_url: null,
    ...about,
  },
  since: "2026-12-18T06:00:00Z",
  until: by_itself ? "2026-12-18T22:00:00Z" : null,
  next: { act: by_itself ? "wait" : "restart", by_itself },
  agents_count: n,
  agents_url: "",
});
const stops = (
  incidents: Incident[],
  left_out: Stops["left_out"] = [],
): Stops => ({
  as_of: "2026-12-18T17:00:00Z",
  incidents_count: incidents.length,
  agents_count: incidents.reduce((n, i) => n + i.agents_count, 0),
  filling: [],
  incidents,
  left_out,
});
const spend = (
  before: number[],
  today: number,
  since = "2026-12-01T00:00:00Z",
): Spend => ({
  as_of: "2026-12-18T17:00:00Z",
  time_zone: "UTC",
  since,
  basis: "estimate",
  today_usd: today,
  days: [...before, today].map((usd, i) => ({
    date: `2026-12-${String(11 + i)}`,
    usd,
  })),
  left_usd: null,
  runs_out_at: null,
  unlimited_agents_count: 0,
  filling: [],
  leads: [],
  left_out: [],
});
const WEEK = [4, 5, 4.6, 4.8, 4.2, 4.6, 14];
const say = (
  s: Stops | null,
  sp: Spend | null = spend(WEEK, 2),
  anyAgents = true,
) => {
  const a = answerOf({
    stops: s,
    spend: sp,
    troubles: s === null ? [] : troublesOf(s, "mara"),
    anyAgents,
  });
  return `${a.lead}|${a.rest}`;
};

void test("a spent budget is one thing, however many agents it stopped, and says only what the read knows", () => {
  const s = stops([incident("budget", 21)]);
  assert.equal(say(s), "21 agents are out of budget.|");
  const [t] = troublesOf(s, "mara");
  assert.match(t!.detail!, /^The money comes from launch-lead\. They go on/);
  assert.deepEqual(t!.act, { kind: "fund", agent: "harbor/launch-lead" });
  const [own] = troublesOf(
    stops([incident("budget", 1, { type: "User", login: "mara" })]),
    "mara",
  );
  assert.equal(own!.title, "An agent is out of budget");
  assert.match(own!.detail!, /^The money comes from you\. It goes on/);
  const [org] = troublesOf(
    stops([incident("budget", 1, { type: "Organization", login: "harbor" })]),
    "mara",
  );
  assert.match(org!.detail!, /^The money comes from harbor\. It goes on/);
});

void test("the cause leads, spend far past usual joins it, and the rest is one clause", () => {
  const fixer = { login: "jun/fixer" };
  assert.equal(
    say(stops([incident("turn-refused", 1, fixer)]), spend(WEEK, 14.1)),
    "fixer stopped: Claude refused its last turn. Spend is three times the usual.|",
  );
  assert.equal(
    say(
      stops([
        incident("limit", 9, {}, true),
        incident("budget", 5),
        incident("start-failed", 1, fixer),
        incident("wake-refused", 1, fixer),
      ]),
    ),
    "5 agents are out of budget, and fixer couldn’t start.|",
  );
});

void test("what githost puts right by itself asks nothing and says when", () => {
  const [t] = troublesOf(stops([incident("limit", 9, {}, true)]), "mara");
  assert.equal(t!.act, null);
  assert.equal(t!.until, Date.parse("2026-12-18T22:00:00Z"));
  assert.match(t!.detail!, /carry on by themselves/);
});

void test("with nothing wrong it says what it knows and stops there", () => {
  assert.equal(
    say(stops([])),
    "None of your agents is stuck.|Spend is within the usual.",
  );
  assert.equal(say(stops([]), null), "None of your agents is stuck.|");
  assert.equal(
    say(stops([]), spend(WEEK, 14.1)),
    "Spend is three times the usual.|None of your agents is stuck.",
  );
  assert.equal(say(stops([]), null, false), "No agents at work yet.|");
});

void test("a read that failed is said, and never counts as nothing wrong", () => {
  assert.match(say(null), /^Home couldn’t read how your agents are doing/);
  const out = [{ owner: "kestrel", reason: "unread" as const }];
  assert.equal(
    say(stops([], out)),
    "kestrel’s agents couldn’t be read just now.|None of the others is stuck.",
  );
  assert.equal(
    say(stops([incident("budget", 21)], out)),
    "21 agents are out of budget.|kestrel’s agents couldn’t be read just now.",
  );
});

void test("there's no usual day until seven whole ones are counted", () => {
  assert.equal(usualOf(spend(WEEK, 14, "2026-12-11T09:00:00Z")), null);
  assert.equal(usualOf(spend(WEEK, 14, "2026-12-10T09:00:00Z"))?.usd, 4.6);
  assert.equal(usualOf(spend([0, 0, 0, 0, 0, 0, 3], 9)), null);
  // A few cents is never three times anything worth saying.
  const cents = [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1];
  assert.equal(usualOf(spend(cents, 0.4))?.high, false);
});

const failing = (
  repo: string,
  since: number,
  on: Failing["on"] = null,
): Failing => ({
  repo,
  branch: "main",
  since,
  check: { name: "test", url: null, run: 12 },
  on,
  checking: false,
});

void test("a failing default branch leads, before what stopped agents, and the rest is counted", () => {
  const a = answerOf({
    stops: stops([incident("budget", 21)]),
    spend: spend(WEEK, 2),
    troubles: troublesOf(stops([incident("budget", 21)]), "mara"),
    failing: [
      failing("harbor/host", 1),
      failing("harbor/program", 2),
      failing("harbor/books", 3),
    ],
    anyAgents: true,
  });
  assert.equal(
    `${a.lead}|${a.rest}`,
    "3 main branches are failing, and 21 agents are out of budget.|",
  );
  assert.equal(a.bad, true);
  const alone = answerOf({
    stops: stops([]),
    spend: spend(WEEK, 2),
    troubles: [],
    failing: [failing("harbor/host", 1)],
    anyAgents: true,
  });
  assert.equal(
    `${alone.lead}|${alone.rest}`,
    "harbor/host’s main branch is failing.|",
  );
});

void test("only a failing branch is news: passing and not known yet show nothing, the longest failing first", () => {
  const repo = (name: string, checks: unknown) =>
    ({
      repoId: 1,
      name,
      ownerLogin: "harbor",
      defaultBranch: "trunk",
      checks,
    }) as never;
  const on = { number: 7, title: "Fix the floor", isPull: false };
  const found = failingOf([
    repo("passing", {
      state: "passing",
      since: 1,
      commit: "a",
      check: null,
      newer: null,
      on: null,
    }),
    repo("unknown", null),
    repo("none", {
      state: "none",
      since: null,
      commit: null,
      check: null,
      newer: null,
      on: null,
    }),
    repo("later", {
      state: "failing",
      since: 20,
      commit: "b",
      check: { name: "lint", url: null, run: null },
      newer: "checking",
      on: null,
    }),
    repo("first", {
      state: "failing",
      since: 10,
      commit: "c",
      check: { name: "test", url: null, run: 3 },
      newer: null,
      on,
    }),
  ]);
  assert.deepEqual(
    found.map((f) => [f.repo, f.branch, f.checking, f.on?.number ?? null]),
    [
      ["harbor/first", "trunk", false, 7],
      ["harbor/later", "trunk", true, null],
    ],
  );
  assert.equal(
    failingTitle(found[0]!),
    "harbor/first’s trunk branch is failing",
  );
});

void test("two entries of one cause are one clause, counting every agent, so the line names what the entries show", () => {
  const s = stops([
    incident("credential", 2),
    incident("budget", 1, { type: "Organization", login: "harbor" }),
    incident("budget", 1, { login: "harbor/runner-cloud" }),
  ]);
  assert.equal(
    say(s),
    "2 agents can’t use their Claude login, and 2 are out of budget.|",
  );
});

void test("failing branches are one clause beside what stopped agents, and a later count of agents doesn't say the word again", () => {
  const s = stops([incident("credential", 2), incident("budget", 1)]);
  const a = answerOf({
    stops: s,
    spend: spend(WEEK, 2),
    troubles: troublesOf(s, "mara"),
    failing: [failing("harbor/host", 1), failing("harbor/program", 2)],
    anyAgents: true,
  });
  assert.equal(
    a.lead,
    "2 main branches are failing, 2 agents can’t use their Claude login, and one is out of budget.",
  );
});
