// The texts an edit was refused over, as they're stored now (lib/edit-conflict.ts).
import * as IssuesClient from "@githost/repo/issues-client";
import * as PullsClient from "@githost/repo/pulls-client";
import type { StoredTexts } from "../edit-conflict";
import type { Services } from "../services/request";
import { onRepo } from "./collab";

/** One issue's or pull request's texts, each one call. */
export function storedTexts(
  s: Services,
  repoId: number,
  number: number,
): StoredTexts {
  return {
    issue: async () => {
      const i = await onRepo(s, "repo issue", (a) =>
        IssuesClient.get(a, repoId, number),
      );
      return { title: i.title, body: i.body };
    },
    comment: async (id) =>
      (
        await onRepo(s, "repo comment", (a) =>
          IssuesClient.getComment(a, repoId, Number(id)),
        )
      ).body,
    review: async (id) =>
      (
        await onRepo(s, "repo review", (a) =>
          PullsClient.getReview(a, repoId, number, Number(id)),
        )
      ).body,
    lineComment: async (id) =>
      (
        await onRepo(s, "repo line comment", (a) =>
          PullsClient.getLineComment(a, repoId, Number(id)),
        )
      ).body,
  };
}
