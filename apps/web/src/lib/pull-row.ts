// Whose move a pull request waits on, as one sentence for a list row (PullRow): the same words on
// a repository's pull requests and on /pulls, from whichever shape the page has.
import type { IconName } from "../components/icons";
import { authorMove, names, type WaitingOn } from "./collab";

/** An agent in a sentence goes by its own name: "runner-cloud", never "githost/runner-cloud". */
const bare = (login: string): string => login.slice(login.indexOf("/") + 1);
import { ordinal } from "./collab-forms";

export type WaitTone = "author" | "reviewers" | "merger" | "bad";

export interface Wait {
  text: string;
  tone: WaitTone;
  icon: IconName;
  /** The viewer's own move: the row's sentence carries weight. */
  mine: boolean;
  /** A failing required check that puts it on its author, linked to its run when it can be. */
  check: { name: string; url: string | null } | null;
}

export interface WaitInput {
  open: boolean;
  /** Who opened it, by full login: what's compared with `me`. */
  author: string;
  /** Who opened it as a sentence names it (an agent by its bare name: sentenceName); `author` when
   *  not given. Only ever shown, never compared. */
  authorShown?: string | undefined;
  base: string;
  waitingOn: WaitingOn | undefined;
  /** A draft: its author's to mark ready, before anyone else's move. The API's waiting_on says
   *  author for a draft too; this says which of the author's moves it is. */
  draft?: boolean | undefined;
  /** Known to conflict with its base. */
  conflict: boolean;
  /** Its place in its base's merge queue, when it's in one. */
  queued: number | null;
  failing: readonly { name: string; required: boolean; url?: string | null }[];
  /** The viewer's name, signed in. */
  me: string | undefined;
  /** The viewer may review in its repository. */
  canReview: boolean;
}

const safe = (url: string | null | undefined): string | null =>
  url !== null &&
  url !== undefined &&
  (url.startsWith("/") || /^https?:\/\//.test(url))
    ? url
    : null;

/**
 * A draft's row: its author is still working on it, or, to its author, theirs to mark ready.
 * `author` is the full login, compared with `me`; `shown` is how the sentence names them.
 */
export function draftWait(
  author: string,
  me: string | undefined,
  shown: string = author,
): Wait {
  const mine = me === author;
  return {
    text: mine
      ? "Your draft: mark it ready for review"
      : `${shown} is still working on it`,
    tone: "author",
    icon: "git-pull-request-draft",
    mine,
    check: null,
  };
}

/** Whose move it is, or null when it's no one's (closed, merged, or nobody). */
export function waitOf(p: WaitInput): Wait | null {
  if (!p.open) return null;
  const shown = p.authorShown ?? p.author;
  const w = p.waitingOn;
  // Already on its way: where it stands in its base's merge queue, before anyone's move.
  if (p.queued !== null)
    return {
      text: `In the merge queue · ${ordinal(p.queued)}`,
      tone: "merger",
      icon: "git-merge",
      mine: false,
      check: null,
    };
  // A draft waits on its author marking it ready, whatever else it waits on.
  if (p.draft === true) return draftWait(p.author, p.me, shown);
  // Conflicts with the base are the author's move first, whatever the reviews say.
  if (p.conflict)
    return {
      text: authorMove(shown, p.base, true),
      tone: "bad",
      icon: "x-circle",
      mine: false,
      check: null,
    };
  if (w === null || w === undefined || w.kind === "nobody") return null;
  if (w.kind === "author") {
    // Why: a failing required check names itself; else it's the author's move.
    const f = p.failing.find((c) => c.required);
    if (f !== undefined)
      return {
        text: "",
        tone: "bad",
        icon: "x-circle",
        mine: false,
        check: { name: f.name, url: safe(f.url) },
      };
    return {
      text: authorMove(shown, p.base, false),
      tone: "author",
      icon: "pencil",
      mine: false,
      check: null,
    };
  }
  const me = p.me;
  // As the pull request page's Next band says it: named, or open to anyone who may review and didn't write it.
  // Requested of them by name, it says so; open to anyone, it is ready for review (PRINCIPLES.md), never
  // "requested" when nobody asked.
  if (
    w.kind === "reviewers" &&
    me !== undefined &&
    (w.logins.includes(me) ||
      (w.logins.length === 0 && p.canReview && p.author !== me))
  )
    return {
      text: w.logins.includes(me)
        ? "Review requested from you"
        : "Ready for review",
      tone: "reviewers",
      icon: "eye",
      mine: true,
      check: null,
    };
  if (w.kind === "merger" && me !== undefined && w.logins.includes(me))
    return {
      text: "You can merge",
      tone: "merger",
      icon: "git-merge",
      mine: true,
      check: null,
    };
  if (w.kind === "reviewers")
    return {
      text:
        w.logins.length > 0
          ? `Ready for ${names(w.logins.map(bare))} to review`
          : "Ready for review",
      tone: "reviewers",
      icon: "eye",
      mine: false,
      check: null,
    };
  return {
    text:
      w.logins.length > 0
        ? `Ready for ${names(w.logins.map(bare))} to merge`
        : "Ready to merge",
    tone: "merger",
    icon: "git-merge",
    mine: false,
    check: null,
  };
}
