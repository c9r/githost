// GitHub's "Add item from repository" for a Project's view (`…/views/<v>/add`): choose a repository,
// search its issues and pull requests, tick several, and "Add selected items" posts them to the view
// as one write (lib/projects/project-write.ts `op=add-batch`). The address carries the repository
// (`repo=owner/name`), the words (`q`), the state (`state=open|closed|all`, open first) and the
// column's or group's values the page was opened from (`v=<fieldId>:<key>`, as Add item's form).
//
// Bounds, in subrequests: the Project's number (1); then the viewer's recent repositories (1) with
// none chosen, or the repository as the viewer may read it (2, lib/projects/readable-repo.ts; one
// they can't read answers as a missing one), its issues and pull requests (1) and which of them
// are already the Project's items (1): at most 5.

import * as ProjectsClient from "@githost/repo/projects-client";
import * as ReadsClient from "@githost/repo/reads";
import type { DirectoryProject } from "@githost/directory/project-reads";
import type { Services } from "../services/request";
import { recentRepos } from "../search/read";
import { keySetOf, MAX_ADD_BATCH, keySetText } from "./moves";
import { onProject } from "./on-project";
import { located, type ProjectRoute } from "./project-page";
import { readableRepo } from "./readable-repo";

/** The most the page lists at once: one "Add selected items" adds them all. */
export const ADD_LISTED = MAX_ADD_BATCH;

export type AddState = "open" | "closed" | "all";

/** One issue or pull request the page lists. */
export interface AddRow {
  readonly number: number;
  readonly title: string;
  readonly pull: boolean;
  readonly state: "open" | "closed" | "merged";
  /** A draft pull request. */
  readonly draft: boolean;
  /** Already one of the Project's items (archived ones too): shown ticked, not offered again. */
  readonly already: boolean;
}

export interface AddFromRepo {
  readonly project: DirectoryProject;
  /** The view's path, where the page goes back to and posts. */
  readonly viewPath: string;
  /** The repository asked for, as typed; "" for none. */
  readonly repo: string;
  /** Its name as the directory has it, once found. */
  readonly found: string | undefined;
  readonly q: string;
  readonly state: AddState;
  /** The column's or group's values, as the form carries them (`v`). */
  readonly presets: readonly string[];
  readonly rows: readonly AddRow[];
  /** More match than the page lists. */
  readonly more: boolean;
  /** The viewer's recent repositories, to choose from when none is named. */
  readonly recent: readonly string[];
  /** Why nothing's listed, for the person; undefined when there's something, or nothing asked. */
  readonly none: string | undefined;
}

const NAME =
  /^([A-Za-z0-9][A-Za-z0-9._-]{0,99})\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/;

const stateOf = (v: string | null): AddState =>
  v === "closed" || v === "all" ? v : "open";

/** The page, or undefined when the route names no Project the viewer may see. */
export async function addFromRepo(
  s: Services,
  route: ProjectRoute,
  viewNumber: string,
  url: URL,
): Promise<AddFromRepo | undefined> {
  if (!/^[1-9]\d{0,9}$/.test(viewNumber)) return undefined;
  const project = await located(s, route);
  if (project === undefined) return undefined;
  const p = url.searchParams;
  const repo = (p.get("repo") ?? "").trim();
  const q = (p.get("q") ?? "").trim().slice(0, 256);
  const state = stateOf(p.get("state"));
  const presets = p
    .getAll("v")
    .map(keySetOf)
    .flatMap((k) => (k === undefined ? [] : [keySetText(k)]))
    .slice(0, 8);
  const viewPath = `/${route.kind}/${encodeURIComponent(project.ownerLogin)}/projects/${String(project.number)}/views/${viewNumber}`;
  const base = { project, viewPath, repo, q, state, presets };
  if (repo === "") {
    const recent = (await recentRepos(s, 10)).map((r) => r.name);
    return {
      ...base,
      found: undefined,
      rows: [],
      more: false,
      recent,
      none: undefined,
    };
  }
  const m = NAME.exec(repo);
  if (m === null)
    return {
      ...base,
      found: undefined,
      rows: [],
      more: false,
      recent: [],
      none: "Name the repository as owner/name.",
    };
  const r = await readableRepo(s, m[1] ?? "", m[2] ?? "");
  if (r === undefined)
    return {
      ...base,
      found: undefined,
      rows: [],
      more: false,
      recent: [],
      none: `There's no repository ${repo} you can read.`,
    };
  const found = `${r.owner}/${r.name}`;
  const answer = await s.withSeal(async (on) => {
    const { reads } = await s.rest(on);
    s.budget.spend("repo reads reviews");
    return ReadsClient.reviews(reads, {
      filter: "all",
      state,
      kind: null,
      repoId: r.id,
      q: q === "" ? null : q,
      narrow: { prefix: true },
      cursor: null,
      limit: ADD_LISTED,
    });
  });
  const listed = answer.reviews;
  const mine = new Set(
    await onProject(s, "project items contains", (a) =>
      ProjectsClient.contains(
        a,
        project.id,
        r.id,
        listed.map((e) => e.number),
      ),
    ),
  );
  const rows: AddRow[] = listed.map((e) => ({
    number: e.number,
    title: e.title,
    pull: e.kind === "pull",
    state:
      e.mergedAt !== null ? "merged" : e.state === "open" ? "open" : "closed",
    draft: e.pull?.draft === true,
    already: mine.has(e.number),
  }));
  return {
    ...base,
    found,
    rows,
    more: answer.cursor !== null,
    recent: [],
    none:
      rows.length > 0
        ? undefined
        : q !== ""
          ? `Nothing in ${found} has those words in its title.`
          : `${found} has no ${state === "all" ? "" : state + " "}issues or pull requests.`,
  };
}
