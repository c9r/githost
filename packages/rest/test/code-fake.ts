// RepoService's /code/:action as rest's tests see it: one repository's commit at `main` (and by its
// sha), authored by mona at her noreply address, pushed by her agent with a chain known by id only;
// anything else not found, as the Repo object answers an unknown ref.
import type { CodeActions } from "@githost/engine/contract";
import { ACCOUNTS } from "@githost/auth/fixtures/fixture";

export const HEAD = "c".repeat(40);
export const PARENT = "b".repeat(40);
export const TREE = "d".repeat(40);

const SIGNATURE = {
  name: "Mona",
  email: String(ACCOUNTS.person) + "+mona@noreply.githost.test",
  at: Date.UTC(2026, 11, 14, 12),
};

const PROVENANCE: CodeActions["commit"]["answer"]["provenance"] = {
  pushed_by: { login: "mona/scout", id: null, type: "Bot", kind: "agent" },
  on_behalf_of: { login: "mona", id: ACCOUNTS.person },
  chain: null,
  chain_ids: [ACCOUNTS.person],
  sessions: [{ url: "https://claude.ai/code/session_01", via: "push" }],
};

/** 302 files: past the engine's 300, which it lists, `filesTruncated` and `totalFiles` saying so. */
export const COMMIT: CodeActions["commit"]["answer"] = {
  oid: HEAD,
  tree: TREE,
  parents: [PARENT],
  author: SIGNATURE,
  committer: SIGNATURE,
  message: "Wrap the header\n",
  pushedBy: {
    agent: "mona/scout",
    at: Date.UTC(2026, 11, 14, 13),
    seq: 4,
    ref: "refs/heads/main",
  },
  provenance: PROVENANCE,
  stats: { additions: 300, deletions: 1, total: 301 },
  files: Array.from({ length: 300 }, (_, i) => ({
    path: "src/f" + String(i).padStart(3, "0") + ".ts",
    oldPath: null,
    status: "modified" as const,
    additions: 1,
    deletions: 0,
    changes: 1,
    binary: false,
    // The first file's patch is past the engine's size: it made none.
    patch: i === 0 ? null : "@@ -1 +1,2 @@\n x\n+y",
    sha: "e".repeat(40),
  })),
  filesTruncated: true,
  totalFiles: 302,
};

/** RepoService's answer to a code read: the commit, its log, or not found. */
export function codeHandler(
  _object: string,
  method: string,
  url: URL,
  body: unknown,
): unknown {
  const action = url.pathname.replace(/^\/code\//, "");
  const params =
    typeof body === "object" && body !== null && "params" in body
      ? body.params
      : undefined;
  const ref =
    typeof params === "object" && params !== null
      ? "oid" in params
        ? params.oid
        : "ref" in params
          ? params.ref
          : undefined
      : undefined;
  if (method !== "POST" || (ref !== "main" && ref !== HEAD))
    return { ok: false, status: 404, value: { error: "unknown ref" } };
  if (action === "commit") return { ok: true, value: COMMIT };
  if (action === "log") {
    const {
      tree: _tree,
      stats: _s,
      files: _f,
      filesTruncated: _t,
      totalFiles: _n,
      ...one
    } = COMMIT;
    return { ok: true, value: [one] };
  }
  return { ok: false, status: 404, value: { error: "no such action" } };
}
