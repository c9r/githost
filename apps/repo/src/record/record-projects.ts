// Making a project (the gateway's projects/routes.ts): a folder with its status file, one commit by
// the caller on the default branch, through CommitsOps.commitFiles. Apart from record-ops.ts, which
// refs-ops.ts reads on every ref update, so commits-ops.ts (which writes refs) isn't in its imports.
import { HttpError } from "@githost/lib/http-error";
import * as CommitsOps from "../commits/commits-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { configOf } from "./record-config.ts";
import * as RecordSql from "./record-sql.ts";
import type * as Record_ from "./record.ts";

const HEADS = "refs/heads/";

/**
 * A project's folder name from its name: lowercase words joined by hyphens, at most 60 characters
 * (the gateway's projectSlug). Accents go with the combining marks NFKD splits off.
 */
function projectSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
}

function refuse(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

/**
 * POST /record/projects: `<parent>/<slug(name)>/<status file>` holding "# <name>\n\nJust started.\n",
 * one commit by the caller on the default branch's tip, through CommitsOps.commitFiles (so a push's
 * rules hold: `answer` is can()'s contents:write on that branch, and the path grants). The status
 * file is the config's first plain `status:` name, as the last pass read it (the convention's before
 * any). 409 with no commits or a status file already there; 422 with status files turned off.
 */
async function createProject(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  req: Record_.NewProject,
  /** A new branch to start it on instead, from the default branch's tip (proposalBranch's). */
  onto: string | null = null,
): Promise<Record_.ProjectMade> {
  const { sql, entity } = access.context;
  const slug = projectSlug(req.name);
  if (slug === "")
    refuse(
      422,
      "validation",
      "name must have a letter or digit: the folder is named for it",
    );
  const branch = entity.defaultBranch;
  const tip = RefsSql.select(sql, HEADS + branch)?.oid;
  if (tip === undefined)
    refuse(
      409,
      "conflict",
      "this repository has no commits yet: a project is a commit on its default branch",
    );
  const row = RecordSql.selectSummary(sql);
  const config =
    row === undefined || row.githost === 0
      ? configOf({ keys: {}, warnings: [] })
      : (JSON.parse(row.body) as Record_.Stored).config;
  const status = config.status
    .map((f) => f.replace(/^\/+|\/+$/g, ""))
    .find((f) => f !== "" && !f.includes("/"));
  if (status === undefined)
    refuse(
      422,
      "validation",
      "status files are turned off in this repository (`status: []` in .githost/config), so a project has no file to start with",
    );
  const dir = req.parent === "" ? slug : req.parent + "/" + slug;
  const path = dir + "/" + status;
  const taken = (): never =>
    refuse(
      409,
      "conflict",
      dir + " already holds a status file (" + path + ")",
    );
  try {
    const made = await CommitsOps.commitFiles(access, answer, {
      ...(onto === null
        ? { branch, expect: tip }
        : { branch: onto, expect: null, from: tip }),
      message: "Project: " + req.name + "\n",
      edits: [
        {
          path,
          content: new TextEncoder().encode(
            "# " + req.name + "\n\nJust started.\n",
          ),
          // No file there: a status file already there is a 409 naming it.
          base: null,
        },
      ],
    });
    // commitFiles answers a commit whose files are all already as asked with the tip (a retry of
    // one it made): here that is a project started before with the same name, not a new one.
    if (made.already === true) taken();
    return { path, commit: made.commit, branch: onto, pull: null };
  } catch (e) {
    if (
      e instanceof HttpError &&
      e.status === 409 &&
      e.message.startsWith("changed since you read it:") &&
      e.message.includes(path)
    )
      taken();
    throw e;
  }
}

/** A project's title: its status heading, when its folder is named for it (start writes both). */
function titleOf(name: string, heading: string | null): string | null {
  return heading !== null && heading !== name && projectSlug(heading) === name
    ? heading
    : null;
}

/**
 * The branch a project is proposed on where the default branch takes only pull requests: the
 * config's `branch:` pattern for it (`project/{name}`), else `project/<slug>`.
 */
function proposalBranch(access: Repo.ContextAccess, name: string): string {
  const row = RecordSql.selectSummary(access.context.sql);
  const pattern =
    row === undefined || row.githost === 0
      ? null
      : (JSON.parse(row.body) as Record_.Stored).config.branch;
  const slug = projectSlug(name);
  return pattern !== null && pattern.includes("{name}")
    ? pattern.replace("{name}", slug)
    : "project/" + slug;
}

export { createProject, projectSlug, proposalBranch, titleOf };
