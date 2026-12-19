// `node --test tests/backup/export-reads.test.ts`: every request a backup makes is one the scheduled
// backup's seal may make. backupAll runs whole against a small instance of fakes (an account of each
// kind, an organization with a team, a repository with a pack, a table, an object and
// keys), and each request it sent is held to the api's own allowlist (isExportRead), so a read added
// to backup.ts without its EXPORT_READS line, or a line narrowed under a read, fails here in seconds
// rather than as a refused read in tests/backup/scheduled.ts or a scheduled backup with gaps.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isExportRead } from "../../apps/api/src/admin/instance-export.ts";
import {
  StatusError,
  backupAll,
  type Client,
  type ReqOptions,
} from "../../scripts/backup.ts";

const BASE = "http://instance.test";
const REPO = "/api/repos/acme%2Fpin";
const PROJECT = "/api/admin/projects/7/export";
const EXPORT_ID = "e1";
const PACK = "abc";

/** A JSON answer. */
const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status });

/** A paged list's answer: its rows the first time, none once `after` names the last. */
const firstPage = (url: URL, rows: unknown[]): Response =>
  json((url.searchParams.get("after") ?? "") === "" ? rows : []);

/** What the instance answers a backup, by method and path; undefined for anything it doesn't serve. */
/** The fake instance's answer; `listing` is what GET /api/admin/repos lists this time. */
function answer(
  method: string,
  url: URL,
  listing: readonly string[],
): Response | undefined {
  const path = url.pathname;
  const at = `${REPO}/export/${EXPORT_ID}`;
  if (
    method === "DELETE" &&
    (path === at || path === `${PROJECT}/${EXPORT_ID}`)
  )
    return new Response(null, { status: 204 });
  if (method === "POST" && path === PROJECT)
    return json(
      {
        id: EXPORT_ID,
        tables: [{ name: "people", columns: ["id", "login"], rows: 1 }],
      },
      201,
    );
  if (method === "POST" && path === `${REPO}/export`)
    return json(
      {
        id: EXPORT_ID,
        packs: [{ key: "p1", bytes: PACK.length }],
        tables: [{ name: "refs", columns: ["name"], rows: 1 }],
        prefixes: ["blobs/"],
      },
      201,
    );
  if (method !== "GET") return undefined;
  switch (path) {
    case "/api/instance":
      return json({ version: "v1" });
    case "/api/admin/signin":
      return json({
        name: "instance",
        join: "invite",
        domains: [],
        verifiedEmail: false,
        invites: [],
      });
    case "/api/admin/export/accounts":
      return json([{ name: "mona" }, { name: "acme" }, { name: "mona/scout" }]);
    case "/api/admin/accounts/mona":
      return json({ login: "mona", type: "User" });
    case "/api/admin/accounts/acme":
      return json({ login: "acme", type: "Organization" });
    case "/api/admin/accounts/mona%2Fscout":
      return json({ login: "mona/scout", type: "Bot" });
    case "/api/v3/admin/accounts/mona/plan":
    case "/api/v3/admin/accounts/acme/plan":
      return json({ assignment: { plan: "free" } });
    // scout holds all of mona's repositories, given by itself (its own tree's first agent).
    case "/api/admin/accounts/mona/agents-all":
      return json({
        agents: [
          { login: "mona/scout", role: "read", giverRoot: "mona/scout" },
        ],
        unnamed: [],
        next: null,
      });
    case "/api/admin/accounts/acme/agents-all":
      return json({ agents: [], unnamed: [], next: null });
    case "/api/orgs/acme/members":
    case "/api/orgs/acme/teams/core/members":
      return firstPage(url, [{ login: "mona" }]);
    case "/api/orgs/acme/teams":
      return firstPage(url, [{ slug: "core", name: "Core" }]);
    case "/api/admin/projects":
      return json([{ id: 7, owner: "mona", number: 1 }]);
    case `${PROJECT}/${EXPORT_ID}`:
      return json({ id: EXPORT_ID });
    case `${PROJECT}/${EXPORT_ID}/tables/people`:
      return json({ rows: [[101, "mona"]], next: null });
    case "/api/admin/repos":
      return json(listing.map((full_name) => ({ full_name })));
    case at:
      return json({ id: EXPORT_ID });
    case `${at}/tables/refs`:
      return json({ rows: [["main"]], next: null });
    case `${at}/objects`:
      return json({ objects: [{ path: "blobs/1" }], cursor: null });
    case `${at}/object`:
      return new Response(PACK);
    case `${at}/collaborators`:
      return json({ collaborators: [], unnamed: [], next: null });
    case `${at}/teams`:
      return json({ teams: [], next: null });
    case `${at}/shut-out`:
      return json({ agents: [], unnamed: [], next: null });
    case `${at}/keys/keys`:
      return json({ keys: [] });
    case `${at}/keys/users`:
    case `${at}/keys/used`:
    case `${at}/keys/secrets`:
      return json({ rows: [], next: null });
    default:
      return undefined;
  }
}

/**
 * A client of the fake instance that records each request as `METHOD /path` (the path as sent).
 * acme/gone's export answers 404; the first listing names it, and later ones do only if `relisted`.
 */
function fakeClient(relisted: boolean): { c: Client; sent: string[] } {
  const sent: string[] = [];
  let listings = 0;
  const req = async (
    method: string,
    path: string,
    { ok = [200, 201, 204] }: ReqOptions = {},
  ): Promise<Response> => {
    const url = new URL(BASE + path);
    sent.push(`${method} ${url.pathname}`);
    if (url.pathname === "/api/admin/repos") listings++;
    const listing =
      listings === 1 || relisted ? ["acme/pin", "acme/gone"] : ["acme/pin"];
    const r =
      answer(method, url, listing) ?? json({ message: "not served here" }, 404);
    if (!ok.includes(r.status))
      throw new StatusError(r.status, `${method} ${path}: ${String(r.status)}`);
    return r;
  };
  return {
    sent,
    c: {
      base: BASE,
      req,
      json: async <T>(method: string, path: string, opts?: ReqOptions) =>
        (await (await req(method, path, opts)).json()) as T,
    },
  };
}

void test("every request a whole backup makes is one the scheduled backup's seal may make", async () => {
  const dir = mkdtempSync(join(tmpdir(), "export-reads-"));
  try {
    const { c, sent } = fakeClient(false);
    const got = await backupAll(c, dir);
    // The fakes carried it the whole way: every account, the repository whole, and the version.
    // A repository deleted during the run (its export 404s, and the listing no longer names it) is
    // neither saved nor failed.
    assert.deepEqual(got, {
      accounts: 3,
      done: ["acme/pin"],
      failed: [],
      gone: ["acme/gone"],
      projects: ["mona/1"],
      // The fake's pack isn't one git wrote.
      storeDamaged: [{ repo: "acme/pin", packs: ["packs/p1"] }],
    });
    const manifest = JSON.parse(
      readFileSync(join(dir, "backup.json"), "utf8"),
    ) as { version?: unknown };
    assert.equal(manifest.version, "v1");
    // Each kind of read happened, so the check below held something to the list.
    for (const want of [
      "GET /api/instance",
      "GET /api/orgs/acme/teams/core/members",
      `GET ${REPO}/export/${EXPORT_ID}/keys/used`,
      `GET ${REPO}/export/${EXPORT_ID}/keys/secrets`,
      `DELETE ${REPO}/export/${EXPORT_ID}`,
      `GET ${PROJECT}/${EXPORT_ID}/tables/people`,
      `DELETE ${PROJECT}/${EXPORT_ID}`,
    ])
      assert.ok(sent.includes(want), want);
    const refused = sent.filter((s) => {
      const [method = "", path = ""] = s.split(" ");
      return !isExportRead(method, path);
    });
    assert.deepEqual(refused, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("a repository whose export 404s but that is still listed is a failure, not gone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "export-reads-"));
  try {
    const { c, sent } = fakeClient(true);
    const got = await backupAll(c, dir);
    assert.deepEqual(got.done, ["acme/pin"]);
    assert.deepEqual(got.gone, []);
    assert.deepEqual(
      got.failed.map((f) => f.repo),
      ["acme/gone"],
    );
    assert.match(got.failed.map((f) => f.error).join(), /listed still.*404/);
    // Listed twice: once to run through, once to check the 404.
    assert.equal(sent.filter((s) => s === "GET /api/admin/repos").length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
