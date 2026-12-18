// Writing files from the repository's pages (edit, new, upload), as GitHub's pencil and "Add file"
// do: one commit by the signed-in person on repo's commits client, either on the branch they were
// on or on a new branch started from it, after which they open a pull request from it.
//
// Bounds, in subrequests: whether the branch exists and where its tip is, 1 (branchTip); the
// commit, 1.

import * as CommitsClient from "@githost/repo/commits-client";
import * as RefsClient from "@githost/repo/refs-client";
import type { Services } from "../services/request";
import { onRepo } from "./collab";
import { covers } from "./read";

/** The most a commit from the page carries, in bytes: POST /commits' own limit (docs/api/code.md). */
export const MAX_COMMIT_BYTES = 1024 * 1024;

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

/** Why `name` can't be a branch (git check-ref-format's rules, said plainly), or undefined. */
export function badBranchName(name: string): string | undefined {
  if (name === "") return "Name the new branch.";
  if (
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.endsWith(".") ||
    name.endsWith(".lock") ||
    name.startsWith("-") ||
    name.includes("..") ||
    name.includes("//") ||
    name.includes("@{") ||
    name === "@" ||
    name.split("/").some((p) => p.startsWith(".")) ||
    // Control characters, space, and ~ ^ : ? * [ \ are git's forbidden ones.
    [...name].some((c) => c <= " " || c === "\u007f" || "~^:?*[\\".includes(c))
  )
    return `“${name}” can't be a branch name: use letters, digits, “-”, “_”, “.” and “/”, without spaces.`;
  return undefined;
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

/** The commit, as the signed-in person: one call. Refusals are repo's HttpErrors (409 when a file changed). */
export async function commit(
  s: Services,
  repoId: number,
  target: Target,
  message: string,
  edits: readonly CommitsClient.CommitFileEdit[],
  expect?: string | undefined,
): Promise<{ readonly sha: string }> {
  const done = await onRepo(s, "repo commit files", (a) =>
    CommitsClient.commitFiles(a, repoId, {
      branch: target.branch,
      ...(target.kind === "branch"
        ? { from: target.from }
        : expect !== undefined
          ? { expect }
          : {}),
      message,
      edits,
    }),
  );
  return { sha: done.commit };
}
