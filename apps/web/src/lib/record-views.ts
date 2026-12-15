import type { AstroGlobal } from "astro";
import { ApiError, type Readme, type RepoDetail, type Watch } from "./api";
import { load } from "./page";
import { loadRecord, shortRef, type Board } from "./record";

/**
 * The loads behind the pages for a repository's status and projects, shared by the routes that show
 * them: the Overview (the repository's root, `/<owner>/<repo>`) and a project (`/projects/<path>`). Each returns the page's data, or a Response (a redirect after a form,
 * or the not-found page) for the route to return as it is.
 */

/** A project, or the root (""): its record summary, status and, on a project with issues, its plan and board. */
export async function projectView(
  Astro: AstroGlobal,
  name: string,
  project: string,
  known?: RepoDetail,
  /** The repository's Overview draws what's there: no status, plan or projects is null, not a 404. */
  missing: "404" | "none" = "404",
) {
  const { api } = Astro.locals;
  const data = await load(Astro, () =>
    Promise.all([
      known !== undefined ? Promise.resolve(known) : api.repo(name),
      loadRecord(api, name, project),
    ]),
  );
  if (data instanceof Response) return data;
  const [repo, record] = data;
  if (record === null) return missing === "none" ? null : Astro.rewrite("/404");
  // The status as the engine renders it (the web app renders no Markdown of its own), from the branch it was read on.
  const ref = shortRef(
    record.status?.branch ?? record.ref ?? repo.defaultBranch ?? "main",
  );
  // Since you last looked: the signed-in person's read marker for this page, kept server-side with
  // their notifications (one call, beside the status), so a phone and a laptop share one place. It
  // moves to the newest change shown, never back. Signed out: no marker, nothing set apart.
  const newest = Math.max(
    0,
    ...record.activity.map((r) => {
      const t = Date.parse(r.date);
      return Number.isNaN(t) ? 0 : t;
    }),
  );
  const thing = repo.id !== undefined ? `record:${repo.id}/${project}` : null;
  // A project page: its plan's outline and what's being worked (its board), read beside the status.
  const steering = project !== "" && record.issues !== null;
  const [statusHtml, seenAt, watches, planHtml, board] = await Promise.all([
    record.status !== null
      ? api
          .readme(name, { ref, path: record.status.path })
          .catch(
            (e): Readme | null => (
              console.warn(
                "record status readme:",
                e instanceof Error ? e.message : e,
              ),
              null
            ),
          )
      : Promise.resolve<Readme | null>(null),
    Astro.locals.me !== null && thing !== null && newest > 0
      ? api
          .mark(thing, newest)
          .then((p) => (p === null ? null : Date.parse(p)))
          .catch(
            (e): number | null => (
              console.warn("record mark:", e instanceof Error ? e.message : e),
              null
            ),
          )
      : Promise.resolve<number | null>(null),
    // The viewer's watches here, so Watch on the project shows whether they already do.
    Astro.locals.me !== null
      ? api.watches(name).catch((): Watch[] => [])
      : Promise.resolve<Watch[]>([]),
    project !== "" && record.plan !== null
      ? api
          .readme(name, { ref, path: record.plan.path })
          .catch((): Readme | null => null)
      : Promise.resolve<Readme | null>(null),
    steering
      ? api.board(name, project).catch((e: unknown): Board | null => {
          if (e instanceof ApiError && e.status === 404) return null;
          throw e;
        })
      : Promise.resolve<Board | null>(null),
  ]);
  return {
    repo,
    record,
    statusHtml,
    seenAt,
    watches,
    planHtml,
    board,
  };
}
