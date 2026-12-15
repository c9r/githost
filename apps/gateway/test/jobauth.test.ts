// A job's GITHUB_TOKEN through authorize() and can(): github-actions with write on its own
// repository (by key), capped by the token's permissions; refused once the job has finished;
// no role on any other repository; refused by authenticate(). Sessions are gho_ now.
import { constructed } from "./construct";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoName } from "../src/accounts/names";
import { mintToken, parseToken } from "../src/accounts/tokens";
import { authenticate, authorize } from "../src/auth/authorize";
import { type JobPerms, mintJobToken } from "../src/auth/jobtoken";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";

const ADMIN = {
  authorization: "Bearer test-admin",
  "content-type": "application/json",
};

async function setup(owner: string, names: string[]) {
  expect(
    (
      await SELF.fetch("http://h/api/users", {
        method: "POST",
        headers: ADMIN,
        body: JSON.stringify({ login: owner }),
      })
    ).status,
  ).toBe(201);
  for (const name of names)
    expect(
      (
        await SELF.fetch("http://h/api/repos", {
          method: "POST",
          headers: ADMIN,
          body: JSON.stringify({ owner, name }),
        })
      ).status,
    ).toBe(201);
}

/** A running job (run 1, attempt 1) in the repository's CI tables; returns its id and the repo key. */
async function liveJob(
  full: string,
): Promise<{ key: string; run: number; job: number }> {
  return runInDurableObject(
    await constructed(repoStub(env, full)),
    (inst: Repo, state) => {
      const sql = state.storage.sql;
      // Make sure CI's schema exists (any CI read does it).
      inst.policy("x", { run: 1, job: 1, att: 1 });
      const now = Date.now();
      sql.exec(
        `INSERT INTO ci_runs (workflow_id, run_number, attempt, dispatch_id, dispatch, event, sha, ref, actor, triggering_actor, status, suite_id, created_at, updated_at, run_started_at, last_seen)
       VALUES (1, 1, 1, 'd', '{}', 'push', 'abc', 'refs/heads/main', 'x', 'x', 'in_progress', 1, ?, ?, ?, ?)`,
        now,
        now,
        now,
        now,
      );
      const run = sql
        .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
        .one().id;
      sql.exec(
        `INSERT INTO ci_checks (kind, run_id, attempt, suite_id, head_sha, name, status, created_at, updated_at, creator)
       VALUES ('job', ?, 1, 1, 'abc', 'build', 'in_progress', ?, ?, 'x')`,
        run,
        now,
        now,
      );
      const job = sql
        .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
        .one().id;
      const key = sql
        .exec<{ v: string }>("SELECT v FROM meta WHERE k = 'key'")
        .one().v;
      return { key, run, job };
    },
  );
}

const req = (headers: Record<string, string>) =>
  new Request("http://h/x", { headers });

async function token(
  full: string,
  j: { key: string; run: number; job: number },
  perms: JobPerms,
) {
  return (await mintJobToken(env, {
    r: j.key,
    repo: full,
    run: j.run,
    job: j.job,
    att: 1,
    perms,
    exp: Date.now() + 600_000,
  }))!;
}

describe("job tokens in authorize()", () => {
  it("act as github-actions with write on their repository, capped by their permissions", async () => {
    await setup("jt-own", ["app"]);
    const rn = repoName("jt-own", "app");
    const j = await liveJob(rn.full);
    const t = await token(rn.full, j, { contents: "write", metadata: "read" });
    const a = await authorize(env, req({ authorization: `Bearer ${t}` }), rn);
    expect(a.badCredentials).toBe(false);
    expect(a.subject.login).toBe("github-actions");
    expect(a.actor).toEqual({
      name: "github-actions",
      kind: "agent",
      chain: [],
    });
    expect(a.role()).toBe("write");
    expect(a.can("contents:write", "refs/heads/main").ok).toBe(true);
    expect(a.can("issues:write")).toMatchObject({ ok: false, status: 403 });
    expect(a.can("members:admin")).toMatchObject({ ok: false, status: 403 });
    // git's way: Basic x-access-token:<token>.
    const b = await authorize(
      env,
      req({ authorization: `Basic ${btoa(`x-access-token:${t}`)}` }),
      rn,
    );
    expect(b.can("contents:write", "refs/heads/main").ok).toBe(true);
    // Read-only permissions: no push.
    const ro = await authorize(
      env,
      req({
        authorization: `token ${await token(rn.full, j, { contents: "read" })}`,
      }),
      rn,
    );
    expect(ro.can("contents:read").ok).toBe(true);
    expect(ro.can("contents:write", "refs/heads/main")).toMatchObject({
      ok: false,
      status: 403,
    });
  });

  it("are refused once the job has finished, on any other repository, and by authenticate()", async () => {
    await setup("jt-two", ["a", "b"]);
    const ra = repoName("jt-two", "a");
    const rb = repoName("jt-two", "b");
    const j = await liveJob(ra.full);
    await liveJob(rb.full);
    const t = await token(ra.full, j, { contents: "write" });
    const h = { authorization: `Bearer ${t}` };
    expect(
      (await authorize(env, req(h), rb)).can("contents:read"),
    ).toMatchObject({ ok: false, status: 404 });
    expect((await authenticate(env, req(h))).badCredentials).toBe(true);
    expect((await authorize(env, req(h), ra)).can("contents:read").ok).toBe(
      true,
    );
    await runInDurableObject(
      await constructed(repoStub(env, ra.full)),
      (_: Repo, state) => {
        state.storage.sql.exec(
          "UPDATE ci_checks SET status = 'completed' WHERE id = ?",
          j.job,
        );
      },
    );
    const done = await authorize(env, req(h), ra);
    expect(done.badCredentials).toBe(true);
    expect(done.can("contents:read").ok).toBe(false);
    // A tampered token is bad credentials too.
    expect(
      (
        await authorize(
          env,
          req({ authorization: `Bearer ${t.slice(0, -3)}AAA` }),
          ra,
        )
      ).badCredentials,
    ).toBe(true);
  });

  it("sessions are gho_ now; ghs_ is never parsed as an account token", () => {
    const s = mintToken("s", "bob.smith");
    expect(s.startsWith("gho_")).toBe(true);
    expect(parseToken(s)).toEqual({ kind: "s", login: "bob.smith" });
    expect(parseToken(mintToken("p", "bob"))).toEqual({
      kind: "p",
      login: "bob",
    });
    expect(parseToken(`ghs_${s.slice(4)}`)).toBeNull();
  });
});
