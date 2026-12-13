/**
 * The record home's data: a repository with `.githost/` read as where things stand. The shape is
 * the record summary's, GET /api/repos/:repo/record (docs/api/record.md "The record summary"): computed
 * by the engine after ref updates, read in one bounded request.
 */
import { ApiError, type Api } from "./api";

export type Who = {
  login: string | null;
  name: string;
  email: string;
  kind: "agent" | "human" | "unknown";
  owner: string | null;
};
export type Commit = {
  sha: string;
  subject: string;
  date: string;
  author: Who;
  merge?: true;
};
export type Places = {
  status: string | null;
  projects: string[];
  plan?: string | null;
};
/** A plan file's first heading (`plan:` in config, at the root and in each project folder). */
export type RecordPlan = { path: string; heading: string };
export type RecordStatus = {
  path: string;
  markdown: string;
  truncated: boolean;
  last: Commit | null;
};
export type RecordProject = {
  name: string;
  path: string;
  status_line: string | null;
  plan?: RecordPlan | null;
  last: Commit | null;
  authors: Who[];
  branch: {
    name: string;
    sha: string;
    ahead: number;
    behind: number;
    capped: boolean;
    last: Commit;
    status_line: string | null;
  } | null;
};
export type RecordNote = {
  path: string;
  project: string | null;
  heading: string;
  last: Commit;
};
export type RecordForYou = {
  path: string;
  branch: string;
  project: string | null;
  line: number;
  text: string;
  logins: string[];
  phrase: string | null;
  last: Commit;
};
export type RecordBranch = {
  name: string;
  sha: string;
  ahead: number;
  behind: number;
  capped: boolean;
  last: Commit;
};
export type RecordActivity = Commit & { branch: string };
export type Record = {
  places: Places;
  config_error: string | null;
  /** True until the first compute: everything else is empty, not "nothing yet". */
  pending: boolean;
  computed_at: number | null;
  /** The default branch, "refs/heads/main". */
  ref: string | null;
  built_from: string | null;
  status: RecordStatus | null;
  plan?: RecordPlan | null;
  /** Null without a `projects:` key. */
  projects: RecordProject[] | null;
  notes: RecordNote[];
  branches: RecordBranch[];
  branches_total: number;
  branches_truncated: boolean;
  activity: RecordActivity[];
  for_you: RecordForYou[];
};

/** The repository's record, or null when it has none (no `.githost/` on its default branch). */
export async function loadRecord(
  api: Api,
  repo: string,
): Promise<Record | null> {
  return api.record(repo).catch((e) => {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  });
}

/** How a record names someone: their login where the email claims one, else the commit's name. */
export const whoName = (w: Who): string => w.login ?? w.name ?? w.email;
/** A branch's short name: "refs/heads/project/design" → "project/design". */
export const shortRef = (ref: string): string =>
  ref.replace(/^refs\/heads\//, "");

/** A Markdown line as plain words for a row: list markers, emphasis and code ticks dropped. */
export function plain(line: string): string {
  return line
    .replace(/^\s*(?:[-*+]|\d+\.|>)\s+/, "")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=$|[^\w*])/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .trim();
}
/** A byline ("*design-director, 2026-12-11*") says who wrote it, not where it stands. */
export const isByline = (line: string | null): boolean =>
  !!line && /^\s*[*_(][^*_]*[*_)]\s*$/.test(line);
