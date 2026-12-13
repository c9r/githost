// The Registry's mirror to DB_ACCOUNTS (program reads.md; src/mirror.ts): writes reach D1 before
// they return, carry a bookmark, survive a D1 failure through the alarm, and D1 rebuilds from the DO.
import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { statements, D1_MIGRATIONS } from "../src/d1migrate";
import type { Env } from "../src/env";
import { REGISTRY_MIRROR } from "../src/registry";

const e = env as unknown as Env;
const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};
const reg = () => e.REGISTRY.get(e.REGISTRY.idFromName("registry"));
const post = (path: string, body: unknown) =>
  SELF.fetch(`http://h${path}`, {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify(body),
  });
const d1Rows = async (t: string, order: string) =>
  (await e.DB_ACCOUNTS.prepare(`SELECT * FROM ${t} ORDER BY ${order}`).all())
    .results;
const doRows = (t: string, cols: readonly string[], order: string) =>
  runInDurableObject(reg(), (_i, state) =>
    state.storage.sql
      .exec(`SELECT ${cols.join(", ")} FROM ${t} ORDER BY ${order}`)
      .toArray(),
  );
const ORDER: Record<string, string> = {
  accounts: "id",
  repos: "id",
  repo_facts: "id",
  tenants: "id",
  account_tenants: "id",
  repo_tenants: "id",
  SignInSetting: "key",
  SignInIdentity: "provider, issuer, subject",
};
const orderOf = (t: string) => {
  const o = ORDER[t];
  if (o === undefined) throw new Error(`no ORDER for the mirrored table ${t}`);
  return o;
};
// The tables still mirrored (grants retired in v0.3.0, its slot kept).
const LIVE = REGISTRY_MIRROR.filter((t) => !t.retired);
const tenantRowOf = (handle: string) =>
  e.DB_ACCOUNTS.prepare(
    "SELECT t.tenant FROM repo_tenants t JOIN repos r ON r.id = t.id WHERE r.handle = ?",
  )
    .bind(handle)
    .first("tenant");

describe("Registry → DB_ACCOUNTS", () => {
  it("a write is in D1 when it returns, and its response carries the bookmark", async () => {
    const res = await post("/acceptance/agents", { name: "mir-a" });
    expect(res.status).toBe(201);
    await res.text();
    expect(res.headers.get("x-githost-bookmark")).toMatch(
      /^accounts=[0-9a-f-]+$/,
    );
    expect(
      await e.DB_ACCOUNTS.prepare(
        "SELECT login, type FROM accounts WHERE login_lc = 'mir-a'",
      ).first(),
    ).toEqual({ login: "mir-a", type: "Bot" });
    const r = await post("/acceptance/repos", {
      name: "mir-r",
      writers: ["mir-a"],
      readers: [],
    });
    expect(r.status).toBe(201);
    await r.text();
    expect(await tenantRowOf("mir-r")).toBe(1); // acceptance's
    // A read sent with that bookmark reads from it on (locally: the primary, always).
    const g = await SELF.fetch("http://h/api/agents?limit=500", {
      headers: {
        ...ADMIN,
        "x-githost-bookmark": r.headers.get("x-githost-bookmark")!,
      },
    });
    expect(g.status).toBe(200);
    expect(
      ((await g.json()) as { name: string }[]).map((a) => a.name),
    ).toContain("mir-a");
  });

  it("a write that checks an account an earlier request made asks the DO, not a replica that may lag", async () => {
    expect((await post("/acceptance/agents", { name: "mir-lag" })).status).toBe(
      201,
    );
    // As if the replica this request reads hadn't caught up: the account is only in the DO.
    await e.DB_ACCOUNTS.prepare(
      "DELETE FROM accounts WHERE login_lc = 'mir-lag'",
    ).run();
    const res = await SELF.fetch("http://h/api/repos/mir-r/grants/mir-lag", {
      method: "PUT",
      headers: ADMIN,
      body: JSON.stringify({ role: "reader" }),
    });
    expect(res.status, await res.text()).toBe(200);
    await reg().remirror("mir-lag");
    while (await runDurableObjectAlarm(reg()));
  });

  it("D1 matches the DO, table by table", async () => {
    for (const t of LIVE)
      expect(await d1Rows(t.name, orderOf(t.name))).toEqual(
        await doRows(t.name, t.cols, orderOf(t.name)),
      );
  });

  it("a failed mirror stays in the outbox, and the alarm delivers it", async () => {
    await e.DB_ACCOUNTS.exec(
      "ALTER TABLE repo_tenants RENAME TO repo_tenants_away",
    );
    const r = await post("/acceptance/repos", {
      name: "mir-fail",
      writers: ["mir-a"],
      readers: [],
    });
    expect(r.status).toBe(201); // the DO is the truth: the write stands
    await r.text();
    expect(r.headers.get("x-githost-bookmark")).toBeNull();
    expect(
      await runInDurableObject(
        reg(),
        (_i, state) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM mirror_outbox")
            .one().n,
      ),
    ).toBeGreaterThan(0);
    await e.DB_ACCOUNTS.exec(
      "ALTER TABLE repo_tenants_away RENAME TO repo_tenants",
    );
    await runDurableObjectAlarm(reg());
    expect(
      await runInDurableObject(
        reg(),
        (_i, state) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM mirror_outbox")
            .one().n,
      ),
    ).toBe(0);
    expect(await tenantRowOf("mir-fail")).toBe(1);
  });

  it("remirror rebuilds a wiped D1 from the DO", async () => {
    for (const t of LIVE)
      await e.DB_ACCOUNTS.prepare(`DELETE FROM ${t.name}`).run();
    expect(await d1Rows("accounts", "id")).toEqual([]);
    expect((await reg().remirror()).queued).toBeGreaterThan(0);
    while (await runDurableObjectAlarm(reg()));
    for (const t of LIVE)
      expect(await d1Rows(t.name, orderOf(t.name))).toEqual(
        await doRows(t.name, t.cols, orderOf(t.name)),
      );
  });

  it("remirror({ prune }) deletes from D1 what the DO doesn't have (a DO recovered to an earlier moment)", async () => {
    // As after a point-in-time recovery: the DO lost a tenant row and an account, with no outbox entry
    // (the change never happened, as far as it knows), and D1 holds rows made after that moment:
    // more than one prune page of them.
    await runInDurableObject(reg(), (_i, state) => {
      state.storage.sql.exec(
        "DELETE FROM repo_tenants WHERE id = (SELECT id FROM repos WHERE handle = 'mir-fail')",
      );
      state.storage.sql.exec("DELETE FROM accounts WHERE login_lc = 'mir-lag'");
      state.storage.sql.exec("DELETE FROM mirror_outbox");
    });
    const failId = (await e.DB_ACCOUNTS.prepare(
      "SELECT id FROM repos WHERE handle = 'mir-fail'",
    ).first<number>("id"))!;
    const later = Array.from({ length: 1200 }, (_, i) => [900_000 + i, 1]);
    await e.DB_ACCOUNTS.prepare(
      "INSERT INTO repo_tenants (id, tenant) SELECT value->>0, value->>1 FROM json_each(?)",
    )
      .bind(JSON.stringify(later))
      .run();
    const stale = () =>
      e.DB_ACCOUNTS.prepare(
        "SELECT count(*) AS n FROM repo_tenants WHERE id = ? OR id >= 900000",
      )
        .bind(failId)
        .first("n");
    expect(await stale()).toBe(1201);

    const { queued } = await reg().remirror({ prune: true });
    expect(queued).toBeGreaterThan(0);
    expect(await reg().mirrorStatus()).toMatchObject({
      pruning: true,
      done_at: null,
    });
    while (await runDurableObjectAlarm(reg()));
    const st = await reg().mirrorStatus();
    expect(st).toMatchObject({ pending: 0, pruning: false });
    expect(st.done_at).toBeGreaterThan(0);
    expect(await stale()).toBe(0);
    expect(
      await e.DB_ACCOUNTS.prepare(
        "SELECT count(*) AS n FROM accounts WHERE login_lc = 'mir-lag'",
      ).first("n"),
    ).toBe(0);
    for (const t of LIVE)
      expect(await d1Rows(t.name, orderOf(t.name))).toEqual(
        await doRows(t.name, t.cols, orderOf(t.name)),
      );
  });

  it("POST /internal/mirror/sync (after a deploy or upgrade) migrates D1 and drains, until nothing is pending", async () => {
    // As after the first deploy of the mirror: D1 is new (no tables), and the DO's rows are all
    // queued (the seed); nothing has woken the DO since, and reads never do.
    const names = (
      await e.DB_ACCOUNTS.prepare(
        "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT GLOB '*_fts_*'",
      ).all<{ type: string; name: string }>()
    ).results;
    for (const n of names)
      await e.DB_ACCOUNTS.exec(`DROP ${n.type.toUpperCase()} ${n.name}`);
    await runInDurableObject(reg(), (_i, state) => {
      state.storage.sql.exec(
        "DELETE FROM _migrations WHERE aspect = 'd1:accounts'",
      );
      state.storage.sql.exec(
        "INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'accounts', json_array(id) FROM accounts",
      );
      // A key of the retired grants, as left from before v0.3.0's contract: dropped, not sent.
      state.storage.sql.exec(
        "INSERT OR IGNORE INTO mirror_outbox (tbl, k) VALUES ('grants', json_array('mir-r', 'mir-a'))",
      );
      state.storage.sql.exec(
        "INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'repos', json_array(id) FROM repos",
      );
      state.storage.sql.exec(
        "INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'repo_facts', json_array(id) FROM repo_facts",
      );
      for (const t of ["tenants", "account_tenants", "repo_tenants"])
        state.storage.sql.exec(
          `INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT '${t}', json_array(id) FROM ${t}`,
        );
      state.storage.sql.exec(
        "INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'SignInSetting', json_array(key) FROM SignInSetting",
      );
      state.storage.sql.exec(
        "INSERT OR IGNORE INTO mirror_outbox (tbl, k) SELECT 'SignInIdentity', json_array(provider, issuer, subject) FROM SignInIdentity",
      );
    });
    const sync = () =>
      SELF.fetch("http://h/internal/mirror/sync", {
        method: "POST",
        headers: { "x-githost-secret": "s" },
      });
    expect(
      (await SELF.fetch("http://h/internal/mirror/sync", { method: "POST" }))
        .status,
    ).toBe(403);
    let body: { pending: number; accounts: { pending: number } } | undefined;
    for (let i = 0; i < 10 && body?.pending !== 0; i++) {
      const r = await sync();
      expect(r.status).toBe(200);
      body = await r.json();
    }
    expect(body).toMatchObject({ pending: 0, accounts: { pending: 0 } });
    // The contract dropped the DO's copy of direct grants and their seqs, and D1's.
    expect(
      await runInDurableObject(reg(), (_i, state) =>
        state.storage.sql
          .exec(
            "SELECT name FROM sqlite_master WHERE name IN ('grants', 'grant_seq')",
          )
          .toArray(),
      ),
    ).toEqual([]);
    expect(
      await e.DB_ACCOUNTS.prepare(
        "SELECT 1 AS x FROM sqlite_master WHERE name = 'grants'",
      ).first(),
    ).toBeNull();
    for (const t of LIVE)
      expect(await d1Rows(t.name, orderOf(t.name))).toEqual(
        await doRows(t.name, t.cols, orderOf(t.name)),
      );
  });

  it("POST /api/admin/mirror/sync is the same call for site administrators (production's door), and no one else's", async () => {
    const r = await SELF.fetch("http://h/api/admin/mirror/sync", {
      method: "POST",
      headers: ADMIN,
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      pending: 0,
      accounts: { pending: 0, pruning: false },
    });
    const a = (await (
      await post("/acceptance/agents", { name: "mir-not-admin" })
    ).json()) as { token: string };
    const no = await SELF.fetch("http://h/api/admin/mirror/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${a.token}` },
    });
    expect(no.status).toBe(403);
    await no.text();
    expect(
      (await SELF.fetch("http://h/api/admin/mirror/sync", { method: "POST" }))
        .status,
    ).toBe(401);
    // A site administrator's fine-grained token is refused; their full-access token isn't.
    const boss = (await (
      await post("/api/users", { login: "mir-boss", admin: true })
    ).json()) as { token: string };
    const minted = await SELF.fetch("http://h/api/v3/user/tokens", {
      method: "POST",
      headers: {
        authorization: `Bearer ${boss.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "narrow",
        permissions: { metadata: "read" },
      }),
    });
    expect(minted.status).toBe(201);
    const narrow = ((await minted.json()) as { token: string }).token;
    const fg = await SELF.fetch("http://h/api/admin/mirror/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${narrow}` },
    });
    expect(fg.status).toBe(403);
    await fg.text();
    const full = await SELF.fetch("http://h/api/admin/mirror/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${boss.token}` },
    });
    expect(full.status).toBe(200);
    await full.text();
  });

  it("reads before the writer has ever started find nothing, not an error", async () => {
    // A fresh database: drop what migrations made, as if the Registry hadn't woken yet.
    const names = (
      await e.DB_ACCOUNTS.prepare(
        "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT GLOB '*_fts_*'",
      ).all<{ type: string; name: string }>()
    ).results;
    for (const n of names)
      await e.DB_ACCOUNTS.exec(`DROP ${n.type.toUpperCase()} ${n.name}`);
    const g = await SELF.fetch("http://h/api/agents", { headers: ADMIN });
    expect(g.status).toBe(200);
    expect(await g.json()).toEqual([]);
    // Put it back (the rest of this file's isolated storage doesn't care, but be tidy).
    await e.DB_ACCOUNTS.batch(
      D1_MIGRATIONS.accounts
        .flatMap((f) => statements(f.sql))
        .map((s) => e.DB_ACCOUNTS.prepare(s)),
    );
  });
});
