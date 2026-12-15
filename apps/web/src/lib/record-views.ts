import type { AstroGlobal } from "astro";
import { reachChoices } from "./reach";
import { ApiError, type Readme, type RepoDetail, type Watch } from "./api";
import { after, failure } from "./collab-forms";
import { load } from "./page";
import { issueFilePath, loadRecord, shortRef, type Board } from "./record";

/**
 * The loads behind the pages for a repository's status, projects and issue files, shared by the routes that show them: the
 * Overview (the repository's root, `/<owner>/<repo>`), a project (`/projects/<path>`) and an issue
 * file (`/issues/<path>.md`). Each returns the page's data, or a Response (a redirect after a form,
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

/**
 * An issue file: its conversation, and the file rendered from the branch it's read on. Its page
 * posts back to itself to comment, close or reopen: a commit as the caller on the issue's branch,
 * the comment first, so "Close with comment" reads as the comment, then the close. A comment's
 * Edit and Delete post here too, each a commit to the comment file.
 */
export async function issueView(
  Astro: AstroGlobal,
  name: string,
  path: string,
) {
  const { api } = Astro.locals;
  const here = issueFilePath(name, path);
  if (Astro.request.method === "POST") {
    const form = await Astro.request.formData().catch(() => null);
    const field = (key: string): string => {
      const v = form?.get(key);
      return typeof v === "string" ? v : "";
    };
    const text = field("markdown").trim();
    const act = field("action");
    if (form !== null && (act === "edit-comment" || act === "delete-comment")) {
      const entry = field("entry");
      const anchor = `c-${entry.split("/").pop()?.replace(/\.md$/, "") ?? ""}`;
      if (act === "edit-comment" && text === "")
        return Astro.redirect(
          after(here, { failed: "A comment needs some text.", anchor }),
          303,
        );
      try {
        await api.changeComment(
          name,
          `file:${path}`,
          entry,
          act === "edit-comment" ? text : null,
        );
        return Astro.redirect(
          after(
            here,
            act === "edit-comment"
              ? { done: "Comment updated.", anchor }
              : { done: "Comment deleted." },
          ),
          303,
        );
      } catch (e) {
        return Astro.redirect(after(here, { failed: failure(e), anchor }), 303);
      }
    }
    // Convert to issue: a checklist line made a child issue, the line a link to it.
    if (form !== null && act === "promote") {
      try {
        // The child is titled from the line, so the line names it.
        const item = field("item").trim();
        await api.promote(name, path, item);
        return Astro.redirect(
          after(here, { done: `Made an issue: ${item}` }),
          303,
        );
      } catch (e) {
        return Astro.redirect(after(here, { failed: failure(e) }), 303);
      }
    }
    const state =
      act === "close" ? "closed" : act === "reopen" ? "open" : undefined;
    if (form === null || (text === "" && state === undefined))
      return Astro.redirect(
        after(here, {
          failed: "Write a comment, or close or reopen the issue.",
        }),
        303,
      );
    try {
      if (text !== "")
        await api.commentOnFile(name, path, text, reachChoices(form));
      if (state !== undefined) await api.setFileState(name, path, state);
      return Astro.redirect(
        after(here, {
          done:
            state === "closed"
              ? "Closed."
              : state === "open"
                ? "Reopened."
                : "Commented.",
        }),
        303,
      );
    } catch (e) {
      return Astro.redirect(after(here, { failed: failure(e) }), 303);
    }
  }
  const data = await load(Astro, () =>
    Promise.all([api.repo(name), api.fileConversation(name, path)]),
  );
  if (data instanceof Response) return data;
  const [repo, conv] = data;
  const ref =
    conv.subject.branch !== null
      ? shortRef(conv.subject.branch)
      : shortRef(repo.defaultBranch ?? "main");
  const doc = await api
    .readme(name, { ref, path })
    .catch((): Readme | null => null);
  return { repo, conv, doc };
}
