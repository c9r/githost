// commit_files (the gateway's; program tests/parity/authority.ts A-707): one commit of file edits by
// the caller, through the Repo's `POST /commits` on S(mcp, collab) for the caller's seal. The Repo
// authorizes it as the route does for anyone (contents:write on the branch, path grants, the plan),
// and checks each edit's base, or the tip against `expect`, inside the commit's transaction. The
// tool keeps main's rule before anything is sent: `expect`, or every edit's base, or `from`.
import * as CommitsClient from "@githost/repo/commits-client";
import type { CommitFileEdit } from "@githost/repo/commits-client";
import { CODE_PURPOSE, readCode } from "./code-tools.ts";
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
  type ToolContext,
  type ToolResult,
} from "./tool.ts";

/** The Repo's limits (Commits.MAX_EDITS, MAX_BYTES), stated in the schema. */
const MAX_EDITS = 100;
/** The most replacements one file's edit makes. */
const MAX_REPLACES = 100;

/** One `old` → `new` of a `replace` edit. */
interface Replacement {
  readonly old: string;
  readonly new: string;
}

/** An edit that changes a file in place: its replacements, applied to the file as read. */
interface ReplaceEdit {
  readonly path: string;
  readonly replace: readonly Replacement[];
  readonly base?: string | null | undefined;
  readonly mode?: number | undefined;
}

type Edit = CommitFileEdit | ReplaceEdit;

const isReplace = (e: Edit): e is ReplaceEdit => "replace" in e;
const OID = /^[0-9a-f]{40}$/;

const EDIT = {
  type: "object",
  properties: {
    path: { type: "string", description: "The file's path in the repository." },
    content: { type: "string", description: "The file's new text (UTF-8)." },
    content_base64: { type: "string", description: "Or its bytes, base64." },
    replace: {
      type: "array",
      minItems: 1,
      maxItems: MAX_REPLACES,
      description:
        "Or change the file in place: each `old` text, which must appear exactly once in the file as it is now (after the replacements before it), becomes its `new`. The file is read at the branch (or `from`), and that read is its base.",
      items: {
        type: "object",
        properties: {
          old: { type: "string", minLength: 1 },
          new: { type: "string" },
        },
        required: ["old", "new"],
        additionalProperties: false,
      },
    },
    delete: {
      type: "boolean",
      const: true,
      description: "Delete the file instead.",
    },
    mode: { type: "string", enum: ["100644", "100755"] },
    base: {
      type: ["string", "null"],
      description:
        "The blob id you read at this path (from read_file's sha), or null if it didn't exist. With every edit's base given, the commit is made on whatever the tip is as long as these files are unchanged.",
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

/** A `replace` list, checked; the message when it's wrong. */
function replacementsOf(v: unknown, at: string): Replacement[] | string {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_REPLACES)
    return at + " must list 1 to " + String(MAX_REPLACES) + " replacements";
  const out: Replacement[] = [];
  for (const [i, r] of v.entries()) {
    const here = at + "[" + String(i) + "]";
    if (!isRecord(r)) return here + " must be an object";
    const old = r["old"];
    const now = r["new"];
    if (typeof old !== "string" || old === "")
      return here + ".old is required: the text to change";
    if (typeof now !== "string") return here + ".new is required";
    out.push({ old, new: now });
  }
  return out;
}

/** One edit, checked; the message when it's wrong. */
function editOf(e: unknown, at: string): Edit | string {
  if (!isRecord(e)) return at + " must be an object";
  const path = e["path"];
  if (typeof path !== "string" || path === "") return at + ".path is required";
  const text = e["content"];
  const b64 = e["content_base64"];
  const del = e["delete"] === true;
  const replaces = e["replace"] !== undefined;
  if (
    [typeof text === "string", typeof b64 === "string", del, replaces].filter(
      Boolean,
    ).length !== 1
  )
    return (
      at + " needs exactly one of content, content_base64, replace or delete"
    );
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
  if (replaces) {
    const replace = replacementsOf(e["replace"], at + ".replace");
    if (typeof replace === "string") return replace;
    if (base === null)
      return at + ": a file replaced in must exist: base can't be null";
    return {
      path,
      replace,
      ...(m !== undefined ? { mode: parseInt(m, 8) } : {}),
      ...(typeof base === "string" ? { base } : {}),
    };
  }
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
      readonly edits: readonly Edit[];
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
  const edits: Edit[] = [];
  for (const [i, e] of list.entries()) {
    const edit = editOf(e, "edits[" + String(i) + "]");
    if (typeof edit === "string") return edit;
    edits.push(edit);
  }
  // A replace edit's base is the blob it's read at.
  const based = edits.every((e) => isReplace(e) || e.base !== undefined);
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

/** How many times `old` appears in `text`, counting from each match's end: at most 2 asked. */
function occurrences(text: string, old: string): number {
  const first = text.indexOf(old);
  if (first === -1) return 0;
  return text.indexOf(old, first + old.length) === -1 ? 1 : 2;
}

/**
 * `text` with each replacement made in turn; the message naming the first `old` that isn't there
 * exactly once.
 */
function replaced(
  text: string,
  replace: readonly Replacement[],
  at: string,
): string | { readonly refused: string } {
  let out = text;
  for (const [i, r] of replace.entries()) {
    const n = occurrences(out, r.old);
    if (n !== 1)
      return {
        refused:
          at +
          ".replace[" +
          String(i) +
          "].old " +
          (n === 0
            ? "isn't in the file as it is now: read it again"
            : "appears more than once: give more of the text around it"),
      };
    const k = out.indexOf(r.old);
    out = out.slice(0, k) + r.new + out.slice(k + r.old.length);
  }
  return out;
}

/**
 * The edits as the Repo takes them: each `replace` made on the file as read at `at` (one read for
 * all of them), with that blob as its base. A tool error when a file isn't there, isn't text the
 * engine reads whole, moved on from a base given, or an `old` isn't there exactly once.
 */
async function resolvedEdits(
  ctx: ToolContext,
  repo: { readonly owner: string; readonly name: string },
  at: string,
  edits: readonly Edit[],
): Promise<CommitFileEdit[] | ToolResult> {
  const paths = edits.filter(isReplace).map((e) => e.path);
  const whole = edits.filter((e): e is CommitFileEdit => !isReplace(e));
  if (paths.length === 0) return whole;
  const read = await readCode(
    ctx,
    repo,
    "blobs",
    { commit: at, paths },
    "commit_files",
  );
  if (!("files" in read)) return read;
  const files = new Map(read.files.map((f) => [f.path, f]));
  const out: CommitFileEdit[] = [];
  for (const [i, e] of edits.entries()) {
    if (!isReplace(e)) {
      out.push(e);
      continue;
    }
    const here = "edits[" + String(i) + "]";
    const f = files.get(e.path);
    if (f === undefined || f.oid === null)
      return badArguments(here + ": no file at " + e.path + " to replace in");
    if (e.base !== undefined && e.base !== f.oid)
      return badArguments(
        here + ": " + e.path + " changed since you read it: read it again",
      );
    // The engine reads text lossily; a file that isn't all UTF-8 comes back with U+FFFD in place of
    // what it couldn't read, and written back, would lose those bytes. A real U+FFFD is refused too.
    if (typeof f.text !== "string" || f.text.includes("\uFFFD"))
      return badArguments(
        here +
          ": " +
          e.path +
          " is too large or not text to change in place: send its content",
      );
    const text = replaced(f.text, e.replace, here);
    if (typeof text !== "string") return badArguments(text.refused);
    out.push({
      path: e.path,
      content: text,
      base: f.oid,
      ...(e.mode !== undefined ? { mode: e.mode } : {}),
    });
  }
  return out;
}

const commitFiles: Tool = {
  name: "commit_files",
  title: "Commit files",
  description:
    "One commit of up to 100 files (1 MiB of content) on a branch, made by githost with you as author, committer and pusher. Each edit gives a file's whole `content`, or `replace`s to make in it (each `old` text exactly once in the file), or `delete`. `expect` is the branch tip you read (log's first commit). Give each edit's `base` (the blob you read, or null for a new file) and the commit is made even if the tip moved, as long as those files didn't; otherwise it's refused, naming the files (status 409), and nothing is written; with every base given, `expect` may be left out. Without `base`, the branch must still be at `expect`. To start a branch, give `from` (a branch or commit) and the new `branch`: this commit creates it, with each edit's base read at `from`.",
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
  // `replace`'s files, read on code.
  otherPurposes: [CODE_PURPOSE],
  // The directory batch, the files `replace` reads (one read, or none), the commit.
  bound: 3,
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
    const edits = await resolvedEdits(
      ctx,
      r,
      from ?? branch ?? "HEAD",
      req.edits,
    );
    if (!Array.isArray(edits)) return edits;
    const done = await ctx.call("repo", (token) =>
      CommitsClient.commitFiles(collab(ctx, token), repoId, {
        ...(branch !== undefined ? { branch } : {}),
        ...(req.expect !== undefined ? { expect: req.expect } : {}),
        ...(from !== undefined ? { from } : {}),
        message,
        edits,
      }),
    );
    const full = names.repo.owner + "/" + names.repo.name;
    // The other open branches on these files, as a push's remote: lines say them (overlaps, §5).
    const told = done.overlaps;
    const overlaps =
      told === undefined
        ? ""
        : "\n" +
          told.lines.join("\n") +
          (told.link === null
            ? ""
            : "\n" +
              told.link.text +
              ": " +
              ctx.links +
              "/" +
              full +
              told.link.path);
    return toolResult(
      false,
      { ...done, page: ctx.links + "/" + full + "/commit/" + done.commit },
      (done.already === true
        ? "already there: " +
          done.commit +
          " holds every file as asked, so nothing was committed"
        : "committed " + done.commit) + overlaps,
    );
  },
};

export { commitFiles };
