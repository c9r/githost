// A project's overview (/projects/<path>/overview) from repo: its record summary (RecordClient
// .readRecord), its status and plan rendered, the viewer's read marker for the page (the Inbox), their
// watches here, and on a project with issues its board. The Overview at a repository's root still
// reads the gateway (lib/record-views.ts projectView) until its own port.

import type { AstroGlobal } from "astro";
import { HttpError } from "@githost/lib/http-error";
import * as RecordClient from "@githost/repo/record-client";
import type * as Record_ from "@githost/repo/record";
import * as WatchesClient from "@githost/repo/watches-client";
import { markSeen } from "../inbox/read";
import { load } from "../page";
import { shortRef, type Card } from "../record";
import { boardOf } from "./board";
import { onRepo, people } from "./collab";
import { repoPage } from "./page";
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

/** An issue assigned to the viewer, as For you lists it: its file, column and date. */
function forYouCard(f: Record_.ForYouIssue): Card {
  const at = f.changed ?? f.added;
  return {
    path: f.path,
    project: f.project,
    title: f.title,
    column: f.column,
    state: f.state,
    rank: null,
    assignees: strings(f.front["assignees"]),
    assignees_active: {},
    labels: strings(f.front["labels"]),
    updated: at === null ? null : iso(at.at),
    branch: f.branch,
    diverged: f.diverged,
    parent: null,
    children: null,
    due: f.due,
    past_due: f.pastDue,
    movable: false,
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
 * Calls: the repository (2), the record summary (1), then together the people it names (1), its
 * status and plan rendered (1 each), the read marker (1, signed in), the viewer's watches (1, signed
 * in) and its board (1, a project with issues). At most 9.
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
    const summary = await onRepo(s, "repo record", (a) =>
      RecordClient.readRecord(a, found.repoId, project),
    ).catch((e: unknown) => notFound<Record_.Summary>(e));
    if (summary === null || summary.project === null) return null;
    // The status as the engine renders it, from the branch it was read on.
    const ref = shortRef(
      summary.status?.branch ?? summary.ref ?? repo.defaultBranch ?? "main",
    );
    const activity = summary.projectActivity;
    const newest = Math.max(0, ...activity.map((a) => a.at));
    // A project page: its plan's outline and what's being worked (its board), read beside the status.
    const steering = summary.issues !== null;
    const [who, statusHtml, planHtml, seenAt, watches, board] =
      await Promise.all([
        people(s, recordPeople(summary)),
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
        steering
          ? onRepo(s, "repo board", (a) =>
              RecordClient.readBoard(a, found.repoId, { project }),
            ).then(boardOf, (e: unknown) => notFound<null>(e))
          : null,
      ]);
    return {
      record: recordOf(summary, project, who, (i) => i.forYou.map(forYouCard)),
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
