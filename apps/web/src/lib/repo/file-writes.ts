// Writing files from the repository's pages (edit and new), as GitHub's pencil and "Add file"
// do: one commit by the signed-in person on repo's commits client, either on the branch they were
// on or on a new branch started from it, after which they open a pull request from it.
//
// Bounds, in subrequests: whether the branch exists and where its tip is, 1 (branchTip); the
// save, 1.

import type * as Commits from "@githost/repo/commits";
import * as CommitsClient from "@githost/repo/commits-client";
import * as RefsClient from "@githost/repo/refs-client";
import type { Services } from "../services/request";
import { badBranchName } from "./branch-writes";
import { onRepo } from "./collab";
import { covers } from "./read";

/** The most a commit from the page carries, in bytes: POST /commits' own limit (docs/api/code.md). */
export const MAX_COMMIT_BYTES = 1024 * 1024;

/**
 * The most one file sent ahead of its commit from the upload page holds, as GitHub's own web upload
 * takes (githost/githost#286): each goes up on its own and is stored as it arrives.
 */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** The most files one upload from the page commits, as on GitHub. */
export const MAX_UPLOAD_FILES = 100;

/** Where the commit goes: on the branch shown, or on a new branch from it (then a pull request). */
export type Target =
  | { readonly kind: "direct"; readonly branch: string }
  | { readonly kind: "branch"; readonly branch: string; readonly from: string };

/** The commit box's fields as posted, or as first shown. */
export interface CommitFields {
  readonly summary: string;
  readonly description: string;
  readonly target: "direct" | "branch";
  readonly newBranch: string;
}

/** What the commit box offers on `branch`: committing directly only where no rule protects it. */
export function commitOffer(
  protectedPatterns: readonly string[],
  branch: string,
): { readonly direct: boolean } {
  return {
    direct: !protectedPatterns.some((p) => covers(p, `refs/heads/${branch}`)),
  };
}

/** GitHub's name for a new branch from the page: `<login>-patch-<n>`, n a short counter-ish number. */
export function patchBranch(login: string): string {
  return `${login}-patch-${1 + Math.floor(Math.random() * 99)}`;
}

/** The fields as first shown. */
export function freshFields(login: string, direct: boolean): CommitFields {
  return {
    summary: "",
    description: "",
    target: direct ? "direct" : "branch",
    newBranch: patchBranch(login),
  };
}

const text = (form: FormData, k: string): string => {
  const v = form.get(k);
  return typeof v === "string" ? v : "";
};

/** The commit box's fields from a post. */
export function postedFields(form: FormData): CommitFields {
  return {
    summary: text(form, "summary").trim(),
    description: text(form, "description").trim(),
    target: text(form, "target") === "branch" ? "branch" : "direct",
    newBranch: text(form, "new_branch").trim(),
  };
}

/** The commit's message: the summary (or GitHub's default for the change) and the description. */
export function messageOf(f: CommitFields, fallback: string): string {
  const head = f.summary !== "" ? f.summary : fallback;
  return f.description !== "" ? `${head}\n\n${f.description}\n` : `${head}\n`;
}

/** Where the commit goes, or why it can't go: the new branch's name checked as git would. */
export function targetOf(
  f: CommitFields,
  on: string,
  direct: boolean,
): Target | { readonly refused: string } {
  if (f.target === "direct") {
    if (!direct)
      return {
        refused: `${on} is protected: its changes go through a pull request. Commit to a new branch and open one.`,
      };
    return { kind: "direct", branch: on };
  }
  const b = f.newBranch.replace(/^refs\/heads\//, "");
  const why = badBranchName(b);
  if (why !== undefined) return { refused: why };
  return { kind: "branch", branch: b, from: on };
}

/** A path typed into the page made into the repository's form, or why it can't be one. */
export function pathOf(
  dir: string,
  typed: string,
): { readonly path: string } | { readonly refused: string } {
  const joined = (dir === "" ? typed : `${dir}/${typed}`).trim();
  const parts = joined.split("/").filter((p) => p !== "");
  if (parts.length === 0 || typed.trim() === "" || typed.trim().endsWith("/"))
    return { refused: "Name the file." };
  if (parts.some((p) => p === "." || p === ".." || p === ".git"))
    return { refused: "A file's path can't have “.”, “..” or “.git” in it." };
  return { path: parts.join("/") };
}

/** The branch's tip, or undefined where `branch` isn't one (a tag, a commit, or gone): one call. */
export async function tipOf(
  s: Services,
  repoId: number,
  branch: string,
): Promise<string | undefined> {
  if (branch === "") return undefined;
  return await onRepo(s, "repo branch tip", (a) =>
    RefsClient.branchTip(a, repoId, branch),
  );
}

/**
 * One text file saved from the editor, as the signed-in person: one call. It lands, merged with
 * whatever else landed since `base` was opened, or comes back unsaved with both edits
 * (Commits.Saved); other refusals are repo's HttpErrors.
 */
export async function saveFile(
  s: Services,
  repoId: number,
  target: Target,
  message: string,
  file: Pick<Commits.Save, "path" | "was" | "base" | "content">,
): Promise<Commits.Saved> {
  return onRepo(s, "repo save file", (a) =>
    CommitsClient.saveFile(a, repoId, {
      branch: target.branch,
      ...(target.kind === "branch" ? { from: target.from } : {}),
      message,
      ...file,
    }),
  );
}

/** The files of a folder as an upload page opened it: names, and the commit they were read at. */
export interface Folder {
  readonly commit: string;
  /** Each file's blob by its name; null where a folder (or a submodule) has the name. */
  readonly files: ReadonlyMap<string, string | null>;
  /** The folder holds more entries than were read. */
  readonly more: boolean;
}

/**
 * Files uploaded into `dir` as one commit, over the folder as the page opened it: one call. A file
 * of the same name is replaced only as it was then; one changed since is a 409 that names it.
 */
export async function uploadFiles(
  s: Services,
  repoId: number,
  target: Target,
  message: string,
  files: readonly (
    | { readonly path: string; readonly content: Uint8Array }
    | { readonly path: string; readonly staged: string }
  )[],
  opened: Folder,
): Promise<Commits.Committed> {
  return onRepo(s, "repo upload files", (a) =>
    CommitsClient.commitFiles(a, repoId, {
      branch: target.branch,
      ...(target.kind === "branch"
        ? { from: target.from }
        : // Only asked for where a file's base isn't known, past the entries read.
          { expect: opened.commit }),
      message,
      edits: files.map((f) => {
        const { path } = f;
        const was = opened.files.get(path.slice(path.lastIndexOf("/") + 1));
        return {
          path,
          ...("staged" in f
            ? { content: null, staged: f.staged }
            : { content: f.content }),
          ...(was !== undefined
            ? { base: was }
            : opened.more
              ? {}
              : { base: null }),
        };
      }),
    }),
  );
}
