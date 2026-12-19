// `node --test tests/backup/projects.test.ts`: a Project's restore when answers are lost. Once the
// server has committed, a restore that gave up would leave a Project whose items don't follow their
// issues, and a second one would find its number taken. So the commit, and each repository told after
// it, are asked again until they answer.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  backupProjects,
  projectDir,
  restoreProject,
} from "../../scripts/backup-projects.ts";
import { client } from "../../scripts/backup.ts";

const EXPORT = "/api/admin/projects/7/export";
const RESTORE = "/api/admin/projects/9/restore/r1";

const TABLES = [
  { name: "people", columns: ["id", "login"], rows: [[101, "mona"]] },
  {
    name: "repositories",
    columns: ["id", "full_name", "linked"],
    rows: [
      [501, "acme/pin", 1],
      [502, "acme/gone", 1],
    ],
  },
];

type Lose = (res: ServerResponse) => void;

/** The instance: one Project to export, and a restore whose `lost` first answers never arrive whole. */
async function instance(lost: ReadonlyMap<string, Lose>): Promise<{
  base: string;
  asked: { what: string; body: string }[];
  close: () => Promise<void>;
}> {
  const asked: { what: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const what = `${req.method ?? ""} ${(req.url ?? "").split("?")[0] ?? ""}`;
      const first = !asked.some((a) => a.what === what);
      asked.push({ what, body: Buffer.concat(parts).toString() });
      const lose = lost.get(what);
      if (first && lose !== undefined) {
        lose(res);
        return;
      }
      const json = (status: number, body: unknown) =>
        res
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(body));
      const table = TABLES.find(
        (t) => what === `GET ${EXPORT}/e1/tables/${t.name}`,
      );
      if (table !== undefined) json(200, { rows: table.rows, next: null });
      else if (what === "GET /api/admin/projects")
        json(200, [{ id: 7, owner: "mona", number: 1 }]);
      else if (what === `POST ${EXPORT}`)
        json(201, {
          id: "e1",
          tables: TABLES.map((t) => ({ ...t, rows: t.rows.length })),
        });
      else if (what === "POST /api/admin/projects/restore")
        json(201, { id: 9, restore: "r1" });
      else if (what.startsWith(`POST ${RESTORE}/tables/`))
        json(200, { staged: 1 });
      else if (what === `POST ${RESTORE}/commit`)
        json(200, { rows: 3, repositories: [601, 602] });
      else if (
        what.startsWith(`POST ${RESTORE}/repositories/`) ||
        req.method === "DELETE"
      )
        res.writeHead(204).end();
      else json(404, { message: what });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${String(port)}`,
    asked,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** The connection dropped with no answer. */
const dropped: Lose = (res) => res.destroy();
/** An answer cut off partway through its body. */
const cut: Lose = (res) => {
  res.writeHead(200, { "content-length": "100" });
  res.write("{", () => res.destroy());
};
const status =
  (n: number): Lose =>
  (res) =>
    res.writeHead(n).end();

async function restored(
  lost: ReadonlyMap<string, Lose>,
): Promise<{ what: string; body: string }[]> {
  const dir = mkdtempSync(join(tmpdir(), "projects-"));
  const s = await instance(lost);
  try {
    const c = client(s.base, "t");
    const b = await backupProjects(c, dir, () => undefined);
    assert.deepEqual(b, { done: ["mona/1"], failed: [], gone: [] });
    s.asked.length = 0;
    await restoreProject(c, projectDir(dir, "mona/1"), new Set(["acme/pin"]));
    return [...s.asked];
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const count = (asked: { what: string }[], what: string): number =>
  asked.filter((a) => a.what === what).length;

void test("only the repositories this restore put back are named", async () => {
  const asked = await restored(new Map());
  const sent = asked.find((a) => a.what.endsWith("/tables/repositories"));
  assert.deepEqual(JSON.parse(sent?.body ?? "null"), {
    columns: ["id", "full_name", "linked"],
    rows: [[501, "acme/pin", 1]],
  });
  assert.equal(count(asked, `POST ${RESTORE}/commit`), 1);
});

for (const [how, lose] of [
  ["the connection dropped", dropped],
  ["an answer cut off partway", cut],
  ["502 at the edge", status(502)],
  ["a 500 after the rows went in", status(500)],
] as const)
  void test(`a commit whose answer is lost is asked again, and its repositories are told: ${how}`, async () => {
    const asked = await restored(new Map([[`POST ${RESTORE}/commit`, lose]]));
    assert.equal(count(asked, `POST ${RESTORE}/commit`), 2);
    for (const r of [601, 602])
      assert.equal(
        count(asked, `POST ${RESTORE}/repositories/${String(r)}`),
        1,
      );
    // Over only once everything is told.
    assert.equal(asked.at(-1)?.what, `DELETE ${RESTORE}`);
  });

void test("a repository whose telling got no answer is told again", async () => {
  const one = `POST ${RESTORE}/repositories/601`;
  const asked = await restored(new Map([[one, dropped]]));
  assert.equal(count(asked, one), 2);
});

void test("a start whose answer is lost isn't asked twice: it would claim the number again", async () => {
  await assert.rejects(
    restored(new Map([["POST /api/admin/projects/restore", dropped]])),
    /its number is held until .* a day from now/,
  );
  // One the server refused started nothing, and says why as it came.
  await assert.rejects(
    restored(new Map([["POST /api/admin/projects/restore", status(409)]])),
    (e: Error) => /409/.test(e.message) && !/is held/.test(e.message),
  );
});
