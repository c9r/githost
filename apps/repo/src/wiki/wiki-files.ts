// A wiki's files as its default branch has them: what its pages, its saves and its index all read.
import { HttpError } from "@githost/lib/http-error";
import type { CodeGranted, CodeTreeEntry } from "@githost/engine/contract";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as Wiki from "./wiki.ts";

const refuse = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};

/** The wiki's files at `tip`, at most MAX_WIKI_FILES: one call (the engine's tree, recursive). */
async function files(
  context: Repo.Context,
  grant: CodeGranted,
  tip: string,
): Promise<{
  readonly entries: readonly CodeTreeEntry[];
  readonly truncated: boolean;
}> {
  const r = await context.ports.engine.code<{
    readonly entries: readonly CodeTreeEntry[];
    readonly truncated: boolean;
  }>(grant, "tree", {
    // The engine's own params (code-ops.ts tree): a commit, where the surface takes a ref.
    commit: tip,
    path: "",
    recursive: true,
    limit: Wiki.MAX_WIKI_FILES,
  });
  if (!r.ok) return refuse(503, "unavailable", "engine: " + r.message);
  return {
    entries: r.value.entries.filter((e) => e.type === "blob"),
    truncated: r.value.truncated,
  };
}

/** The wiki's default branch: its name, and its tip if it has one. */
function headOf(context: Repo.Context): {
  readonly branch: string;
  readonly tip: string | undefined;
} {
  const wiki = context.entity;
  const branch =
    RefsSql.selectHead(context.sql, wiki.defaultBranch)?.slice(
      "refs/heads/".length,
    ) ?? wiki.defaultBranch;
  return {
    branch,
    tip: RefsSql.select(context.sql, "refs/heads/" + branch)?.oid,
  };
}

export { files, headOf };
