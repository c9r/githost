// The path rule (ISSUES-DB.md "Who may write", keeping 5c7b1667b's rule with nothing on the issue):
// a caller limited to some paths writes an issue only where its paths cover the folder of every
// folder-Project the issue is an item of, on every write (open, edit, comment, close). Adding an
// item to a folder-Project, or removing one, is judged on that Project's folder, so a move between
// folders is judged at both ends. An issue in no folder-Project is judged as GitHub judges it.
// Relinking or unlinking a folder's Project is judged on the folder it leaves as well as the one it
// takes. Writes to a folder-Project's items (values, Status, position, drafts) are judged on its
// folder too, as mayMoveItem judges them, asked by the Project (POST …/writes).
// Local reads only: the issue's memberships and the folder links here.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import type { PathGate } from "../repo/path-gate.ts";
import * as ProjectItemsSql from "./project-items-sql.ts";

/** A folder as the gate reads it: the folder itself, `projects/hooks/`. */
const asFolder = (path: string): string => path + "/";

/** 403 unless `paths` cover every one of `folders`. */
function judge(
  paths: PathGate | undefined,
  folders: readonly string[],
  what: string,
): void {
  if (paths === undefined || !paths.limited || folders.length === 0) return;
  const answer = paths.check(folders.map(asFolder), true);
  if (answer.ok) return;
  throw new HttpError({
    status: 403,
    type: "forbidden",
    message: `${what} is in ${answer.path ?? "a folder"}'s Project, and ${answer.reason}`,
  });
}

/** An issue's write: every folder-Project it's an item of. */
function mayWriteIssue(
  sql: SqlStorage,
  paths: PathGate | undefined,
  number: number,
): void {
  if (paths === undefined || !paths.limited) return;
  judge(paths, ProjectItemsSql.foldersOf(sql, number), "#" + String(number));
}

/** An item added to Project `projectId`, or removed from it: its folder, when it's a folder's here. */
function mayMoveItem(
  sql: SqlStorage,
  paths: PathGate | undefined,
  projectId: number,
): void {
  const folder = ProjectItemsSql.folderOf(sql, projectId);
  judge(paths, folder === undefined ? [] : [folder], "this Project");
}

/**
 * Project `projectId` becomes the board of folder `path` here, or of none (undefined): judged on the
 * new folder and on the one it replaces, since lifting a folder's narrowing is a write to it too.
 */
function mayRelink(
  sql: SqlStorage,
  paths: PathGate | undefined,
  projectId: number,
  path: string | undefined,
): void {
  const was = ProjectItemsSql.folderOf(sql, projectId);
  const folders = [path, was].filter((f) => f !== undefined);
  judge(paths, [...new Set(folders)], "this Project");
}

export { mayMoveItem, mayRelink, mayWriteIssue };
