// `pnpm selfhost … --resume`: finish a deploy's guard after the machine running it was cut.
//
// Why: the deploy runs where its own uploads can cut it (an agent's container, 2026-12-17 07:30), and
// then the guard dies in the very window it exists for. Nothing local survives that reliably (a
// container's home folder is saved only every minute or so), so --resume keeps no record of its own:
// it reads Cloudflare's, where each Worker's deployments say which version serves now, which commit it
// carries (its `workers/tag`), when it went live, and which version served before.
//
// From that it knows, for this checkout's commit: which Workers the cut deploy uploaded, and the
// version each served before it (the newest deployment on another commit); and how much of the
// changeover is left after the last upload. Every Worker uploaded: it guards sign-in for the rest of
// the window (at least one ask), rolling every Worker back if it fails. Some not uploaded: it asks once,
// rolls back what was uploaded if sign-in fails, and otherwise says to run the deploy again, which
// uploads every Worker and guards from the start.

/** One deployment of a Worker, newest first, with the commit its one version carries. */
export interface PastDeployment {
  readonly createdOn: string;
  /** Its version when it put one version at 100%, else undefined (a split). */
  readonly version: string | undefined;
  /** That version's `workers/tag`: the commit it was built from, undefined when it has none. */
  readonly tag: string | undefined;
}

/** Where a Worker stands against the commit being deployed. */
export interface Standing {
  readonly worker: string;
  /** Whether its newest deployment is this commit, wholly. */
  readonly uploaded: boolean;
  /** When that deployment went live, in ms. */
  readonly at: number | undefined;
  /** The version it served before this commit: the newest whole deployment on another commit. */
  readonly previous: string | undefined;
}

/** How a Worker stands, from its deployments (any order; newest is taken by time). */
export function standingOf(
  worker: string,
  deployments: readonly PastDeployment[],
  commit: string,
): Standing {
  const sorted = [...deployments].sort(
    (a, b) => Date.parse(b.createdOn) - Date.parse(a.createdOn),
  );
  const newest = sorted[0];
  const uploaded =
    newest !== undefined &&
    newest.version !== undefined &&
    newest.tag === commit;
  const before = sorted.find((d) => d.tag !== commit);
  return {
    worker,
    uploaded,
    at: uploaded ? Date.parse(newest.createdOn) : undefined,
    previous: before?.version,
  };
}

/** What --resume does, from every Worker's standing in deploy order. */
export interface ResumePlan {
  /** Workers this commit isn't wholly live on: the deploy didn't get to them. */
  readonly missing: readonly string[];
  /** The uploaded Workers in the order they went live, each with its earlier version. */
  readonly uploaded: readonly { worker: string; version: string | undefined }[];
  /** How long the guard still has to watch: the rest of the changeover after the last upload. */
  readonly guardForMs: number;
}

export function resumePlan(
  standings: readonly Standing[],
  now: number,
  changeoverMs: number,
): ResumePlan {
  const up = standings
    .filter((s) => s.uploaded)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  const last = Math.max(0, ...up.map((s) => s.at ?? 0));
  return {
    missing: standings.filter((s) => !s.uploaded).map((s) => s.worker),
    uploaded: up.map((s) => ({ worker: s.worker, version: s.previous })),
    guardForMs: up.length === 0 ? 0 : Math.max(0, last + changeoverMs - now),
  };
}
