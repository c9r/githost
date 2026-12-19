// Removing a commit for good (docs/api/archived-refs.md, "Removing a commit"), on repo's removal
// client: the pages under /<owner>/<repo>/activity/removals ask, read and confirm through these. Repo
// decides who may (members:admin, a signed-in person): the pages offer them only to an administrator.
//
// Bounds, in subrequests: each call 1.

import * as RemovalClient from "@githost/repo/removal-client";
import type * as Removal from "@githost/repo/removal";
import { repoPath } from "../format";
import type { Services } from "../services/request";
import { onRepo } from "./collab";

export type { Removal };

/** Where removals are asked for, and where removal `id` is followed. */
export const removalsPath = (repo: string, id?: number) =>
  `${repoPath(repo)}/activity/removals${id === undefined ? "" : `/${String(id)}`}`;

/** A full commit id, as repo takes it; a person may paste it in capitals or with spaces around. */
export function commitOf(typed: string): string | null {
  const c = typed.trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(c) ? c : null;
}

/** Ask for `commit`'s removal: looking. 400 for a malformed id, 409 while another is under way. */
export const askRemoval = (s: Services, repoId: number, commit: string) =>
  onRepo(s, "repo ask removal", (a) =>
    RemovalClient.askRemoval(a, repoId, commit),
  );

/** Removal `id` as it stands; 404 for none. */
export const readRemoval = (s: Services, repoId: number, id: number) =>
  onRepo(s, "repo removal", (a) => RemovalClient.removalState(a, repoId, id));

/** Confirm a ready removal; 409 unless it's ready. */
export const confirmRemoval = (s: Services, repoId: number, id: number) =>
  onRepo(s, "repo confirm removal", (a) =>
    RemovalClient.confirmRemoval(a, repoId, id),
  );

/** A removal whose next step runs without anyone: the page says so and offers to look again. */
export const underWay = (r: Removal.State): boolean =>
  r.state === "looking" ||
  r.state === "counting" ||
  r.state === "confirmed" ||
  r.state === "clearing" ||
  r.state === "removing";
