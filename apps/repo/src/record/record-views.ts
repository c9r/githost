// A project's saved views (record-views-file.ts): `<issues folder>/views.yaml`, the nearest up the
// project tree winning whole, as the schema's does. Read through the engine (the index doesn't
// hold the file): one `blobs` read of every candidate up the tree. A change is one commit as the
// caller to the project's own file (started from the inherited views when it has none), against
// the blob read, so a change to the file meanwhile is a 409 rather than lost; writeViews merges per
// entry, so the page's read only has to match the view it changed.
//
// Subrequests: a read, can() 1 and the engine 1. A change, can() 1, the caller's login ≤ 1, the
// engine 1, commitFiles ≤ 12: ≤ 15.
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as RecordOps from "./record-ops.ts";
import * as RecordSchema from "./record-schema.ts";
import * as RecordSql from "./record-sql.ts";
import * as ViewsFile from "./record-views-file.ts";
import * as RecordWrites from "./record-writes.ts";
import type * as Record_ from "./record.ts";

/** The project's views.yaml candidates, nearest first, and its own. */
function candidates(
  access: Repo.ContextAccess,
  project: string,
): { readonly paths: readonly string[]; readonly own: string } {
  const { sql } = access.context;
  if (project !== "" && RecordSql.selectProject(sql, project) === undefined)
    RecordWrites.fail(404, "not-found", `no project at ${project}`);
  const folder = RecordWrites.issuesFolder(access.context);
  const paths = RecordSchema.chain(sql, project).map(
    (p) => RecordSchema.issueFolder(p, folder) + "/views.yaml",
  );
  return { paths, own: paths[0] ?? folder + "/views.yaml" };
}

/** Each candidate as the branch holds it: the nearest that exists wins, and the project's own. */
async function readChain(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  project: string,
): Promise<{
  readonly own: string;
  readonly ownFile: {
    readonly oid: string | null;
    readonly text: string | null;
  };
  readonly nearest:
    | { readonly path: string; readonly text: string | null }
    | undefined;
}> {
  const { paths, own } = candidates(access, project);
  const files = await RecordWrites.readFiles(
    access,
    {
      subject: answer.subject,
      branch: access.context.entity.defaultBranch,
    },
    paths,
  );
  const nearest = files.find((f) => f.oid !== null);
  const ownFile = files[0] ?? { oid: null, text: null };
  return {
    own,
    ownFile,
    nearest:
      nearest === undefined
        ? undefined
        : { path: nearest.path, text: nearest.text },
  };
}

/** GET /record/views?project=. */
async function readViews(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  project: string,
): Promise<Record_.Views> {
  // A repository with no record yet (an empty one, before its first push) has no issue folder to
  // hold views: none, as a project with no views.yaml reads. Only a save needs the folder (422).
  if (RecordOps.issuesFolderOf(access.context.sql) === null) {
    if (project !== "")
      RecordWrites.fail(404, "not-found", `no project at ${project}`);
    return { project, source: null, own: "", views: [], warnings: [] };
  }
  const { own, nearest } = await readChain(access, answer, project);
  if (nearest === undefined)
    return { project, source: null, own, views: [], warnings: [] };
  if (nearest.text === null)
    return {
      project,
      source: nearest.path,
      own,
      views: [],
      warnings: [`${nearest.path} is too large to read here`],
    };
  const read = ViewsFile.parseViews(nearest.text);
  return {
    project,
    source: nearest.path,
    own,
    views: read.views,
    warnings: read.warnings,
  };
}

/** POST /record/views?project=: one change (save, add, rename, move, delete), one commit. */
async function changeViews(
  access: Repo.ContextAccess,
  answer: CanAnswer,
  project: string,
  change: ViewsFile.ViewOp,
): Promise<Record_.ViewsWritten> {
  const { context } = access;
  const writer = RecordWrites.writerOf(context, answer, "record");
  await RecordWrites.callerOf(context, answer);
  const { own, ownFile, nearest } = await readChain(access, answer, project);
  const fromOwn = ownFile.oid !== null;
  if (fromOwn && ownFile.text === null)
    RecordWrites.fail(
      422,
      "validation",
      `${own} is too large to change here: change it with git`,
    );
  // A project with no file of its own starts one from the views it inherits: one it can't read
  // would start a file that hides every one of them, so that's refused.
  // With none to inherit, it starts from the built-in board, so the tab the page showed is still there.
  let inherited: ViewsFile.SavedView[] = [ViewsFile.BUILT_IN];
  if (!fromOwn && nearest !== undefined) {
    if (nearest.text === null)
      RecordWrites.fail(
        422,
        "validation",
        `${nearest.path} is too large to start this project's views from: change it with git`,
      );
    // Whatever it doesn't read (not YAML, or YAML of the wrong shape) would be left out of the new
    // file, and so hidden here: each warning is something left out.
    const parsed = ViewsFile.parseViews(nearest.text);
    const broken = parsed.warnings[0];
    if (broken !== undefined)
      RecordWrites.fail(
        422,
        "validation",
        `${nearest.path}: ${broken} Fix it with git before this project saves views of its own.`,
      );
    inherited = parsed.views;
  }
  const w = ViewsFile.writeViews(
    fromOwn ? ownFile.text : null,
    change,
    inherited,
  );
  if ("refused" in w)
    RecordWrites.fail(
      w.kind === "conflict" ? 409 : 422,
      w.kind === "conflict" ? "conflict" : "validation",
      w.refused,
    );
  const committed = await RecordWrites.commit(access, writer, w.message, [
    {
      path: own,
      content: new TextEncoder().encode(w.text),
      base: ownFile.oid,
    },
  ]);
  // The index holds nothing of views.yaml, which is read when the page is: it's as caught up as it was.
  if (writer.branch === context.entity.defaultBranch)
    RecordSql.noteAt(context.sql, committed.old, committed.commit);
  return { path: own, commit: committed.commit, slug: w.slug };
}

export { readViews, changeViews };
