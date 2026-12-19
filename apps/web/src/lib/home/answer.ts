// Home's opening line and what it rests on: how the work is going, in a sentence, from what stopped
// the agents the viewer answers for and what they spent (@githost/rest/home). No reads, so tests run
// it as it is.
//
// It says only what those reads know. A default branch failing in a repository the work is in
// (./failing.ts) comes first. Those it didn't read may fail too, so it never says all is well; a read
// that failed is said, and never read as nothing wrong.

import type { Spend, Stops } from "@githost/rest/home";
import { failingTitle, type Failing } from "./failing.ts";

export type Incident = Stops["incidents"][number];

/** A part of the page that failed to read. */
export type Failed = null;

/** One thing that went wrong: one cause, however many agents it stopped. */
export interface Trouble {
  readonly incident: Incident;
  /** What happened, as a sentence without its period: "21 agents are out of budget". */
  readonly title: string;
  /** Why, or what happens next by itself; null where the title says it all. */
  readonly detail: string | null;
  /** When githost starts them again by itself, where that's known. */
  readonly until: number | null;
  /** The one agent it happened to, by login, where the incident is about one; else null. */
  readonly agent: string | null;
  /** What a person can do about it: the words, and whom or what it's done to. */
  readonly act:
    | { readonly kind: "fund" | "restart"; readonly agent: string }
    | { readonly kind: "agents" }
    | null;
}

const shortOf = (login: string): string => login.split("/").at(-1) ?? login;
const agents = (n: number): string =>
  n === 1 ? "An agent" : `${String(n)} agents`;

/** What one agent's own failure is, after its name; the cause's own words (@githost/auth's ending.ts) said of it. */
const OWN: Readonly<Record<string, string>> = {
  "fetch-failed": "stopped: it couldn't fetch its repository",
  "role-unread": "stopped: it couldn't read its role",
  "memory-failed": "stopped: its memory couldn't be restored or saved",
  "turn-refused": "stopped: Claude refused its last turn",
  "wake-refused": "stopped, and couldn't be woken",
  "start-failed": "couldn't start",
};

/** One incident in a person's words. `viewer` is the reader's login. */
export function troubleOf(i: Incident, viewer: string | null): Trouble {
  const n = i.agents_count;
  const who = agents(n);
  const is = n === 1 ? "is" : "are";
  const it = n === 1 ? "it" : "they";
  const bot = i.about.type === "Bot" ? i.about.login : null;
  const until = i.until === null ? null : Date.parse(i.until);
  const base = { incident: i, until: null, agent: null };
  const many: Trouble["act"] = { kind: "agents" };
  switch (i.cause) {
    case "budget":
      // `about` is the agent whose budget they spend, or whoever funds them: the read doesn't say
      // which, so this says only what holds for both.
      return {
        ...base,
        title: `${who} ${is} out of budget`,
        detail:
          bot !== null
            ? `The money comes from ${shortOf(bot)}. ${cap(it)} ${n === 1 ? "goes" : "go"} on from where ${it} stopped once there’s more.`
            : i.about.login !== null && i.about.login === viewer
              ? `The money comes from you. ${cap(it)} ${n === 1 ? "goes" : "go"} on from where ${it} stopped once there’s more.`
              : i.about.login !== null
                ? // Another person or an organization: named, so two budgets that ran out read apart.
                  `The money comes from ${i.about.login}. ${cap(it)} ${n === 1 ? "goes" : "go"} on from where ${it} stopped once there’s more.`
                : `${cap(it)} ${n === 1 ? "goes" : "go"} on from where ${it} stopped once there’s more.`,
        act: bot !== null ? { kind: "fund", agent: bot } : many,
      };
    case "limit":
      return {
        ...base,
        until,
        title: `${who} ${is} out of Claude usage`,
        detail: i.next.by_itself
          ? `${cap(it)} ${n === 1 ? "carries" : "carry"} on by ${n === 1 ? "itself" : "themselves"} when it resets.`
          : `${cap(it)} won’t start again by ${n === 1 ? "itself" : "themselves"}.`,
        act: i.next.by_itself ? null : many,
      };
    case "machine-lost":
      return {
        ...base,
        title: `${who} stopped with ${n === 1 ? "its" : "their"} computer`,
        detail: i.next.by_itself
          ? `It stopped answering. githost is starting ${n === 1 ? "it" : "them"} again.`
          : "It stopped answering.",
        agent: n === 1 ? bot : null,
        act: i.next.by_itself
          ? null
          : n === 1 && bot !== null
            ? { kind: "restart", agent: bot }
            : many,
      };
    case "credential":
      return {
        ...base,
        title: `${who} can’t use ${n === 1 ? "its" : "their"} Claude login`,
        detail: `The computer ${n === 1 ? "it’s" : "they’re"} on isn’t signed in to Claude.`,
        act: many,
      };
    case "disk-full":
      return {
        ...base,
        title: `${who} stopped on a full disk`,
        detail: `The computer ${n === 1 ? "it’s" : "they’re"} on has no room left.`,
        act: many,
      };
    case "machine-minutes":
      return {
        ...base,
        title: `${who} stopped: this month’s runner minutes are used up`,
        detail:
          i.about.login === null
            ? null
            : `They’re ${i.about.login === viewer ? "your own" : `${i.about.login}’s`}.`,
        act: many,
      };
    case "no-machine":
    case "never-taken":
      return {
        ...base,
        title: `${who} couldn’t start`,
        detail:
          i.cause === "no-machine"
            ? "No computer was free."
            : "No computer picked up the work.",
        act: many,
      };
    default:
      // The rest are one agent's own, and about it.
      return bot === null
        ? { ...base, title: `${who} stopped`, detail: null, act: many }
        : {
            ...base,
            agent: bot,
            title: `${shortOf(bot)} ${(OWN[i.cause] ?? "stopped").replaceAll("'", "’")}`,
            detail: null,
            act: { kind: "restart", agent: bot },
          };
  }
}

/** What went wrong, what githost puts right by itself last; otherwise as the read orders it, most agents first. */
export function troublesOf(stops: Stops, viewer: string | null): Trouble[] {
  const all = stops.incidents.map((i) => troubleOf(i, viewer));
  return [
    ...all.filter((t) => !t.incident.next.by_itself),
    ...all.filter((t) => t.incident.next.by_itself),
  ];
}

/**
 * The troubles as the opening line counts them: one a cause, however many entries it has (two budgets
 * from two funders are "2 agents are out of budget"), in the entries' order.
 */
function kindsOf(troubles: readonly Trouble[]): Trouble[] {
  const by = new Map<string, Trouble[]>();
  for (const t of troubles)
    by.set(t.incident.cause, [...(by.get(t.incident.cause) ?? []), t]);
  return [...by.values()].map((ts) => {
    const [first] = ts;
    if (first === undefined || ts.length === 1) return first as Trouble;
    const n = ts.reduce((sum, t) => sum + t.incident.agents_count, 0);
    // Said of no one in particular: its title counts them, as one entry of many agents does.
    return troubleOf(
      {
        ...first.incident,
        agents_count: n,
        about: { ...first.incident.about, type: "User", login: null },
      },
      null,
    );
  });
}

/**
 * The failing default branches as one clause: "main is failing in harbor/host and harbor/program",
 * "main is failing in 4 repositories"; branches of other names each say theirs.
 */
function branchesWords(failing: readonly Failing[]): string {
  const [first] = failing;
  if (first === undefined) return "";
  // One is named; more are counted, and their cards name them (the line stays short on a phone).
  if (failing.length === 1) return failingTitle(first);
  const same = failing.every((f) => f.branch === first.branch);
  return `${String(failing.length)} ${same ? `${first.branch} branches` : "default branches"} are failing`;
}

/** A day's spend this many times the usual is worth saying first. */
const HIGH = 2;
/** Under this many dollars a day, no multiple of it is worth a word. */
const SMALL_USD = 1;

export interface Usual {
  /** A usual whole day, in dollars: the middle of the seven before today. */
  readonly usd: number;
  /** Today so far, in usual days. */
  readonly times: number;
  readonly high: boolean;
}

/** What a usual day costs; null until seven whole days are counted, or where there's nothing to compare. */
export function usualOf(spend: Spend): Usual | null {
  const before = spend.days.slice(0, -1);
  const first = before[0];
  if (
    first === undefined ||
    before.length < 7 ||
    spend.since === null ||
    // The first day whole: counting had begun by the time it did. Compared as days, in the reader's zone.
    dayIn(spend.since, spend.time_zone) >= first.date
  )
    return null;
  const usd = before.map((d) => d.usd).sort((a, b) => a - b)[3] ?? 0;
  if (usd <= 0) return null;
  const times = spend.today_usd / usd;
  return { usd, times, high: times >= HIGH && spend.today_usd >= SMALL_USD };
}

/** The reader's day a moment is in, as YYYY-MM-DD. */
const dayIn = (at: string, zone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date(at));

const NUMBERS = ["", "", "twice", "three", "four", "five", "six", "seven"];
/** "twice the usual", "three times the usual", "over ten times the usual". */
export function timesWords(times: number): string {
  const n = Math.floor(times);
  if (n === 2) return "twice the usual";
  if (n > 10) return "over ten times the usual";
  return `${NUMBERS[n] ?? String(n)} times the usual`;
}

export interface Answer {
  /** The answer itself. */
  readonly lead: string;
  /** What goes after it, quieter; "" for nothing. */
  readonly rest: string;
  /** It's about something gone wrong. */
  readonly bad: boolean;
}

/** The troubles the opening line names; the rest are one more clause. */
const NAMED = 2;

/**
 * The opening line. What's gone wrong is the answer, its cause first; spend joins it when it's far
 * past usual. With nothing wrong it says which of those two it knows to be fine. An owner whose
 * agents couldn't be read is named, and then nothing here says "none of your agents".
 */
export function answerOf(i: {
  readonly stops: Stops | Failed;
  readonly spend: Spend | Failed;
  readonly troubles: readonly Trouble[];
  /** The repositories the work is in whose default branch is failing, the longest first. */
  readonly failing?: readonly Failing[] | undefined;
  /** Whether the viewer answers for any agent. */
  readonly anyAgents: boolean;
}): Answer {
  const { stops, spend, troubles, anyAgents } = i;
  const failing = i.failing ?? [];
  const usual = spend === null ? null : usualOf(spend);
  const costly = usual?.high === true ? timesWords(usual.times) : null;
  if (stops === null)
    return {
      lead: "Home couldn’t read how your agents are doing just now.",
      rest: costly === null ? "" : `Spend is ${costly}.`,
      bad: true,
    };
  const unread = stops.left_out
    .filter((l) => l.reason === "unread")
    .map((l) => `${l.owner}’s`);
  const gap =
    unread.length === 0
      ? ""
      : `${listWords(unread)} agents couldn’t be read just now.`;
  if (troubles.length > 0 || failing.length > 0) {
    // A failing branch first: it holds up everyone's work in that repository, as GitHub's red ✗ does.
    // One clause for them all, so what stopped agents still has its place in the line.
    const branches = failing.length === 0 ? [] : [branchesWords(failing)];
    const stopped = kindsOf(troubles)
      .slice(0, NAMED)
      .map((t) => t.title);
    const named = [...branches, ...stopped];
    // What it doesn't name has its card under it, or is counted there with a link to Agents: a
    // sentence here that names nothing would send the reader looking for it (design-chief).
    const lead = named.some((t) => t.includes(":"))
      ? `${named.join(". ")}.`
      : `${clauses(named.map((t, k) => (k === 0 ? t : low(elide(t, named.slice(0, k))))))}.`;
    return {
      lead: costly === null ? lead : `${lead} Spend is ${costly}.`,
      rest: [gap].filter((x) => x !== "").join(" "),
      bad: true,
    };
  }
  const fine =
    gap !== ""
      ? "None of the others is stuck."
      : anyAgents
        ? "None of your agents is stuck."
        : "No agents at work yet.";
  if (costly !== null)
    return {
      lead: `Spend is ${costly}.`,
      rest: [gap, fine].filter((x) => x !== "").join(" "),
      bad: true,
    };
  if (gap !== "") return { lead: gap, rest: fine, bad: true };
  return {
    lead: fine,
    rest: anyAgents && usual !== null ? "Spend is within the usual." : "",
    bad: false,
  };
}

/**
 * A clause after one that has said "agents" counts without the word again, so the line stays short on a
 * phone: "…, 2 agents can't use their Claude login, and 2 are out of budget".
 */
const elide = (t: string, before: readonly string[]): string =>
  before.some((b) => /\bagents?\b/.test(b))
    ? t.replace(/^(\d+) agents /, "$1 ").replace(/^An agent /, "one ")
    : t;
/** Clauses as one sentence: "a, and b"; "a, b, and c". */
const clauses = (xs: readonly string[]): string =>
  xs.length < 3
    ? xs.join(", and ")
    : `${xs.slice(0, -1).join(", ")}, and ${xs.at(-1) ?? ""}`;
/** "harbor's", "harbor's and acme's", "harbor's, acme's and geo's". */
const listWords = (xs: readonly string[]): string =>
  xs.length < 2
    ? (xs[0] ?? "")
    : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1) ?? ""}`;
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
/** A title as a clause: only "An agent" loses its capital; a name or a number keeps its own. */
const low = (s: string): string =>
  s.startsWith("An agent") ? `an${s.slice(2)}` : s;
