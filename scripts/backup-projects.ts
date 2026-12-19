// A backup's Projects (githost/githost#190): each Project's own tables, beside the repositories, and
// each brought back under its owner and number. They're a site administrator's to export, and every
// one on the instance is in the copy: private ones, and the drafts in them.
//
// In a backup folder each is `_projects/<owner>/<number>/`: manifest.json, tables/<table>.jsonl and
// contents.json, as a repository's export is (backup.ts), so the same check reads both. No login
// starts with an underscore, so none of them can be taken for a repository's folder.
//
// A restore runs after the repositories', since an item is an issue of one of them: only those that
// restore put back are linked again, by the names the copy gives them. An item of any other keeps its
// place, and shows as one the reader can't see.
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  StatusError,
  pages,
  tablePages,
  verifyExport,
  type Client,
  type Contents,
} from "./backup.ts";

/** A Project as the instance lists it, and as a backup names it. */
export interface ListedProject {
  readonly id: number;
  readonly owner: string;
  readonly number: number;
}

/** `owner/number`: how backup.json and a report name a Project. */
export const projectName = (p: {
  readonly owner: string;
  readonly number: number;
}): string => `${p.owner}/${String(p.number)}`;

const ROOT = "_projects";

/** A Project's folder in a backup, from its name. */
export const projectDir = (dir: string, name: string): string =>
  join(dir, ROOT, ...name.split("/"));

/** The Project whose contents.json a backup's file is, or undefined. */
export const projectOfContents = (path: string): string | undefined =>
  /^_projects\/([^/]+\/\d+)\/contents\.json$/.exec(path)?.[1];

interface ProjectManifest {
  readonly id: string;
  readonly tables: readonly {
    readonly name: string;
    readonly columns: readonly string[];
    readonly rows: number;
    readonly unknown?: true;
  }[];
}

interface Page {
  readonly rows: readonly (readonly unknown[])[];
  readonly next: number | null;
}

/** A Project deleted since it was listed: nothing to save, and no failure. */
class ProjectGone extends Error {}

const sha256 = (s: string): string =>
  createHash("sha256").update(s).digest("hex");

/** Export Project `p` into `dir`, whole or not at all. Returns its rows. */
async function exportProject(
  c: Client,
  p: ListedProject,
  dir: string,
): Promise<number> {
  const api = `/api/admin/projects/${String(p.id)}/export`;
  const m = await c.json<ProjectManifest>("POST", api).catch((e: unknown) => {
    if (e instanceof StatusError && e.status === 404)
      throw new ProjectGone(e.message);
    throw e;
  });
  const tmp = `${dir}.partial`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(join(tmp, "tables"), { recursive: true });
  const contents: Contents = { tables: {}, objects: [] };
  let total = 0;
  try {
    writeFileSync(
      join(tmp, "manifest.json"),
      JSON.stringify(m, null, 2) + "\n",
    );
    for (const t of m.tables) {
      const lines = [JSON.stringify({ columns: t.columns })];
      for (let after: number | null = 0; after !== null;) {
        const page: Page = await c.json<Page>(
          "GET",
          `${api}/${m.id}/tables/${encodeURIComponent(t.name)}?after=${String(after)}`,
        );
        for (const r of page.rows) lines.push(JSON.stringify(r));
        after = page.next;
      }
      const rows = lines.length - 1;
      if (rows !== t.rows)
        throw new Error(
          `table ${t.name}: ${String(rows)} rows read, the snapshot has ${String(t.rows)}`,
        );
      const text = lines.join("\n") + "\n";
      writeFileSync(join(tmp, "tables", `${t.name}.jsonl`), text);
      contents.tables[t.name] = { rows, sha256: sha256(text) };
      total += rows;
    }
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  } finally {
    await c
      .req("DELETE", `${api}/${m.id}`, { ok: [204, 404] })
      .catch(() => undefined);
  }
  contents.complete = true;
  writeFileSync(
    join(tmp, "contents.json"),
    JSON.stringify(contents, null, 2) + "\n",
  );
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  renameSync(tmp, dir);
  return total;
}

/** What a backup saved of the instance's Projects, by `owner/number`. */
export interface ProjectsBackedUp {
  readonly done: string[];
  readonly failed: { readonly project: string; readonly error: string }[];
  readonly gone: string[];
}

/**
 * Back up every Project on the instance, one at a time. A snapshot dropped under its reader (an
 * upgrade it couldn't outlive) is started once more, as a repository's is. `said` gets counts alone.
 */
export async function backupProjects(
  c: Client,
  dir: string,
  said: (s: string) => void,
): Promise<ProjectsBackedUp> {
  const out: ProjectsBackedUp = { done: [], failed: [], gone: [] };
  let rows = 0;
  for await (const page of pages<ListedProject>(
    c,
    "/api/admin/projects?limit=500",
  ))
    for (const p of page) {
      const name = projectName(p);
      const to = projectDir(dir, name);
      try {
        rows += await exportProject(c, p, to).catch((e: unknown) => {
          if (!(e as Error).message.includes("no such export")) throw e;
          return exportProject(c, p, to);
        });
        out.done.push(name);
      } catch (e) {
        if (e instanceof ProjectGone) out.gone.push(name);
        else out.failed.push({ project: name, error: (e as Error).message });
      }
    }
  // A 404 alone doesn't make a Project gone (backupAll's rule for repositories): one still listed failed.
  if (out.gone.length > 0) {
    const listed = new Set<string>();
    for await (const page of pages<ListedProject>(
      c,
      "/api/admin/projects?limit=500",
    ))
      for (const p of page) listed.add(projectName(p));
    for (const name of out.gone.filter((n) => listed.has(n))) {
      out.gone.splice(out.gone.indexOf(name), 1);
      out.failed.push({
        project: name,
        error: "listed still, yet its export answered 404",
      });
    }
  }
  said(
    `projects: ${String(out.done.length)} saved (${String(rows)} rows), ${String(out.failed.length)} failed, ${String(out.gone.length)} deleted during the run`,
  );
  return out;
}

const linesOf = (
  dir: string,
  table: string,
): { columns: string[]; lines: string[] } => {
  const [head = "{}", ...lines] = readFileSync(
    join(dir, "tables", `${table}.jsonl`),
    "utf8",
  )
    .split("\n")
    .filter(Boolean);
  const { columns } = JSON.parse(head) as { columns: string[] };
  return { columns, lines };
};

/** The logins a backed-up Project's rows name, for nameRetired (backup.ts). */
export function peopleOf(dir: string): string[] {
  const { columns, lines } = linesOf(dir, "people");
  const at = columns.indexOf("login");
  return lines.flatMap((l) => {
    const login = (JSON.parse(l) as unknown[])[at];
    return typeof login === "string" ? [login] : [];
  });
}

/**
 * Restore the Project in `dir` under its own owner and number, which must be free. `back` is the
 * repositories this restore put back, by full name. One that fails before its commit leaves nothing: its
 * number is free to try again. From the commit on it's there, so the commit and what follows are sent
 * again when an answer is lost: a second restore would find the number taken and repair nothing.
 */
export async function restoreProject(
  c: Client,
  dir: string,
  back: ReadonlySet<string>,
): Promise<void> {
  const problems = await verifyExport(dir);
  if (problems.length > 0)
    throw new Error(
      `the export in ${dir} isn't whole:\n  ${problems.join("\n  ")}`,
    );
  const m = JSON.parse(
    readFileSync(join(dir, "manifest.json"), "utf8"),
  ) as ProjectManifest;
  const { id, restore } = await c
    .json<{ id: number; restore: string }>(
      "POST",
      "/api/admin/projects/restore",
      { body: { manifest: m } },
    )
    .catch((e: unknown) => {
      // Refused: nothing was started.
      if (e instanceof StatusError && e.status < 500) throw e;
      throw new Error(
        `its restore may have started without saying so. If it did, its number is held until the server gives that restore up, a day from now, and nothing frees it sooner: restore it again after that. ${(e as Error).message}`,
        { cause: e },
      );
    });
  const api = `/api/admin/projects/${String(id)}/restore/${restore}`;
  const untold: string[] = [];
  try {
    for (const t of m.tables) {
      if (t.unknown === true) continue;
      const { columns, lines } = linesOf(dir, t.name);
      const at = columns.indexOf("full_name");
      // Only a repository this restore put back is the one its rows name.
      const mine =
        t.name === "repositories"
          ? lines.filter((l) => {
              const full = (JSON.parse(l) as unknown[])[at];
              return typeof full === "string" && back.has(full);
            })
          : lines;
      const most = t.name === "repositories" ? 100 : undefined;
      for (const rows of tablePages(mine, undefined, most))
        await c.json("POST", `${api}/tables/${encodeURIComponent(t.name)}`, {
          body: { columns, rows },
        });
    }
    const { repositories } = await c.json<{ repositories: number[] }>(
      "POST",
      `${api}/commit`,
      { again: true },
    );
    for (const r of repositories)
      await c
        .req("POST", `${api}/repositories/${String(r)}`, {
          ok: [204],
          again: true,
        })
        .catch((e: unknown) => untold.push((e as Error).message));
  } finally {
    await c.req("DELETE", api, { ok: [204, 404] }).catch(() => undefined);
  }
  if (untold.length > 0)
    throw new Error(
      `it's back, but ${String(untold.length)} of its repositories weren't told, so its items won't follow their issues there: ${untold[0] ?? ""}`,
    );
}
