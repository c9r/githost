// commit_files (the gateway's; program tests/parity/authority.ts A-707): one commit of file edits by
// the caller, through the Repo's `POST /commits` on S(mcp, collab) for the caller's seal. The Repo
// authorizes it as the route does for anyone (contents:write on the branch, path grants, the plan),
// and checks each edit's base, or the tip against `expect`, inside the commit's transaction. The
// tool keeps main's rule before anything is sent: `expect`, or every edit's base, or `from`.
import * as CommitsClient from "@githost/repo/commits-client";
import type { CommitFileEdit } from "@githost/repo/commits-client";
import {
  COLLAB_PURPOSE,
  S,
  WRITE_ONCE,
  collab,
  isResult,
  repoName,
  resolve,
} from "./collab-kit.ts";
import {
  badArguments,
  object,
  str,
  toolResult,
  type Tool,
  type ToolArgs,
} from "./tool.ts";

/** The Repo's limits (Commits.MAX_EDITS, MAX_BYTES), stated in the schema. */
const MAX_EDITS = 100;
const OID = /^[0-9a-f]{40}$/;

const EDIT = {
  type: "object",
  properties: {
    path: { type: "string", description: "The file's path in the repository." },
    content: { type: "string", description: "The file's new text (UTF-8)." },
    content_base64: { type: "string", description: "Or its bytes, base64." },
    delete: {
      type: "boolean",
      const: true,
      description: "Delete the file instead.",
    },
    mode: { type: "string", enum: ["100644", "100755"] },
    base: {
      type: ["string", "null"],
      description:
        "The blob id you read at this path (from read_file's sha), or null if it didn't exist. With every edit's base given, the commit lands on whatever the tip is as long as these files are unchanged.",
    },
  },
  required: ["path"],
  additionalProperties: false,
} as const;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** base64 → bytes; undefined when it isn't base64. */
function bytesOf(b64: string): Uint8Array | undefined {
  try {
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/** One edit, checked; the message when it's wrong. */
function editOf(e: unknown, at: string): CommitFileEdit | string {
  if (!isRecord(e)) return at + " must be an object";
  const path = e["path"];
  if (typeof path !== "string" || path === "") return at + ".path is required";
  const text = e["content"];
  const b64 = e["content_base64"];
  const del = e["delete"] === true;
  if (
    [typeof text === "string", typeof b64 === "string", del].filter(Boolean)
      .length !== 1
  )
    return at + " needs exactly one of content, content_base64 or delete";
  let content: Uint8Array | string | null = null;
  if (typeof text === "string") content = text;
  else if (typeof b64 === "string") {
    const bytes = bytesOf(b64);
    if (bytes === undefined) return at + ".content_base64 isn't base64";
    content = bytes;
  }
  const m = e["mode"];
  if (m !== undefined && m !== "100644" && m !== "100755")
    return at + '.mode must be "100644" or "100755"';
  const base = e["base"];
  if (
    base !== undefined &&
    base !== null &&
    !(typeof base === "string" && OID.test(base))
  )
    return at + ".base must be a blob id or null";
  return {
    path,
    content,
    ...(m !== undefined ? { mode: parseInt(m, 8) } : {}),
    ...("base" in e ? { base: typeof base === "string" ? base : null } : {}),
  };
}

/** The request's edits and `expect`, checked as main's plan did; the message when wrong. */
function requestOf(a: ToolArgs):
  | {
      readonly edits: readonly CommitFileEdit[];
      readonly expect: string | null | undefined;
    }
  | string {
  const list = a["edits"];
  if (!Array.isArray(list) || list.length === 0)
    return "edits is required: at least one";
  if (list.length > MAX_EDITS)
    return (
      "at most " + String(MAX_EDITS) + " edits: push larger changes with git"
    );
  const edits: CommitFileEdit[] = [];
  for (const [i, e] of list.entries()) {
    const edit = editOf(e, "edits[" + String(i) + "]");
    if (typeof edit === "string") return edit;
    edits.push(edit);
  }
  const based = edits.every((e) => e.base !== undefined);
  const expect = a["expect"];
  if (!("expect" in a)) {
    if (!based && str(a, "from") === undefined)
      return "expect is required (the branch tip you read, or null for an empty repository) unless every edit gives its base";
    return { edits, expect: undefined };
  }
  if (expect !== null && !(typeof expect === "string" && OID.test(expect)))
    return "expect must be a commit id, or null for an empty repository";
  return { edits, expect };
}

const commitFiles: Tool = {
  name: "commit_files",
  title: "Commit files",
  description:
    "One commit of up to 100 files (1 MiB of content) on a branch, made by githost with you as author, committer and pusher. `expect` is the branch tip you read (log's first commit). Give each edit's `base` (the blob you read, or null for a new file) and the commit lands even if the tip moved, as long as those files didn't; otherwise it's refused, naming the files (status 409), and nothing is written; with every base given, `expect` may be left out. Without `base`, the branch must still be at `expect`. To start a branch, give `from` (a branch or commit) and the new `branch`: this commit creates it, with each edit's base read at `from`.",
  inputSchema: object(
    {
      repo: S.repo,
      branch: {
        type: "string",
        description:
          "Default: the default branch. It must exist, unless `from` is given: then it must not.",
      },
      from: {
        type: "string",
        description:
          "Start `branch` here (a branch name or a commit id): the commit creates the branch. Leave out `expect`.",
      },
      expect: {
        type: ["string", "null"],
        description:
          "The branch tip you read; null only for an empty repository's first commit. Optional when every edit gives its base.",
      },
      message: { type: "string" },
      edits: { type: "array", items: EDIT, minItems: 1, maxItems: MAX_EDITS },
    },
    ["repo", "message", "edits"],
  ),
  annotations: { title: "Commit files", ...WRITE_ONCE },
  purpose: COLLAB_PURPOSE,
  // The directory batch, the commit.
  bound: 2,
  write: true,
  async handler(a, ctx) {
    const r = repoName(a);
    if (typeof r === "string") return badArguments(r);
    const branch = str(a, "branch");
    const from = str(a, "from");
    if (from !== undefined && branch === undefined)
      return badArguments("from needs branch: the new branch's name");
    const message = str(a, "message");
    if (message === undefined) return badArguments("message is required");
    const req = requestOf(a);
    if (typeof req === "string") return badArguments(req);
    const names = await resolve(ctx, r.owner, r.name, []);
    if (isResult(names)) return names;
    const repoId = names.repo.id;
    const done = await ctx.call("repo", (token) =>
      CommitsClient.commitFiles(collab(ctx, token), repoId, {
        ...(branch !== undefined ? { branch } : {}),
        ...(req.expect !== undefined ? { expect: req.expect } : {}),
        ...(from !== undefined ? { from } : {}),
        message,
        edits: req.edits,
      }),
    );
    const full = names.repo.owner + "/" + names.repo.name;
    return toolResult(
      false,
      { ...done, page: ctx.links + "/" + full + "/commit/" + done.commit },
      "committed " + done.commit,
    );
  },
};

export { commitFiles };
