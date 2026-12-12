/**
 * The record home's data: a program repository read as where things stand. The types are
 * collab-lead's Record v0 (program project/collab, projects/collab/notebooks/record.md) with
 * plat-record's additive fields, served by GET /api/repos/:repo/record once that route lands.
 *
 * Until it does, `loadRecord` builds the same shape from endpoints the web app already has,
 * with a fixed number of calls (for frames only: the page lands on the route, one read) (never more as the repository grows): swapping in the route is
 * the one line in `loadRecord`.
 */
import type { Api, BranchRow, Commit as ApiCommit, CommitDetail } from "./api";

export type Who = { login: string | null; name: string | null; email: string; kind: "agent" | "human" | "unknown"; owner: string | null };
export type Commit = { sha: string; subject: string; date: string; author: Who };
export type RecordStatus = { path: string; markdown: string; truncated: boolean; last: Commit | null };
export type RecordProject = {
  name: string;
  path: string;
  status_line: string | null;
  last: Commit;
  authors: Who[];
  branch: { name: string; sha: string; ahead: number; behind: number; capped: boolean; status_line: string | null; last: Commit } | null;
};
export type RecordNote = { path: string; project: string | null; heading: string; last: Commit };
export type RecordForYou = { path: string; branch: string; project: string | null; line: number; text: string; logins: string[]; phrase: string | null; last: Commit };
export type RecordBranch = { name: string; sha: string; ahead: number; behind: number; capped: boolean; last: Commit };
export type RecordActivity = { branch: string; sha: string; subject: string; date: string; author: Who };
export type Places = { status: string | null; projects: string[] };
export type Record = {
  ref: string;
  built_from: string;
  /** When the summary was computed (ms), null before the first. */
  computed_at: number | null;
  /** True until the first compute: everything else is empty, not "nothing yet". */
  pending: boolean;
  /** The places `.githost/config` names on the default branch; null when the repository has no config (no record). */
  places: Places | null;
  status: RecordStatus | null;
  projects: RecordProject[];
  notes: RecordNote[];
  for_you: RecordForYou[];
  branches: RecordBranch[];
  branches_total: number;
  branches_truncated: boolean;
  activity: RecordActivity[];
};

/** Who wrote it, from the commit author: agents commit as <name>@agents.invalid. */
export function who(name: string, email: string): Who {
  const agent = /^([^@]+)@agents\.invalid$/i.exec(email)?.[1] ?? null;
  const login = agent ?? /^([^@+]+)@githost$/i.exec(email)?.[1] ?? null;
  return { login, name: name || null, email, kind: agent ? "agent" : login ? "human" : "unknown", owner: null };
}

const iso = (at: number) => new Date(at < 1e12 ? at * 1000 : at).toISOString();
const firstLine = (s: string) => s.split("\n", 1)[0].trim();

function commitOf(c: ApiCommit): Commit {
  return { sha: c.oid, subject: firstLine(c.message), date: iso(c.author.at), author: who(c.author.name, c.author.email) };
}
function tipOf(b: BranchRow): Commit {
  return { sha: b.oid, subject: "", date: iso(b.author.at), author: who(b.author.name, b.author.email) };
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
let projectOf = (_path: string): string | null => null;
const projectIn = (roots: string[]) => {
  const re = roots.length ? new RegExp(`^(?:${roots.map(esc).join("|")})/([^/]+)/`) : null;
  return (path: string) => (re ? re.exec(path)?.[1] ?? null : null);
};

/** `.githost/config`'s two keys for the record: `status: FILE` and `projects: DIR[, DIR…]`. */
export function parsePlaces(text: string): Places {
  const get = (k: string) => new RegExp(`^\\s*${k}\\s*:\\s*(.+?)\\s*(?:#.*)?$`, "m").exec(text)?.[1] ?? null;
  const status = get("status");
  const projects = (get("projects") ?? "").replace(/^\[|\]$/g, "").split(/[\s,]+/).map((d) => d.replace(/^["']|["']$/g, "").replace(/^\/+|\/+$/g, "")).filter(Boolean);
  return { status: status ? status.replace(/^["']|["']$/g, "").replace(/^\/+/, "") : null, projects };
}

/** The first heading of a Markdown document, else its first non-empty line. */
export function headingOf(md: string, fallback: string): string {
  const lines = md.split("\n").map((l) => l.trim()).filter(Boolean);
  const h = lines.find((l) => /^#{1,6}\s/.test(l));
  return (h ?? lines[0] ?? fallback).replace(/^#{1,6}\s+/, "").slice(0, 160);
}

/** A rendered document's first heading, as Markdown, for headingOf. */
function htmlHeading(html: string): string {
  const m = /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(html);
  const text = (m?.[1] ?? "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
  return text ? `# ${text}` : "";
}

/** The status line a project row shows: its STATUS.md's first line of prose under any heading. */
export function statusLineOf(md: string): string | null {
  const line = md.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("#") && !/^[-=]{3,}$/.test(l) && !l.startsWith("<!--") && !/^[*_].*[*_]$/.test(l));
  return line ? line.replace(/^[-*>]\s+/, "").slice(0, 200) : null;
}

/** Lines asking for someone: an @login, or a decision handed to the owner. */
export function askingLines(md: string, me: string | null): { line: number; text: string; phrase: string | null }[] {
  const at = me ? new RegExp(`(^|[^\\w@])@${me.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i") : null;
  const owner = /\b(owner['’]s call|reserved|waiting on the owner)\b/i;
  const out: { line: number; text: string; phrase: string | null }[] = [];
  md.split("\n").forEach((l, i) => {
    const phrase = owner.exec(l)?.[1] ?? null;
    if ((at && at.test(l)) || phrase) out.push({ line: i + 1, text: l.trim().replace(/^[-*>#\s]+/, "").slice(0, 240), phrase });
  });
  return out;
}

// The stub's fixed reach: each a hard cap, so the page's calls never grow with the repository.
const RECENT = 20; // commits on the default branch
const DETAILED = 8; // of those, read for the files they touched
const PROJECT_STATUS = 6; // projects whose STATUS.md is read
const NOTES = 6;
const PROJECTS = 12;

/** One at a time: the stub's reads in a burst get refused locally (the route does one read). */
async function serial<T, R>(xs: T[], f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (const x of xs) out.push(await f(x));
  return out;
}
const miss = (what: string) => (e: unknown) => {
  console.warn(`record stub: ${what}: ${e instanceof Error ? e.message : String(e)}`);
  return null;
};

/**
 * The record of `repo` for `me` (a login, for For you). The real route replaces the body with
 * `return api.record(repo)`.
 */
export async function loadRecord(api: Api, repo: string, me: string | null): Promise<Record | null> {
  const config = await api.blob(repo, { path: ".githost/config" }).then((b) => b.content).catch(() => null);
  if (config == null) return null;
  const places = parsePlaces(config);
  const root = places.projects[0] ?? null; // the stub reads one projects folder; the route reads them all
  projectOf = projectIn(places.projects);
  const [summary, recent, projectsTree, rootStatus] = await Promise.all([
    api.branches(repo, { per_page: 100 }),
    api.commits(repo, { limit: RECENT }).catch(() => [] as ApiCommit[]),
    root ? api.tree(repo, { path: root }).catch(() => null) : null,
    places.status ? api.blob(repo, { path: places.status }).catch(() => null) : null,
  ]);
  const statusName = places.status?.split("/").pop() ?? null;
  const short = (n: string) => n.replace(/^refs\/heads\//, "");
  const ref = short(summary.default ?? "main");
  const built_from = recent[0]?.oid ?? "";
  const details: CommitDetail[] = await serial(recent.slice(0, DETAILED), (c) => api.commit(repo, c.oid).catch(miss(`commit ${c.oid}`))).then((d) =>
    d.filter((x): x is CommitDetail => !!x),
  );

  // Who touched each project folder lately, and when, from the commits read in detail.
  const touched = new Map<string, { last: Commit; authors: Map<string, Who> }>();
  const changedMd = new Map<string, Commit>();
  for (const d of details) {
    const c = commitOf(d);
    for (const f of d.files) {
      if (f.status === "deleted") continue;
      const p = projectOf(f.path);
      if (p) {
        const t = touched.get(p) ?? { last: c, authors: new Map() };
        if (t.authors.size < 5) t.authors.set(c.author.login, c.author);
        touched.set(p, t);
      }
      if (/\.md$/i.test(f.path) && f.path.split("/").pop() !== statusName && !changedMd.has(f.path)) changedMd.set(f.path, c);
    }
  }

  const branchRows = summary.branches.filter((b) => !b.default);
  const branches: RecordBranch[] = branchRows.map((b) => ({ name: short(b.name), sha: b.oid, ahead: b.ahead ?? 0, behind: b.behind ?? 0, capped: b.countsCapped, last: tipOf(b) }));
  const branchOf = new Map(branches.filter((b) => b.name.startsWith("project/")).map((b) => [b.name.slice("project/".length), b]));

  // Projects: folders under the configured projects folder, joined with their project/<name> branches; newest change first.
  const folders = (projectsTree?.entries ?? []).filter((e) => e.type === "tree").map((e) => e.name);
  const tipAt = (name: string) => {
    const t = touched.get(name)?.last.date ?? "";
    const b = branchOf.get(name)?.last.date ?? "";
    return t > b ? t : b;
  };
  const ordered = folders.sort((a, b) => tipAt(b).localeCompare(tipAt(a))).slice(0, PROJECTS);
  const statusDocs = await serial(ordered.slice(0, statusName ? PROJECT_STATUS : 0), (p) =>
    api.blob(repo, { path: `${root}/${p}/${statusName}` }).then((b) => b.content).catch(miss(`blob ${p}`)),
  );
  const fallback = recent[0] ? commitOf(recent[0]) : null;
  const projects: RecordProject[] = ordered.flatMap((name, i) => {
    const t = touched.get(name);
    const branch = branchOf.get(name) ?? null;
    const last = t?.last ?? branch?.last ?? fallback;
    if (!last) return [];
    const authors = [...(t?.authors.values() ?? [])];
    if (branch && !authors.some((a) => a.login === branch.last.author.login) && authors.length < 5) authors.push(branch.last.author);
    const md = statusDocs[i];
    return [{ name, path: `${root}/${name}`, status_line: md ? statusLineOf(md) : null, last, authors, branch: branch && { name: branch.name, sha: branch.sha, ahead: branch.ahead, behind: branch.behind, capped: branch.capped, status_line: null, last: branch.last } }];
  });

  // Recent notes: their headings need their text; read the newest few.
  const notePaths = [...changedMd.entries()].slice(0, NOTES);
  // The engine's rendering gives the heading even where a large file's raw text isn't returned.
  const noteText = await serial(notePaths, ([path]) => api.readme(repo, { path }).then((r) => (r ? htmlHeading(r.html) : "")).catch((e) => miss(`readme ${path}`)(e) ?? ""));
  const notes: RecordNote[] = notePaths.map(([path, last], i) => ({ path, project: projectOf(path), heading: headingOf(noteText[i], path.split("/").pop() ?? path), last }));

  const statusLast = details.find((d) => d.files.some((f) => f.path === rootStatus?.path));
  const status: RecordStatus | null =
    rootStatus && rootStatus.content != null ? { path: rootStatus.path, markdown: rootStatus.content, truncated: false, last: statusLast ? commitOf(statusLast) : null } : null;

  // For you: lines in the documents already read that ask for the viewer or the owner.
  const read: [string, string | null, Commit][] = [
    ...(status && (status.last ?? fallback) ? [[status.path, status.markdown, status.last ?? fallback!] as [string, string, Commit]] : []),
    ...statusDocs.map((md, i) => [`${root}/${ordered[i]}/${statusName}`, md, touched.get(ordered[i])?.last ?? fallback!] as [string, string | null, Commit]),
    ...notePaths.map(([path, last], i) => [path, noteText[i], last] as [string, string, Commit]),
  ];
  const for_you: RecordForYou[] = read
    .flatMap(([path, md, last]) => (md ? askingLines(md, me).map((l) => ({ path, branch: ref, project: projectOf(path), line: l.line, text: l.text, logins: me && l.text.includes(`@${me}`) ? [me] : [], phrase: l.phrase, last })) : []))
    .slice(0, 20);

  // Activity: the default branch's recent commits and each branch's tip, newest first (the route walks every branch).
  const activity: RecordActivity[] = [
    ...recent.map((c) => ({ branch: ref, ...commitOf(c) })),
    ...branches.map((b) => ({ branch: b.name, ...b.last })),
  ]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 30)
    .map(({ branch, sha, subject, date, author }) => ({ branch, sha, subject, date, author }));

  return {
    ref, built_from, computed_at: Date.now(), pending: false, places, status, projects, notes, for_you,
    branches: branches.slice(0, 100), branches_total: summary.total - (summary.default ? 1 : 0), branches_truncated: branches.length > 100 || summary.total > summary.branches.length, activity,
  };
}
