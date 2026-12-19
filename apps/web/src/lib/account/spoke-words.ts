// What /agents says of an agent beside its own words: why it isn't working, and which other agent
// has said something about that. Pure, over a page's rows (./spoke.ts reads them).

/** An issue, pull request or issue file a status is indexed by. */
export type SpokeIssue =
  | { readonly repo: string; readonly number: number }
  | { readonly repo: string; readonly path: string };

/** An agent, and the newest thing it said. */
export interface Spoke {
  readonly id: number;
  /** owner/name. */
  readonly login: string;
  /** Its newest status; null where it hasn't said anything, or the viewer may not read it. */
  readonly said: {
    readonly text: string;
    readonly at: number;
    readonly issue: SpokeIssue | null;
  } | null;
  /** The viewer may not read this agent's statuses. */
  readonly withheld: boolean;
  readonly madeAt: number;
  /** Who made it, by login: an agent has an owner in its. Null where that's unknown. */
  readonly creator: string | null;
  readonly working: boolean;
  /** Its session is asleep: something sent to it wakes it. */
  readonly asleep: boolean;
  readonly retired: boolean;
  readonly trouble: Trouble | null;
  /** The goal it was set, while it has one; null with none, or where its statuses are withheld. */
  readonly goal: HeldGoal | null;
}

/** An agent's goal as a list has it: never its brief, which is its chain's (GET …/goal). */
export interface HeldGoal {
  /** `says_done`: the agent says it's met, and nobody has answered yet. `done`: somebody said so. */
  readonly state: "working" | "says_done" | "idle" | "done";
  readonly sentence: string;
  /** Who set it, by login. */
  readonly setBy: string;
  readonly setAt: number;
  /** Which setting of it this is: an answer names it, and is refused once it's set anew. Null where not yet known. */
  readonly version: number | null;
  /** When the agent said it's done; null where it hasn't. */
  readonly claimedAt: number | null;
  /** The last answer anyone gave it. */
  readonly lastCall: {
    readonly verdict: "done" | "not_yet";
    readonly by: string;
    readonly at: number;
    readonly reason: string;
  } | null;
  /** The viewer may answer it: they stand over whoever set it. */
  readonly mayCall: boolean;
}

/** Why an agent isn't working, where that isn't simply that it finished. */
export type Trouble =
  | {
      /** Nobody chose it. */
      readonly kind: "fault";
      readonly cause: string;
      readonly since: number | null;
      /** When githost starts it again by itself; null when it won't. */
      readonly until: number | null;
    }
  | {
      readonly kind: "chosen";
      readonly by: string;
      readonly why: string | null;
      readonly since: number | null;
    }
  /** It runs, and nothing sent to it is reaching it. */
  | { readonly kind: "unheard"; readonly since: number | null };

/** When it last spoke, or was made where it never has: the order of the page. */
export const spokeAt = (s: Spoke): number => s.said?.at ?? s.madeAt;

/** The one act beside a stop: fund it, start it, or nothing while githost does it by itself. */
export const actOf = (cause: string, until: number | null) =>
  until !== null
    ? ("wait" as const)
    : cause === "budget" || cause === "budget-spent"
      ? ("fund" as const)
      : ("start" as const);

/** What another agent said about a stopped one, and when. */
export interface Mention {
  readonly login: string;
  readonly at: number;
  readonly words: string;
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The sentence of `text` around `at`, on its own line. */
function sentenceAt(text: string, at: number): string {
  const from = Math.max(
    text.lastIndexOf("\n", at - 1) + 1,
    ...[". ", "! ", "? "].map((e) => {
      const i = text.lastIndexOf(e, at - 1);
      return i === -1 ? 0 : i + 2;
    }),
  );
  const end = /[.!?](?=\s|$)|\n|$/g;
  end.lastIndex = at;
  const m = end.exec(text)!;
  return text.slice(from, m.index + m[0].length).trim();
}

/**
 * The newest thing another agent said about `of` after `since`, among the page's rows. An agent is
 * named by its login, by `@name`, or by its bare name where that can't be an ordinary word (it has a
 * hyphen or a digit in it).
 */
export function mentionOf(
  rows: readonly Spoke[],
  of: Spoke,
  since: number,
): Mention | null {
  const name = of.login.slice(of.login.indexOf("/") + 1);
  const owner = of.login.slice(0, of.login.indexOf("/"));
  const bare = /[-\d]/.test(name) ? "@?" : "@";
  const named = new RegExp(
    `(?<![\\w./-])(?:@?${escaped(of.login)}|${bare}${escaped(name)})(?![\\w/-]|\\.\\w)`,
    "i",
  );
  let best: Mention | null = null;
  for (const r of rows) {
    if (r.id === of.id || r.said === null || r.said.at < since) continue;
    if (r.login.slice(0, r.login.indexOf("/")) !== owner) continue;
    if (best !== null && best.at >= r.said.at) continue;
    const m = named.exec(r.said.text);
    if (m === null) continue;
    best = {
      login: r.login,
      at: r.said.at,
      words: sentenceAt(r.said.text, m.index),
    };
  }
  return best;
}
