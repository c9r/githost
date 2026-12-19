// A wiki's edits (design w4-w6; program#395): each is one commit to the wiki. Who made it, the days
// a list is grouped by, and the versions a compare address names.
import type { Commit } from "./api.ts";
import { dayOf } from "./format.ts";
import { isOwn, nameOfFile } from "./wiki.ts";
import { RENAMED } from "./wiki-renames.ts";

export interface Editor {
  name: string;
  kind: "agent" | "user" | undefined;
}

/** Who made an edit: whoever pushed it, else the commit's author. */
export function editorOf(commit: Commit): Editor {
  const pusher = commit.provenance?.pushed_by ?? undefined;
  return {
    name: pusher?.login ?? commit.pushedBy?.agent ?? commit.author.name,
    kind:
      pusher === undefined
        ? undefined
        : pusher.kind === "agent"
          ? "agent"
          : "user",
  };
}

const OID = /^[0-9a-f]{40}$/;
/** A whole commit id: what a version's address, and the forms about versions, carry. */
export const isOid = (s: unknown): s is string =>
  typeof s === "string" && OID.test(s);

/** What `_compare/<arg>` names: one edit, or two versions as `older...newer`; null for neither. */
export function versionsOf(
  arg: string,
): { edit: string } | { from: string; to: string } | null {
  if (OID.test(arg)) return { edit: arg };
  const [from, to, ...rest] = arg.split("...");
  return isOid(from) && isOid(to) && rest.length === 0 ? { from, to } : null;
}

/**
 * The one file of the wiki's a commit edits, as a page's history tells it; undefined for a commit
 * that says more than that (several pages, or an image with one). A rename takes the sidebar's links
 * and the list of old names with it, and is still an edit to its page.
 */
export function fileEdited(
  files: readonly { readonly path: string; readonly status: string }[],
): { readonly name: string; readonly path: string } | undefined {
  const named = files
    .filter((f) => f.path !== RENAMED)
    .map((f) => {
      const base = (f.path.split("/").at(-1) ?? "").replace(/\.md$/i, "");
      const own = isOwn(base) && /\.md$/i.test(f.path);
      return { ...f, own, name: own ? base : nameOfFile(f.path) };
    });
  const moved = named.filter((f) => !f.own && f.status === "renamed");
  const one =
    named.length === 1
      ? named[0]
      : moved.length === 1 && named.every((f) => f.own || f === moved[0])
        ? moved[0]
        : undefined;
  return one?.name === undefined
    ? undefined
    : { name: one.name, path: one.path };
}

/** Edits in the order given, in runs of the same day in the reader's zone. */
export function byDay(
  commits: readonly Commit[],
): { day: string; commits: Commit[] }[] {
  const days: { day: string; commits: Commit[] }[] = [];
  for (const c of commits) {
    const day = dayOf(c.committer.at);
    const last = days.at(-1);
    if (last?.day === day) last.commits.push(c);
    else days.push({ day, commits: [c] });
  }
  return days;
}

/** What an edit to a page touched, by the headings its text is under; "" where that says nothing. */
export function touched(before: string, after: string): string {
  const parts = (src: string): Map<string, string> => {
    const out = new Map<string, string>();
    let head = "";
    let fence: string | undefined;
    for (const line of src.split(/\r?\n/)) {
      const mark = /^\s*(```+|~~~+)/.exec(line)?.[1];
      if (mark !== undefined)
        fence =
          fence === undefined
            ? mark.slice(0, 3)
            : mark.startsWith(fence)
              ? undefined
              : fence;
      const h =
        fence === undefined && mark === undefined
          ? /^#{2,6}\s+(.+?)\s*#*\s*$/.exec(line)
          : null;
      if (h !== null) head = (h[1] ?? "").replace(/[*_`[\]]/g, "");
      out.set(head, `${out.get(head) ?? ""}${line.trimEnd()}\n`);
    }
    return out;
  };
  const [was, is] = [parts(before), parts(after)];
  const changed = [...new Set([...is.keys(), ...was.keys()])].filter(
    (h) => (was.get(h) ?? "").trim() !== (is.get(h) ?? "").trim(),
  );
  const [first, second] = changed;
  if (first === undefined) return "";
  if (first === "" && second === undefined)
    return is.size > 1 || was.size > 1 ? "the opening" : "";
  const named = changed.filter((h) => h !== "");
  const says =
    named.length <= 2
      ? named.join(" and ")
      : `${named[0] ?? ""} and ${String(named.length - 1)} more sections`;
  return says.length > 60 ? `${says.slice(0, 59).trimEnd()}…` : says;
}
