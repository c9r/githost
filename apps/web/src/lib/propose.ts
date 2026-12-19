// Proposing a branch as a pull request from the browser: which of the viewer's branches to
// offer ("Compare & pull request", as GitHub does for recently pushed branches), and what the
// compare page's "Open a pull request" form starts with. Pure: pages pass in what they already
// read (the ref log, the refs, the open pull requests), so the prompt costs no subrequest of its own.
// Self-contained (no imports), so node --test runs it as it is (test/propose.test.ts).
const refName = (r: string) => r.replace(/^refs\/heads\//, "");
const isZero = (oid: string) => oid === "" || /^0+$/.test(oid);
const subject = (m: string) => m.split("\n", 1)[0] ?? "";
const bodyOf = (m: string) => m.split("\n").slice(1).join("\n").trim();

/** How long a push stays "recent": a day, since agents push while their person is away. */
export const RECENT_MS = 24 * 60 * 60 * 1000;
/** Branches shown in the prompt; the rest are counted. */
export const SHOWN = 3;

export interface RecentPush {
  /** The branch's short name (`agents/me/fix`). */
  branch: string;
  at: number;
  /** Who pushed it: the viewer, or an agent acting for the viewer. */
  agent: string;
  kind: string;
  /** Set when `agent` pushed on the viewer's behalf. */
  forViewer: boolean;
}

type LogRow = {
  agent: string;
  kind: string;
  ref: string;
  /** null where a later force push or deletion took it back and the viewer can't write. */
  old: string | null;
  new: string | null;
  at: number;
  on_behalf_of?: { login: string } | null;
};

/**
 * The viewer's recently pushed branches with no open pull request, newest first: each branch's
 * latest update in `log` (newest first), when the viewer made it or an agent made it on their
 * behalf, within RECENT_MS of `now`, and the branch still points where that push left it. The
 * default branch is never offered, nor a branch at a commit the log shows the default branch at:
 * there is nothing in it to propose. `shown` are the first SHOWN; `more` counts the rest.
 */
export function recentPushes(
  viewer: string | null | undefined,
  log: LogRow[],
  refs: { name: string; oid: string; pull?: number }[],
  openHeads: Iterable<string>,
  defaultBranch: string | null | undefined,
  now = Date.now(),
): { shown: RecentPush[]; more: number } {
  if (viewer === null || viewer === undefined || viewer === "")
    return { shown: [], more: 0 };
  const tips = new Map(refs.map((r) => [r.name, r.oid]));
  // A branch whose tip is already some pull request's head (open or merged) was proposed: GitHub
  // doesn't prompt for it either (the refs listing marks these as `pull`).
  const atPull = new Set(refs.filter((r) => r.pull != null).map((r) => r.name));
  // Where the default branch is and has been, as far back as the log read goes.
  const base = `refs/heads/${refName(defaultBranch ?? "")}`;
  const landed = new Set<string | null | undefined>([
    tips.get(base),
    ...log.filter((l) => l.ref === base).flatMap((l) => [l.old, l.new]),
  ]);
  const proposed = new Set([...openHeads].map((h) => refName(h)));
  const seen = new Set<string>();
  const out: RecentPush[] = [];
  for (const l of log) {
    // The merge queue's group branches are the queue's work, not the enqueuer's push to propose.
    if (
      !l.ref.startsWith("refs/heads/") ||
      l.ref.startsWith("refs/heads/gh-readonly-queue/") ||
      seen.has(l.ref)
    )
      continue;
    seen.add(l.ref); // only a branch's latest update counts: someone else's later push takes it
    if (now - l.at > RECENT_MS) continue;
    const mine = l.agent === viewer;
    const forViewer = !mine && l.on_behalf_of?.login === viewer;
    if (!mine && !forViewer) continue;
    const branch = refName(l.ref);
    if (l.new === null || isZero(l.new) || tips.get(l.ref) !== l.new) continue;
    if (
      defaultBranch !== null &&
      defaultBranch !== undefined &&
      defaultBranch !== "" &&
      refName(defaultBranch) === branch
    )
      continue;
    if (proposed.has(branch) || atPull.has(l.ref) || landed.has(l.new))
      continue;
    out.push({ branch, at: l.at, agent: l.agent, kind: l.kind, forViewer });
  }
  return { shown: out.slice(0, SHOWN), more: Math.max(0, out.length - SHOWN) };
}

/** A branch name as a title, as GitHub does: the last segment, dashes and underscores as
 *  spaces, first letter capitalized (`agents/migration/billing-regions` → "Billing regions"). */
export function branchTitle(branch: string): string {
  const last = refName(branch).split("/").filter(Boolean).pop() ?? "";
  const words = last.replace(/[-_]+/g, " ").trim();
  return words !== ""
    ? words.charAt(0).toUpperCase() + words.slice(1)
    : refName(branch);
}

/** The form's first title and description: a single commit's subject and body, else the branch. */
export function proposalDefaults(
  head: string,
  commits: { message: string }[],
): { title: string; body: string } {
  if (commits.length === 1) {
    const message = commits[0]!.message;
    const firstLine = subject(message);
    return {
      title: firstLine !== "" ? firstLine : branchTitle(head),
      body: bodyOf(message),
    };
  }
  return { title: branchTitle(head), body: "" };
}
