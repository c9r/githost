// Export and restore (docs/selfhost/backup.md), on the backup test's seeded state (tests/backup/run.ts):
// export the seeded repository `upa` with scripts/backup.ts, verify the files, restore them into a
// new repository on the same instance, back up the whole instance (accounts too), and restore the
// backup onto a second, empty instance; then read each copy as the original was read (snapshot.ts)
// and compare, and compare the accounts. Returns problems as readable lines.
import { STRAY, STRAY_ROWS } from "./stray.ts";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  backupAll,
  client,
  type Client,
  exportAccounts,
  exportRepo,
  localPath,
  regrant,
  repoPages,
  restoreRepo,
  verifyExport,
} from "../../scripts/backup.ts";
import type { Manifest, SeedPrincipal } from "./seed.ts";
import { makeProject, projectFacts } from "./project.ts";
import { compare, snapshot } from "./snapshot.ts";
import type { Snapshot } from "./snapshot.ts";
import { signInByLink } from "../signin/claim.ts";
import { restoreLocally, restoreSession } from "./restore-local.ts";

/** An account as GET /api/v3/users/:login answers (the fields read here). */
interface Tree {
  chain?: { login: string }[];
  grant?: { repositories?: string[] };
}
/** A line of an accounts file (the fields read here). */
interface AccountLine {
  login: string;
  /** A person's choice for an agent (#105): {by: login | null, at, grant}. */
  chosen?: unknown;
  identities?: unknown[] | undefined;
  signin?:
    | { invites?: { usedBy?: string | undefined }[] | undefined }
    | undefined;
}

/**
 * What legitimately differs in a restored copy, beside its name: its own repository id, its
 * webhooks (switched off by a restore; their secrets stay behind), and when it was last written.
 * Not here on purpose: CI runs in flight. A restore starts no run (the export leaves out
 * ci_dispatches), so one that was queued or in progress comes back completed and `cancelled`,
 * saying so (CiStore.restored; apps/gateway/test/ci-restored.test.ts), and its waiting_for_runner
 * goes from an object to null. The seed's run always completes before a seed is cached
 * (run.ts), so this compare never meets one; if it does, the difference should show.
 */
// Ids name the repository by its id (node ids too, api/graphql/ids.ts, as GraphQL's always did), so
// a repository restored as a new one answers new ids: they differ, the rest must not.
const DIFFERS = [
  /\.id$/,
  /\.node_id$/,
  /\.check_suite_node_id$/,
  /^repos\.upa\.(hooks|hook)\b/,
  // A saved key comes back still sealed, and says so (program#364): restoredKeys checks it.
  /^repos\.upa\.keys\.[^.]+\.restored$/,
  /\.(pushed_at|updated_at)$/,
];

/** `manifest` with upa pointing at `name`, and only upa. */
function aimed(
  manifest: Manifest,
  name: string,
  principals: Record<string, SeedPrincipal> = manifest.principals,
  owner = "acceptance",
): Manifest {
  const repos = {
    upa: {
      ...manifest.repos.upa,
      name,
      full: `${owner}/${name}`,
      api: owner === "acceptance" ? name : `${owner}/${name}`,
      v3: `/api/v3/repos/${owner}/${name}`,
      git: `${owner}/${name}`,
    },
  };
  return { ...manifest, principals, repos };
}

/** A copy's snapshot of upa, its own name and URLs read as the original's. */
function asOriginal(snap: Snapshot, name: string): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify(snap.repos.upa).replace(
      new RegExp(`\\b${name}\\b`, "g"),
      "upa",
    ),
  ) as Record<string, unknown>;
}

/** Lists of accounts come in account-id order, and another instance has its own ids: order by login. */
function byLogin(snap: Record<string, unknown>): Record<string, unknown> {
  const out = JSON.parse(JSON.stringify(snap)) as Record<string, unknown>;
  // Matched by login, not by the instance's ids (which DIFFERS ignores anyway).
  for (const k of ["collaborators", "assignees"]) {
    const list = out[k];
    if (Array.isArray(list))
      out[k] = (list as { id: unknown; node_id: unknown; login?: unknown }[])
        .map(
          ({
            id: _id,
            node_id: _nodeId,
            ...rest
          }: {
            id: unknown;
            node_id: unknown;
            login?: unknown;
          }) => rest,
        )
        .sort((a: { login?: unknown }, b: { login?: unknown }) =>
          String(a.login).localeCompare(String(b.login)),
        );
  }
  return out;
}

/** `s` up to its first `sep` (all of it when there's none). */
function upTo(s: string, sep: string): string {
  const i = s.indexOf(sep);
  return i < 0 ? s : s.slice(0, i);
}

/** A copy's keys each say they came back from a backup, as the original's don't. */
function restoredKeys(
  where: string,
  want: Record<string, unknown>,
  got: Record<string, unknown>,
): string[] {
  const keysOf = (r: Record<string, unknown>) =>
    (r.keys ?? {}) as Record<string, { restored?: unknown }>;
  return Object.entries(keysOf(want)).flatMap(([name, k]) =>
    k.restored === false && keysOf(got)[name]?.restored === true
      ? []
      : [
          `${where}: key ${name} restored ${String(keysOf(got)[name]?.restored)}, the original's ${String(k.restored)}`,
        ],
  );
}

function differences(
  want: Record<string, unknown>,
  got: Record<string, unknown>,
): string[] {
  want = byLogin(want);
  got = byLogin(got);
  return compare({ repos: { upa: want } }, { repos: { upa: got } }).filter(
    (d) => !DIFFERS.some((re) => re.test(upTo(d, ":"))),
  );
}

/**
 * A repository's wiki (program#395), from its first page through export, verify and restore: every file
 * of its export comes whole, who has access left to its repository, and its page is in the copy.
 */
async function wikiCopied(
  base: string,
  admin: ReturnType<typeof client>,
  restorer: Client,
  hal: string,
  work: string,
): Promise<string[]> {
  const text = "A page kept in a backup.\n";
  const halC = client(base, hal);
  await halC.json("POST", "/api/v3/user/repos", { body: { name: "kept" } });
  await saveHome(base, hal, "kept", text);
  const dir = join(work, "export-wiki");
  const contents = await exportRepo(admin, "hal/kept.wiki", dir);
  const problems = (await verifyExport(dir)).map(
    (p) => `the wiki's export: ${p}`,
  );
  if (contents.keys === undefined)
    problems.push("the wiki's export stopped before its keys");
  const grants = JSON.parse(readFileSync(join(dir, "grants.json"), "utf8")) as {
    collaborators: unknown[];
    teams: unknown[];
  };
  if (grants.collaborators.length + grants.teams.length > 0)
    problems.push(`the wiki's export has grants: ${JSON.stringify(grants)}`);
  await restoreRepo(restorer, dir, "hal/kept-copy");
  const page = await halC.json<{ content: string }>(
    "GET",
    "/api/v3/repos/hal/kept-copy/contents/Home.md",
  );
  const got = Buffer.from(page.content, "base64").toString("utf8");
  if (got !== text)
    problems.push(`the wiki's page came back as ${JSON.stringify(got)}`);
  return problems;
}

/** hal's repositories with a wiki each (program#395), and what's set on each once its page is in. */
const WIKIS: Readonly<Record<string, Record<string, unknown>>> = {
  "wiki-public": { private: false },
  "wiki-private": {},
  "wiki-off": { has_wiki: false },
  "wiki-archived": { archived: true },
};
const pageOf = (repo: string): string => `The page of ${repo}\n`;

/** A wiki's address for git, the way to read and write one as files: REST answers for no wiki, as GitHub's. */
const wikiGit = (base: string, repo: string): string =>
  `${base}/hal/${repo}.wiki.git`;

/** The header `token` signs git in with; none signed out. */
const gitAuth = (token: string | undefined): Record<string, string> =>
  token === undefined
    ? {}
    : {
        authorization:
          "Basic " + Buffer.from(`x-access-token:${token}`).toString("base64"),
      };

/** What git is answered when it first asks to read a wiki, or to write it. */
async function gitStatus(
  base: string,
  repo: string,
  service: "git-upload-pack" | "git-receive-pack",
  token?: string,
): Promise<number> {
  const r = await fetch(`${wikiGit(base, repo)}/info/refs?service=${service}`, {
    headers: gitAuth(token),
  });
  await r.arrayBuffer();
  return r.status;
}

/** Home saved as the first page of `hal/<repo>`'s wiki, as an agent's tools save one. */
async function saveHome(
  base: string,
  token: string,
  repo: string,
  content: string,
): Promise<void> {
  const r = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "save_wiki_page",
        arguments: { repo: `hal/${repo}`, page: "Home", content, base: null },
      },
    }),
  });
  const said = await r.text();
  if (!r.ok || !said.includes('"saved":true'))
    throw new Error(
      `the first page of ${repo}'s wiki: ${String(r.status)} ${said}`,
    );
}

/** hal's repository deleted with its wiki before the backup, and brought back after it (deletedWiki). */
const DELETED = "wiki-deleted";

/** Each of WIKIS made by hal, its wiki holding a page that names it, and DELETED the same, then deleted. */
async function makeWikis(
  base: string,
  admin: ReturnType<typeof client>,
  hal: ReturnType<typeof client>,
  halToken: string,
): Promise<void> {
  for (const [name, then] of Object.entries({ ...WIKIS, [DELETED]: {} })) {
    await hal.json("POST", "/api/v3/user/repos", {
      body: { name, private: true },
    });
    await admin.json("POST", "/api/admin/repos", {
      body: { owner: "hal", name: `${name}.wiki`, wiki: true },
    });
    await saveHome(base, halToken, name, pageOf(name));
    if (Object.keys(then).length > 0)
      await hal.json("PATCH", `/api/v3/repos/hal/${name}`, { body: then });
  }
  const gone = await hal.req("DELETE", `/api/v3/repos/hal/${DELETED}`, {
    ok: [204],
  });
  await gone.arrayBuffer();
  await untilListed(admin, `hal/${DELETED}`, false);
  await hal.json("POST", "/api/v3/user/repos", { body: { name: PLAIN } });
  const open = await readOnce(base, "wiki-public", undefined, 200);
  if (open.status !== 200)
    throw new Error(
      `the original's public wiki answers ${String(open.status)} signed out`,
    );
}

/** Until the list a backup reads has `name`, or no longer has it, within 15 s: a delete settles in seconds. */
async function untilListed(
  admin: ReturnType<typeof client>,
  name: string,
  listed: boolean,
): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const names: string[] = [];
    for await (const page of repoPages(admin, "/api/admin/repos?limit=500"))
      names.push(...page);
    if (names.includes(name) === listed) return;
    if (Date.now() - t0 > 15_000)
      throw new Error(
        `${name} is ${listed ? "not listed" : "listed still"} after 15 s`,
      );
    await new Promise((d) => setTimeout(d, 250));
  }
}

/**
 * A repository deleted with its wiki is in no backup, and fails none (`first`, taken since); brought
 * back, both are in the next, the wiki's page with it.
 */
async function deletedWiki(
  admin: ReturnType<typeof client>,
  restorer: Client,
  hal: ReturnType<typeof client>,
  first: Awaited<ReturnType<typeof backupAll>>,
  work: string,
): Promise<string[]> {
  const problems: string[] = [];
  const both = [`hal/${DELETED}`, `hal/${DELETED}.wiki`];
  for (const name of both)
    if (first.done.includes(name) || first.gone.includes(name))
      problems.push(`deleted: ${name} was still listed for the backup`);
  const kept = await hal.json<{ id: number; name: string }[]>(
    "GET",
    "/api/v3/user/deleted-repos",
  );
  const id = kept.find((r) => r.name === DELETED)?.id;
  if (id === undefined)
    return [...problems, `deleted: ${DELETED} isn't there to bring back`];
  await hal.json("POST", `/api/v3/deleted-repos/${String(id)}/restore`);
  await untilListed(admin, `hal/${DELETED}`, true);
  const dir = join(work, "backup-brought-back");
  const next = await backupAll(admin, dir);
  for (const f of next.failed)
    problems.push(`brought back: ${f.repo} failed: ${f.error}`);
  for (const name of both) {
    if (!next.done.includes(name)) {
      problems.push(`brought back: ${name} isn't in the next backup`);
      continue;
    }
    for (const p of await verifyExport(join(dir, ...name.split("/"))))
      problems.push(`brought back: ${name}: ${p}`);
  }
  if (!next.done.includes(`hal/${DELETED}.wiki`)) return problems;
  await restoreRepo(
    restorer,
    join(dir, "hal", `${DELETED}.wiki`),
    "hal/wiki-brought-back",
  );
  const page = await hal.json<{ content: string }>(
    "GET",
    "/api/v3/repos/hal/wiki-brought-back/contents/Home.md",
  );
  const text = Buffer.from(page.content, "base64").toString("utf8");
  if (text !== pageOf(DELETED))
    problems.push(
      `brought back: the wiki's page in the backup is ${JSON.stringify(text)}`,
    );
  return problems;
}

/** hal's repository with no wiki, whose `.wiki` name an ordinary private repository has in the backup. */
const PLAIN = "named-first";

/**
 * The backup in `dir` given a private repository named `<PLAIN>.wiki` before wikis were: none can be made
 * now, so it's another's export under that name, its row tied to no repository.
 */
function addNamedBefore(dir: string): void {
  const at = join(dir, "hal", `${PLAIN}.wiki`);
  cpSync(join(dir, "hal", "wiki-private.wiki"), at, { recursive: true });
  const table = join(at, "tables", "repo.jsonl");
  const [head = "", row = ""] = readFileSync(table, "utf8").split("\n");
  const { columns } = JSON.parse(head) as { columns: string[] };
  const values = JSON.parse(row) as unknown[];
  values[columns.indexOf("wiki_of")] = null;
  const text = `${head}\n${JSON.stringify(values)}\n`;
  writeFileSync(table, text);
  const listed = join(at, "contents.json");
  const contents = JSON.parse(readFileSync(listed, "utf8")) as {
    tables: Record<string, { sha256: string }>;
  };
  const repo = contents.tables.repo;
  if (repo === undefined) throw new Error("the export has no repo table");
  repo.sha256 = createHash("sha256").update(text).digest("hex");
  writeFileSync(listed, JSON.stringify(contents));
  const index = join(dir, "backup.json");
  const b = JSON.parse(readFileSync(index, "utf8")) as { done: string[] };
  b.done.push(`hal/${PLAIN}.wiki`);
  writeFileSync(index, JSON.stringify(b));
}

/** A wiki's page as `token` reads it with git (signed out without one): the status, and its text. */
async function readPage(
  base: string,
  repo: string,
  token?: string,
): Promise<{ status: number; text: string | undefined }> {
  const status = await gitStatus(base, repo, "git-upload-pack", token);
  if (status !== 200) return { status, text: undefined };
  const dir = mkdtempSync(join(tmpdir(), "wiki-"));
  const git = (...args: string[]): string =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  try {
    const { authorization } = gitAuth(token);
    git(
      ...(authorization === undefined
        ? []
        : ["-c", `http.extraHeader=Authorization: ${authorization}`]),
      "clone",
      "--quiet",
      "--bare",
      wikiGit(base, repo),
      "wiki",
    );
    return { status, text: git("-C", "wiki", "show", "HEAD:Home.md") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** readPage, asked again for up to 15 s until it answers `status`: what a wiki follows reaches it within seconds (wiki/sync). */
async function readOnce(
  base: string,
  repo: string,
  token: string | undefined,
  status: number,
): ReturnType<typeof readPage> {
  const t0 = Date.now();
  let got = await readPage(base, repo, token);
  while (got.status !== status && Date.now() - t0 < 15_000) {
    await new Promise((d) => setTimeout(d, 250));
    got = await readPage(base, repo, token);
  }
  return got;
}

/**
 * Each wiki back with its own repository and following it: hal reads each one's own page, or none where
 * it's turned off; nobody else reads any, until the repository it belongs to is made public, and then
 * that one alone; an archived one takes no page.
 */
async function wikisBack(
  base: string,
  hal: string,
  stranger: string,
  publish: () => Promise<string[]>,
): Promise<string[]> {
  const problems: string[] = [];
  const expectPage = async (
    when: string,
    repo: string,
    who: string | undefined,
    seen: boolean,
  ): Promise<void> => {
    const want = seen
      ? { status: 200, text: pageOf(repo) }
      : // Signed out, what can't be read asks for credentials, whether it's there or not.
        { status: who === undefined ? 401 : 404, text: undefined };
    const got = await readOnce(base, repo, who, want.status);
    if (got.status !== want.status || got.text !== want.text)
      problems.push(
        `${when}: ${repo}'s wiki reads ${JSON.stringify(got)}, not ${JSON.stringify(want)}`,
      );
  };
  const halC = client(base, hal);
  for (const repo of Object.keys(WIKIS)) {
    await expectPage("to its owner", repo, hal, repo !== "wiki-off");
    await expectPage("to someone else", repo, stranger, false);
    await expectPage("signed out", repo, undefined, false);
  }
  const push = await gitStatus(base, "wiki-archived", "git-receive-pack", hal);
  if (push !== 403)
    problems.push(
      `wiki-archived's wiki answers a push ${String(push)}, not 403`,
    );
  // Each follows the repository it's named for, and no other.
  await halC.json("PATCH", "/api/v3/repos/hal/wiki-off", {
    body: { has_wiki: true },
  });
  await expectPage("turned on again", "wiki-off", hal, true);
  problems.push(...(await publish()));
  await expectPage("made public", "wiki-public", undefined, true);
  // The one whose name a private repository had: no wiki, and nothing of it to read.
  await halC.json("PATCH", `/api/v3/repos/hal/${PLAIN}`, {
    body: { private: false },
  });
  await expectPage("not its wiki", PLAIN, hal, false);
  await expectPage("not its wiki", PLAIN, undefined, false);
  for (const repo of ["wiki-private", "wiki-off", "wiki-archived"])
    await expectPage("with another made public", repo, undefined, false);
  return problems;
}

export async function exportRestoreCheck({
  base,
  admin,
  manifest,
  work,
  engineKeys,
  serveEmpty,
}: {
  base: string;
  admin: string;
  manifest: Manifest;
  work: string;
  /** This instance's engine SERVICE_KEYS: a restore here goes through the restore's own door. */
  engineKeys: string;
  /** A second, empty instance, claimed: its administrator's token is `admin` there, and their session. */
  serveEmpty: () => Promise<{
    base: string;
    admin: string;
    adminSession: string;
    /** Its engine's SERVICE_KEYS, which sign the restore's claim as RestoreEgress does. */
    engineKeys: string;
    /** Its ACCEPTANCE_TOKEN, for /acceptance/*. */
    acceptance: string;
    stop: () => Promise<void>;
  }>;
}): Promise<string[]> {
  const problems: string[] = [];
  const c = client(base, admin);
  // Restores into names of the test's own go through the restore's door, as the Container's do: an
  // administrator's own token is refused there. The whole-instance restore below is another instance's.
  const restorer = (await restoreSession({ base, admin, engineKeys })).client;
  const one = aimed(manifest, "upa");
  const want = (
    await snapshot({
      base,
      admin,
      manifest: one,
      work: join(work, "snap-original"),
    })
  ).repos.upa;
  const dir = join(work, "export-upa");
  const t0 = Date.now();
  const contents = await exportRepo(c, "acceptance/upa", dir);
  const rows = Object.values(contents.tables).reduce((a, t) => a + t.rows, 0);
  process.stderr.write(
    `[export] upa: ${rows} rows in ${Object.keys(contents.tables).length} tables, ${contents.objects.length} objects, ${((Date.now() - t0) / 1000).toFixed(1)}s\n`,
  );
  // A table githost doesn't know (stray.ts) came whole, and the restores below leave it in the copy.
  if (contents.tables[STRAY]?.rows !== STRAY_ROWS)
    problems.push(
      `${STRAY}: ${String(contents.tables[STRAY]?.rows)} rows came, not ${String(STRAY_ROWS)}`,
    );
  // Git's own checksum holds for every pack githost sent, and a repeat export links them all.
  const packs = contents.objects.filter((o) => o.path.startsWith("packs/"));
  if (packs.length === 0 || contents.damaged !== undefined)
    problems.push(
      `${String(packs.length)} packs came, damaged: ${(contents.damaged ?? []).join(", ")}`,
    );
  // The repository's own upkeep (a repack, a cover, a check's swap) may replace its packs between
  // two exports, and a pack that's new can't be linked. So export again until two exports in a row
  // hold the same packs, and judge the links on that pair.
  const packKeys = (export_: { objects: { path: string }[] }): string =>
    export_.objects
      .map((o) => o.path)
      .filter((p) => p.startsWith("packs/"))
      .sort()
      .join("\n");
  let held = dir;
  let heldKeys = packKeys(contents);
  let repeat = join(work, "export-upa-again-0");
  let second = await exportRepo(c, "acceptance/upa", repeat, held);
  for (let i = 1; packKeys(second) !== heldKeys && i < 4; i++) {
    process.stderr.write(
      `[export] upa: its packs changed between exports; again\n`,
    );
    held = repeat;
    heldKeys = packKeys(second);
    repeat = join(work, `export-upa-again-${String(i)}`);
    second = await exportRepo(c, "acceptance/upa", repeat, held);
  }
  const repeated = second.objects.filter((o) => o.path.startsWith("packs/"));
  const links = repeated.filter(
    (o) => statSync(join(repeat, localPath(o.path))).nlink > 1,
  ).length;
  if (packKeys(second) !== heldKeys)
    problems.push("upa's packs kept changing across four exports");
  else if (links !== repeated.length)
    problems.push(
      `a repeat export linked ${String(links)} of ${String(repeated.length)} packs`,
    );
  for (const b of await verifyExport(repeat))
    problems.push(`the repeat export isn't whole: ${b}`);
  const bad = await verifyExport(dir);
  if (bad.length > 0) return [`the export isn't whole: ${bad.join("; ")}`];

  // The same instance, a new name.
  // As restore-all does: an administrator's restore makes the repository with no role for them, and
  // grants its export's collaborators and teams again through the admin route (scripts/backup.ts).
  await restoreRepo(restorer, dir, "upa-copy");
  for (const f of await regrant(c, dir, "acceptance/upa-copy"))
    problems.push(`regranting upa-copy: ${JSON.stringify(f)}`);
  const same = await snapshot({
    base,
    admin,
    manifest: aimed(manifest, "upa-copy"),
    work: join(work, "snap-copy"),
  });
  if (want === undefined) throw new Error("the original's snapshot has no upa");
  for (const d of differences(want, asOriginal(same, "upa-copy")))
    problems.push(`restored on the same instance: ${d}`);
  problems.push(
    ...restoredKeys(
      "restored on the same instance",
      want,
      asOriginal(same, "upa-copy"),
    ),
  );

  // The copy the whole-instance restore is judged on: an ordinary organization's, since the
  // acceptance interface's own repositories are its fixtures, which a restore leaves out.
  await restoreRepo(restorer, dir, "uporg/upa-whole");
  for (const f of await regrant(c, dir, "uporg/upa-whole"))
    problems.push(`regranting upa-whole: ${JSON.stringify(f)}`);

  // Sign-in as a backup carries it: a person with a linked identity (no secret), the instance's
  // name and join policy, and invites, one used up by that person's identity.
  // A person, made as the seed makes them (an administrator's POST /api/principals), with no token.
  await c.json("POST", "/api/principals", {
    body: { name: "upid", kind: "user", admin: false, token: false },
  });
  await c.json("PUT", "/api/admin/instance", {
    body: { name: "Upgrade test" },
  });
  await c.json("PUT", "/api/admin/signin", {
    body: { join: "domains", domains: ["example.com"], verifiedEmail: true },
  });
  // upid's invite, already used by upid, as a restore gives it (by logins: docs/selfhost/backup.md),
  // since nobody signs up here. later@example.com's stays open, so the export has one of each.
  await c.json("POST", "/api/admin/signin/invites", {
    body: {
      email: "upid@example.com",
      invitedBy: "root",
      createdAt: 1_700_000_000_000,
      usedBy: "upid",
      usedAt: 1_700_000_050_000,
    },
  });
  await c.json("POST", "/api/admin/signin/invites", {
    body: { email: "later@example.com" },
  });
  await c.json("POST", "/api/admin/accounts/upid/identities", {
    body: {
      provider: "oidc",
      issuer: "https://id.example.com",
      subject: "u-1",
      email: "upid@example.com",
      createdAt: 1_700_000_000_000,
      lastUsedAt: 1_700_000_100_000,
    },
  });

  // V2's agent tree, which a restore must rebuild no wider (accounts format 2): hal's own agent
  // tr-lead, its agent tr-kid with a grant on upa-whole alone, and uporg's agent tr-org that hal made.
  // bot-b (hal's, from the baseline) got hal as creator from its alarm; wait for that, so the
  // backup says so.
  const hal = manifest.principals.hal;
  if (hal === undefined) throw new Error("the manifest has no principal hal");
  const halC = client(base, hal.token);
  // An owned agent's login is `owner/name`; its first token comes from making it.
  interface Made {
    login?: string | undefined;
    token: string;
  }
  const made = (r: Made, owner: string, name: string): string =>
    r.login ?? `${owner}/${name}`;
  const lead = await halC.json<Made>("POST", "/api/v3/user/agents", {
    body: { name: "tr-lead" },
  });
  const trLead = made(lead, "hal", "tr-lead");
  // An agent a person made holds only the roles it's given (docs/api/accounts.md), so tr-lead reads
  // upa only once it has a role there; the backup's grants carry it, and regrant gives it back.
  await c.json(
    "PUT",
    `/api/admin/repos/${encodeURIComponent("uporg/upa-whole")}/grants/${encodeURIComponent(trLead)}`,
    { body: { role: "read" } },
  );
  const leadC = client(base, lead.token);
  const trKid = made(
    await leadC.json<Made>("POST", "/api/v3/user/agents", {
      body: {
        name: "tr-kid",
        grant: {
          permissions: { contents: "read", metadata: "read" },
          repositories: ["uporg/upa-whole"],
        },
      },
    }),
    trLead,
    "tr-kid",
  );
  // hal chooses tr-lead's ceiling (#105): a person's choice, which the backup keeps with its chooser
  // and time, and a restore puts back as it was (the accounts compare below holds it whole).
  const leadGrant = `/api/v3/agents/${trLead}/grant`;
  const { version } = await halC.json<{ version: number }>("GET", leadGrant);
  await halC.json("PUT", leadGrant, {
    body: {
      version,
      grant: {
        permissions: { contents: "read", metadata: "read" },
        repositories: ["uporg/upa-whole"],
      },
    },
  });
  const trOrg = made(
    await halC.json<Made>("POST", "/api/v3/orgs/uporg/agents", {
      body: { name: "tr-org" },
    }),
    "uporg",
    "tr-org",
  );
  for (
    const t0 = Date.now();
    (
      await c.json<{ creator?: string }>(
        "GET",
        `/api/admin/accounts/${encodeURIComponent("hal/bot-b")}`,
      )
    ).creator !== "hal";
  ) {
    if (Date.now() - t0 > 15_000) {
      problems.push(
        "bot-b: its alarm didn't record hal as its creator within 15 s",
      );
      break;
    }
    await new Promise((d) => setTimeout(d, 200));
  }

  await makeWikis(base, c, halC, hal.token);

  // A Project of uporg's, private, with issues of three repositories and a draft (project.ts). One is
  // hal/wiki-public's, which is published after the restore: that's refused once anyone has acted in a
  // repository, so bringing its item back must record nothing there (restore-sql.ts publishable).
  const crash = manifest.issues?.upa?.crash;
  const port = manifest.issues?.svc?.port;
  if (crash === undefined || port === undefined)
    throw new Error("the manifest lacks the issues a Project is made of");
  const shown = await halC.json<{ number: number }>(
    "POST",
    "/api/v3/repos/hal/wiki-public/issues",
    { body: { title: "On a board", body: "In a public repository." } },
  );
  const project = await makeProject(halC, [
    // The whole copy's, since the acceptance interface's own repositories don't come back.
    { owner: "uporg", repo: "upa-whole", number: crash },
    { owner: "uporg", repo: "svc", number: port },
    { owner: "hal", repo: "wiki-public", number: shown.number },
  ]);
  const projectWas = await projectFacts(halC, project);

  // The instance backup: every repository and Project, one bounded request at a time, each export whole.
  const all = join(work, "backup");
  const b = await backupAll(c, all);
  for (const f of b.failed)
    problems.push(`backup: ${f.repo ?? f.project} failed: ${f.error}`);
  if (b.projects?.includes(project) !== true)
    problems.push(`backup: Project ${project} not backed up`);
  for (const name of [
    "acceptance/upa",
    "uporg/svc",
    "acceptance/upa-copy",
    "uporg/upa-whole",
  ]) {
    if (!b.done.includes(name))
      problems.push(
        `backup: ${name} not backed up (done: ${b.done.join(", ")})`,
      );
    else
      for (const p of await verifyExport(join(all, ...name.split("/"))))
        problems.push(`backup of ${name}: ${p}`);
  }

  if ((b.accounts ?? 0) === 0) problems.push("backup: no accounts exported");
  // After the instance's backup, whose own wikis are makeWikis'.
  problems.push(...(await wikiCopied(base, c, restorer, hal.token, work)));

  problems.push(...(await deletedWiki(c, restorer, halC, b, work)));

  addNamedBefore(all);

  const wantWhole = await snapshot({
    base,
    admin,
    manifest: aimed(manifest, "upa-whole", manifest.principals, "uporg"),
    work: join(work, "snap-whole"),
  });

  // A second, empty instance: the whole backup restored onto it, accounts first. Nobody there has
  // a credential until an administrator gives one, so each principal gets a new token (rotation).
  const other = await serveEmpty();
  try {
    const o = client(other.base, other.admin);
    const signedIn = client(other.base, other.adminSession);
    // The acceptance interface's own accounts aren't restored: it makes them, as on any instance
    // that serves it, and its first agent brings its org into being for upa to restore under.
    const iface = client(other.base, other.acceptance);
    const fromInterface = new Map<string, string>();
    const byInterface = async (login: string): Promise<string> => {
      const had = fromInterface.get(login);
      if (had !== undefined) return had;
      const { token } = await iface.json<{ token: string }>(
        "POST",
        "/acceptance/agents",
        { body: { name: login.slice(login.lastIndexOf("/") + 1) } },
      );
      fromInterface.set(login, token);
      return token;
    };
    await byInterface("acceptance-agents/bot-a");
    // As its Container runs it, stopped once partway and started again, as a deploy would.
    const r = await restoreLocally({
      base: other.base,
      admin: other.admin,
      engineKeys: other.engineKeys,
      dir: all,
      scratch: join(work, "restore-scratch"),
      stopAfter: 2,
    });
    const leftOut = new Set(r.leftOut);
    for (const x of r.refused) problems.push(`restore: api refused ${x}`);
    if (!r.stopped) problems.push("restore: it was never stopped partway");
    if (r.run.ended === undefined)
      problems.push(`restore: it never ended (exit ${String(r.exit)})`);
    const named = `hal/${PLAIN}.wiki`;
    if (
      !r.failed.some((f) => f.what === named) ||
      r.repos[named]?.state === "done"
    )
      problems.push(`restore: ${named}, no wiki, wasn't reported`);
    for (const f of r.failed.filter((x) => x.what !== named))
      problems.push(`restore: ${JSON.stringify(f)}`);
    // Private until the administrator asks: it names what was public and came back whole.
    if (!r.wasPublic.includes("hal/wiki-public"))
      problems.push(`restore: was public ${JSON.stringify(r.wasPublic)}`);
    /** The one that was public, published by the administrator, who has no role there; a private one refused. */
    const publish = async (): Promise<string[]> => {
      const tried = async (name: string): Promise<number> => {
        const res = await o.req(
          "POST",
          `/api/repos/${encodeURIComponent(name)}/restore/publish`,
          { ok: [200, 409] },
        );
        await res.arrayBuffer();
        return res.status;
      };
      const pub = await tried("hal/wiki-public");
      const refused = await tried("hal/wiki-private");
      return [
        ...(pub === 200
          ? []
          : [`publish: hal/wiki-public answered ${String(pub)}`]),
        ...(refused === 409
          ? []
          : ["publish: one the backup had private was made public"]),
      ];
    };
    // Every repository back, but the acceptance interface's own, which are left out and counted.
    const own = b.done.filter((n) => n.toLowerCase().startsWith("acceptance/"));
    for (const name of b.done)
      if (
        !own.includes(name) &&
        name !== named &&
        r.repos[name]?.state !== "done"
      )
        problems.push(`restore: ${name} not restored`);
    for (const name of own)
      if (r.repos[name] !== undefined)
        problems.push(`restore: ${name}, the interface's own, was restored`);
    if (r.run.counts.repositories.leftOut !== own.length)
      problems.push(
        `restore: ${String(r.run.counts.repositories.leftOut)} repositories counted as left out, not ${String(own.length)}`,
      );
    const me = await o.json<{ login: string }>("GET", "/api/v3/user");

    // The accounts, as exported again from there: the same, but for ids and creation times.
    const lines = (f: string): AccountLine[] =>
      readFileSync(f, "utf8")
        .split("\n")
        .filter(Boolean)
        .slice(1)
        .map((l) => JSON.parse(l) as AccountLine);
    await exportAccounts(o, join(work, "accounts-other.jsonl"));
    const strip = (a: AccountLine) =>
      JSON.stringify({ ...a, id: undefined, createdAt: undefined });
    const theirs = new Map<string, AccountLine>(
      lines(join(work, "accounts-other.jsonl")).map((a) => [a.login, a]),
    );
    for (const a of lines(join(all, "accounts.jsonl")))
      // Left out (the interface's own), or there already (root, who claimed each instance): neither
      // is the backup's to set.
      if (leftOut.has(a.login) || a.login === me.login) continue;
      else if (!theirs.has(a.login))
        problems.push(`accounts: ${a.login} not restored`);
      else if (strip(a) !== strip(theirs.get(a.login)!))
        problems.push(
          `accounts: ${a.login} differs:\n    was   ${strip(a)}\n    is    ${strip(theirs.get(a.login)!)}`,
        );

    // The tree came back no wider: each agent's creator, chain and grant as they were (the accounts
    // compare above holds creator, grant and a person's choice by name), and tr-kid reaches upa alone.
    const chosen = theirs.get(trLead)?.chosen;
    if (
      typeof chosen !== "object" ||
      chosen === null ||
      Reflect.get(chosen, "by") !== "hal"
    )
      problems.push(
        `restored on another instance: tr-lead's choice is ${JSON.stringify(chosen)}, not hal's`,
      );
    const tree = (l: string) =>
      o.json<Tree>("GET", `/api/v3/users/${encodeURIComponent(l)}`);
    const kid = await tree(trKid);
    if (
      JSON.stringify(kid.chain?.map((x) => x.login)) !==
      JSON.stringify([trLead, "hal"])
    )
      problems.push(
        `restored on another instance: tr-kid's chain is ${JSON.stringify(kid.chain)}`,
      );
    if (
      JSON.stringify(kid.grant?.repositories) !==
      JSON.stringify(["uporg/upa-whole"])
    )
      problems.push(
        `restored on another instance: tr-kid's grant is ${JSON.stringify(kid.grant)}`,
      );
    const org = await tree(trOrg);
    if (
      JSON.stringify(org.chain?.map((x) => x.login)) !== JSON.stringify(["hal"])
    )
      problems.push(
        `restored on another instance: tr-org's chain is ${JSON.stringify(org.chain)} (a member-made org agent must stay capped by its member)`,
      );
    const botb = await tree("hal/bot-b");
    if (
      JSON.stringify(botb.chain?.map((x) => x.login)) !==
      JSON.stringify(["hal"])
    )
      problems.push(
        `restored on another instance: bot-b's chain is ${JSON.stringify(botb.chain)}`,
      );

    const head = (f: string): AccountLine["signin"] =>
      (JSON.parse(upTo(readFileSync(f, "utf8"), "\n")) as AccountLine).signin;
    const [was, is] = [
      head(join(all, "accounts.jsonl")),
      head(join(work, "accounts-other.jsonl")),
    ];
    if (was?.invites?.some((i) => i.usedBy === "upid") !== true)
      problems.push(
        `sign-in: the export's invites lack the used one (${JSON.stringify(was)})`,
      );
    if (JSON.stringify(was) !== JSON.stringify(is))
      problems.push(
        `sign-in settings differ:\n    was   ${JSON.stringify(was)}\n    is    ${JSON.stringify(is)}`,
      );
    if (
      (lines(join(work, "accounts-other.jsonl")).find((a) => a.login === "upid")
        ?.identities?.length ?? 0) === 0
    )
      problems.push("sign-in: upid's identity not restored");

    // New credentials there, as an operator gives them after a restore: a person signs in with the
    // administrator's one-time link; an agent is revoked and restored, which answers a new token.
    // Parents first: revoking an agent ends the agents it made.
    const principals: Record<string, SeedPrincipal> = {};
    const entries = Object.entries(manifest.principals).sort(
      ([, a], [, b]) => a.name.split("/").length - b.name.split("/").length,
    );
    for (const [key, p] of entries) {
      if (p.revoked === true) {
        principals[key] = { ...p, token: "ghp_none" }; // revoked there too: no token works, as here
        continue;
      }
      let token: string;
      if (p.kind === "user") {
        const { url } = await signedIn.json<{ url: string }>(
          "POST",
          "/api/admin/signin/links",
          { body: { login: p.name } },
        );
        token = (await signInByLink(other.base, url, p.name, p.name)).token;
      } else if (leftOut.has(p.name)) {
        // The interface's own agent: the interface made it here, and gives its token.
        token = await byInterface(p.name);
      } else {
        const at = p.name.lastIndexOf("/");
        const path = `/api/v3/agents/${encodeURIComponent(p.name.slice(0, at))}/${encodeURIComponent(p.name.slice(at + 1))}`;
        await o.json("POST", `${path}/revoke`);
        token = (await o.json<{ token: string }>("POST", `${path}/restore`))
          .token;
      }
      // Reads that used a fine-grained token use the account's own token there.
      principals[key] = {
        ...p,
        token,
        oldToken: "ghp_none",
        ...(p.fineGrained !== undefined
          ? { fineGrained: { ...p.fineGrained, token } }
          : {}),
      };
    }
    const there = await snapshot({
      base: other.base,
      admin: other.admin,
      manifest: aimed(manifest, "upa-whole", principals, "uporg"),
      work: join(work, "snap-other"),
    });
    const thereUpa = asOriginal(there, "upa-whole");
    const wasUpa = asOriginal(wantWhole, "upa-whole");
    for (const d of differences(wasUpa, thereUpa))
      problems.push(`restored on another instance: ${d}`);
    // Saved keys aren't judged here: they open only under the owner they were saved under, and this
    // copy is uporg's of an export of acceptance's, so it never had them. The same-instance copy
    // (upa-copy) judges them.
    const projectBack = r.repos[`_projects/${project}`]?.state === "done";
    if (!projectBack) problems.push(`restore: Project ${project} not restored`);

    // An org repository's team grant came back by slug (regrant).
    // Read as hal, uporg's owner: an administrator who isn't a member sees no org's teams.
    const halThere = principals.hal;
    if (halThere === undefined) throw new Error("no restored principal hal");
    // The Project, read by its owner, is as it was: fields, views, items, values and draft.
    if (projectBack) {
      const is = await projectFacts(
        client(other.base, halThere.token),
        project,
      );
      for (const [k, was] of Object.entries(projectWas))
        if (JSON.stringify(was) !== JSON.stringify(is[k]))
          problems.push(
            `Project ${project}: ${k} differs:\n    was   ${JSON.stringify(was)}\n    is    ${JSON.stringify(is[k])}`,
          );
    }
    const adaThere = principals.ada;
    if (adaThere === undefined) throw new Error("no restored principal ada");
    for (const p of await wikisBack(
      other.base,
      halThere.token,
      adaThere.token,
      publish,
    ))
      problems.push(`restored on another instance: ${p}`);
    const svc = await client(other.base, halThere.token).json<
      { full_name: string }[]
    >("GET", "/api/v3/orgs/uporg/teams/core/repos");
    if (!svc.some((x) => x.full_name.toLowerCase() === "uporg/svc"))
      problems.push(
        `restored on another instance: team core has no grant on uporg/svc (${JSON.stringify(svc)})`,
      );
  } finally {
    await other.stop();
  }
  return problems;
}
