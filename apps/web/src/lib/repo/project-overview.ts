// A project's overview (/projects/<path>/overview) from repo: its record summary (RecordClient
// .readRecord), its status and plan rendered, the viewer's read marker for the page (the Inbox), their
// watches here, and on a project with issues its board. The Overview at a repository's root rolls
// up the root's the same way (rootRecord, for pages/[owner]/[repo]/index.astro).

import type { AstroGlobal } from "astro";
import { HttpError } from "@githost/lib/http-error";
import * as RecordClient from "@githost/repo/record-client";
import type * as Record_ from "@githost/repo/record";
import * as WatchesClient from "@githost/repo/watches-client";
import { markSeen } from "../inbox/read";
import type { Services } from "../services/request";
import { load } from "../page";
import { shortRef, type Card } from "../record";
import { assigneeNames, assigneesOf, namedAssignees } from "../board-order";
import { boardOf } from "./board";
import { onRepo, peopleAndNames, type People } from "./collab";
import { repoPage, type FoundRepo } from "./page";
import { recordOf, recordPeople } from "./record-summary";

const iso = (ms: number): string => new Date(ms).toISOString();
/** A part the page can go without, said in the log as main did, then left out. */
const without =
  (what: string) =>
  (e: unknown): null => {
    console.warn(`${what}:`, e instanceof Error ? e.message : e);
    return null;
  };
const strings = (v: string | readonly string[] | undefined): string[] =>
  v === undefined ? [] : typeof v === "string" ? [v] : [...v];

/** An issue assigned to the viewer, as the page lists it: its file, column and date. */
function assignedCard(f: Record_.AssignedIssue): Card {
  const at = f.changed ?? f.added;
  return {
    path: f.path,
    project: f.project,
    title: f.title,
    column: f.column,
    state: f.state,
    rank: f.rank,
    assignees: strings(f.front["assignees"]),
    labels: strings(f.front["labels"]),
    updated: at === null ? null : iso(at.at),
    branch: f.branch,
    diverged: f.diverged,
    parent: null,
    children: null,
    due: f.due,
    past_due: f.pastDue,
    movable: false,
    held: null,
    schema: null,
  };
}

const notFound = <T>(e: unknown): T | null => {
  if (e instanceof HttpError && e.status === 404) return null;
  throw e;
};

/**
 * The project at `project`'s overview, or the not-found page where there's no project there.
 *
 * Calls: the repository (2), the record summary and the board (1 each), then together the people
 * they name (1), its status and plan rendered (1 each), the read marker (1, signed in) and the
 * viewer's watches (1, signed in). At most 9.
 */
export async function projectOverview(
  Astro: AstroGlobal,
  name: string,
  project: string,
) {
  const found = await repoPage(Astro, name);
  if (found instanceof Response) return found;
  const repo = found.detail;
  const s = Astro.locals.services;
  const signedIn = Astro.locals.me !== null;
  const code = await s.code();
  const data = await load(Astro, async () => {
    const [summary, read] = await Promise.all([
      onRepo(s, "repo record", (a) =>
        RecordClient.readRecord(a, found.repoId, project),
      ).catch((e: unknown) => notFound<Record_.Summary>(e)),
      onRepo(s, "repo board", (a) =>
        RecordClient.readBoard(a, found.repoId, { project }),
      ).then(boardOf, (e: unknown) => notFound<null>(e)),
    ]);
    if (summary === null || summary.project === null) return null;
    // The status as the engine renders it, from the branch it was read on.
    const ref = shortRef(
      summary.status?.branch ?? summary.ref ?? repo.defaultBranch ?? "main",
    );
    const activity = summary.projectActivity;
    const newest = Math.max(0, ...activity.map((a) => a.at));
    // A project page: its plan's outline and what's being worked (its board), read beside the status.
    const drawn = summary.issues !== null ? read : null;
    const assigned = drawn === null ? [] : assigneesOf(drawn);
    const [{ who, named }, statusHtml, planHtml, seenAt, watches] =
      await Promise.all([
        peopleAndNames(
          s,
          recordPeople(summary),
          assigned,
          name.split("/")[0] ?? "",
        ),
        summary.status === null
          ? null
          : code
              .readme(name, { ref, path: summary.status.path })
              .catch(without("record status readme")),
        summary.plan === null
          ? null
          : code
              .readme(name, { ref, path: summary.plan.path })
              .catch(without("record plan readme")),
        // Since you last looked: the viewer's read marker for this page, moved to the newest change
        // shown, never back. Signed out: no marker, nothing set apart.
        signedIn && newest > 0
          ? markSeen(s, `record:${found.repoId}/${project}`, newest).catch(
              without("record mark"),
            )
          : null,
        signedIn
          ? onRepo(s, "repo watches", (a) =>
              WatchesClient.listWatches(a, found.repoId),
            ).then(
              (w) => w.watches,
              () => [],
            )
          : [],
      ]);
    const board =
      drawn === null
        ? null
        : namedAssignees(drawn, assigneeNames(assigned), named);
    return {
      record: recordOf(summary, project, who, (i) =>
        i.assigned.map(assignedCard),
      ),
      statusHtml,
      planHtml,
      seenAt,
      watches,
      board,
    };
  });
  if (data instanceof Response) return data;
  if (data === null) return Astro.rewrite("/404");
  return { repo, openPulls: found.openPulls, ...data };
}

/**
 * The repository root's record summary (one call), or null where repo has none to give. The
 * Overview reads it beside its other reads, then names its people in the page's one batch.
 */
export async function readRootRecord(
  s: Services,
  found: FoundRepo,
): Promise<Record_.Summary | null> {
  return onRepo(s, "repo record", (a) =>
    RecordClient.readRecord(a, found.repoId, ""),
  ).catch((e: unknown) =>
    // Outside the reader's grant (an agent's, or a token's, that reads only the code): the
    // Overview goes without the roll-up, as it does where there's no record.
    e instanceof HttpError && e.status === 403
      ? null
      : notFound<Record_.Summary>(e),
  );
}

/**
 * The Overview's roll-up of the root's record (RecordHome): the record, its status rendered, the
 * viewer's read marker for the page and their watches here. No plan or board: those are a
 * project's. Calls, together: the status (1, where there is one), the read marker (1, signed in,
 * with activity) and the watches (1, signed in). At most 3.
 */
export async function rootRecord(
  Astro: AstroGlobal,
  name: string,
  found: FoundRepo,
  summary: Record_.Summary,
  who: People,
) {
  const s = Astro.locals.services;
  const signedIn = Astro.locals.me !== null;
  const code = await s.code();
  const ref = shortRef(
    summary.status?.branch ??
      summary.ref ??
      found.detail.defaultBranch ??
      "main",
  );
  const newest = Math.max(0, ...summary.activity.map((a) => a.at));
  const [statusHtml, seenAt, watches] = await Promise.all([
    summary.status === null
      ? null
      : code
          .readme(name, { ref, path: summary.status.path })
          .catch(without("record status readme")),
    signedIn && newest > 0
      ? markSeen(s, `record:${found.repoId}/`, newest).catch(
          without("record mark"),
        )
      : null,
    signedIn
      ? onRepo(s, "repo watches", (a) =>
          WatchesClient.listWatches(a, found.repoId),
        ).then(
          (w) => w.watches,
          () => [],
        )
      : [],
  ]);
  return {
    record: recordOf(summary, "", who, (i) => i.assigned.map(assignedCard)),
    statusHtml,
    planHtml: null,
    seenAt,
    watches,
    board: null,
  };
}
