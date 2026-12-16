#!/usr/bin/env node
// Plans end to end (docs/api/billing.md "Plan and usage") on serve:system, with plans small enough to
// cross: what the plan page says before anything is used and as it fills; a warning past 80% where
// docs say it's given (the plan, the push itself, the inbox); a refusal past the grace, in words
// that name the numbers and the way out, with `plan_limit` for a program; nothing kept of what was
// refused; room again once something is deleted (a repository, for good) or the plan is raised; and counters that stay exact
// when pushes land at once. CI's minutes come from real jobs on the real runner.
//
// A month rolling over, an upload reserved by a running job and a reservation that expires need a
// clock or a job's own token: apps/repo/test/usage.test.ts holds those.
//   node tests/api/plans.ts --serve     (its own serve:system on a free port)
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servePort } from "../port.ts";
import {
  startSystem,
  type Account,
  type Person,
  type System,
} from "./system.ts";
import { arr, must, num, obj, str, type ShResult } from "./types.ts";

if (!process.argv.includes("--serve")) {
  console.error("usage: [PORT=<port>] node tests/api/plans.ts --serve");
  process.exit(2);
}

/** 110% of each: 330 kB of storage, 11 CI minutes; counts have no grace. */
const PLANS = {
  default: "free",
  plans: {
    free: {
      label: "Free",
      limits: { ciMinutes: 10, storage: 300_000, repositories: 3, agents: 2 },
    },
    paid: {
      label: "Paid",
      price: "$10 a month",
      stripePrice: "price_test_paid",
      limits: { ciMinutes: 1000, storage: 10_000_000_000 },
    },
    tiny: { label: "Tiny", limits: { storage: 1 } },
  },
};

const tmp = mkdtempSync(join(tmpdir(), "githost-plans-"));
let failures = 0;

const expect: (c: boolean, msg: string) => asserts c = (c, msg) => {
  if (!c) throw new Error(msg);
};
const eq = (got: unknown, want: unknown, what: string): void => {
  expect(
    JSON.stringify(got) === JSON.stringify(want),
    `${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`,
  );
};
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  const t = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${String(Date.now() - t)} ms)`);
  } catch (e) {
    failures++;
    const why = `${name}: ${(e as Error).message}`;
    console.log(`FAIL ${why}`);
    // On GitHub's machines, where the run's page lists it without opening the log.
    if (process.env["GITHUB_ACTIONS"] === "true")
      console.log(`::error::${why.replaceAll("\n", "%0A")}`);
  }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** What `read` answers once `done` says so: usage settles and notices arrive just after the write. */
async function until<T>(
  read: () => Promise<T>,
  done: (v: T) => boolean,
  ms = 20_000,
): Promise<T> {
  const end = Date.now() + ms;
  let v = await read();
  while (!done(v) && Date.now() < end) {
    await sleep(250);
    v = await read();
  }
  return v;
}
const sh = (args: readonly string[], cwd: string) =>
  new Promise<ShResult>((resolve) =>
    execFile(
      "git",
      args,
      {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "T",
          GIT_AUTHOR_EMAIL: "t@x",
          GIT_COMMITTER_NAME: "T",
          GIT_COMMITTER_EMAIL: "t@x",
        },
      },
      (err, stdout, stderr) =>
        resolve({
          code: err !== null ? ((err.code as number | undefined) ?? 1) : 0,
          stdout,
          stderr,
        }),
    ),
  );
async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await sh(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

const CI = (jobs: number) =>
  "name: CI\non: [workflow_dispatch]\njobs:\n" +
  Array.from(
    { length: jobs },
    (_, i) =>
      `  j${String(i)}:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n`,
  ).join("");

async function main(system: System): Promise<void> {
  const send = async (
    token: string | null,
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const binary = body instanceof Uint8Array;
    const r = await fetch(`${system.base}/api/v3${path}`, {
      method,
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        "content-type": binary
          ? "application/octet-stream"
          : "application/json",
      },
      body:
        body === undefined
          ? null
          : binary
            ? new Blob([new Uint8Array(body)])
            : JSON.stringify(body),
    });
    const text = await r.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // A page that isn't JSON: `text` says what came.
    }
    return { status: r.status, text, json };
  };
  const ok = async (
    who: Account,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<unknown> => {
    const r = await send(who.token, method, path, body);
    expect(
      r.status < 300,
      `${who.login}: ${method} ${path} → ${String(r.status)} ${r.text}`,
    );
    return r.json;
  };
  const plan = async (who: Account) => obj(await ok(who, "GET", "/user/plan"));
  const used = async (who: Account): Promise<number> =>
    num(obj((await plan(who)).storage).used_bytes);
  /** What's stored once it has settled: the same figure twice, a second apart. */
  const settled = async (who: Account): Promise<number> => {
    let last = -1;
    return await until(
      async () => {
        await sleep(1_000);
        const now = await used(who);
        const same = now === last;
        last = now;
        return same ? now : -1;
      },
      (n) => n >= 0,
      60_000,
    );
  };
  /**
   * Delete a repository, restore it, delete it again, then for good: until the last it counts, once,
   * since it can be restored; a token can't finish it, and its owner signed in does, by its id.
   */
  const deleteForGood = async (who: Person, name: string): Promise<void> => {
    const before = await settled(who);
    const remove = async (): Promise<void> =>
      eq(
        (await send(who.token, "DELETE", `/repos/${who.login}/${name}`)).status,
        204,
        `delete ${name}`,
      );
    const listed = async () =>
      arr(await ok(who, "GET", "/user/deleted-repos"))
        .map((r) => obj(r))
        .find((r) => r.name === name);
    const deleted = async () =>
      must(
        await until(listed, (r) => r !== undefined),
        `${name}, in the deleted list`,
      );
    await remove();
    const row = await deleted();
    eq(row.full_name, `${who.login}/${name}`, "its full name");
    eq(await settled(who), before, "deleted, it still counts");
    const path = `/deleted-repos/${String(num(row.id))}`;
    await ok(who, "POST", `${path}/restore`);
    eq(await settled(who), before, "restored, it counts once");
    await until(listed, (r) => r === undefined);
    await remove();
    await deleted();
    eq(await settled(who), before, "deleted again, the same");
    const token = await send(who.token, "DELETE", path);
    eq(token.status, 403, `a token deletes it for good: ${token.text}`);
    const done = await send(who.session, "DELETE", path);
    eq(done.status, 202, `its owner, signed in: ${done.text}`);
    eq(
      await until(listed, (r) => r === undefined),
      undefined,
      `${name} left the deleted list`,
    );
  };
  const warnings = async (who: Account) =>
    arr((await plan(who)).warnings).map((w) => [obj(w).code, obj(w).level]);
  const adminPlan = async (login: string) =>
    obj(
      await ok(
        system.admin,
        "GET",
        `/admin/accounts/${encodeURIComponent(login)}/plan`,
      ),
    );
  const setPlan = (login: string, name: string) =>
    ok(
      system.admin,
      "PUT",
      `/admin/accounts/${encodeURIComponent(login)}/plan`,
      { plan: name, reason: "test" },
    );
  const notices = async (who: Account, want: number) =>
    (
      await until(
        async () => arr(await ok(who, "GET", "/user/notices?all=true")),
        (l) => l.length >= want,
      )
    ).map((n) => obj(n));
  const push = (dir: string, url: string, ref = "HEAD:refs/heads/main") =>
    sh(["push", "-q", url, ref], dir);
  let n = 0;
  /** A work tree with one commit holding `bytes` nothing can compress. */
  const work = async (bytes: number): Promise<string> => {
    const dir = join(tmp, `w${String(n++)}`);
    await git(tmp, "init", "-q", "-b", "main", dir);
    writeFileSync(join(dir, "blob.bin"), randomBytes(bytes));
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", "first");
    return dir;
  };
  const commit = async (dir: string, file: string, data: string | Buffer) => {
    writeFileSync(join(dir, file), data);
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", file);
  };
  /** A refusal's `plan_limit`, its `hint` and its words. */
  const limit = (r: { readonly json: unknown }) => {
    const b = obj(r.json);
    return {
      message: str(b.message),
      hint: b.hint,
      limit: b.plan_limit,
    };
  };
  const PAGE = `${system.base}/settings/billing`;

  await check(
    "an unused account's plan says what's included, where refusing starts and this month",
    async () => {
      const a = await system.person("pv");
      const month = new Date().toISOString().slice(0, 7);
      const [y, m] = month.split("-").map(Number);
      eq(
        await plan(a),
        {
          account: a.login,
          plan: { name: "free", label: "Free", description: null, price: null },
          period: {
            name: month,
            start: `${month}-01T00:00:00.000Z`,
            end: new Date(Date.UTC(y ?? 0, m ?? 0, 1)).toISOString(),
          },
          ci_minutes: { used: 0, included: 10, refused_at: 11 },
          storage: {
            used_bytes: 0,
            included_bytes: 300_000,
            refused_at_bytes: 330_000,
          },
          repositories: { included: 3 },
          agents: { count: 0, included: 2 },
          warnings: [],
        },
        "plan",
      );
      const status = async (
        token: string | null,
        path: string,
        body?: unknown,
      ) =>
        (await send(token, body === undefined ? "GET" : "PUT", path, body))
          .status;
      const A = `/admin/accounts/${a.login}/plan`;
      eq(
        [
          await status(null, "/user/plan"),
          await status(a.token, "/orgs/nobody-here/plan"),
          await status(a.token, A),
          await status(a.token, A, { plan: "paid" }),
          await status(system.admin.token, A, { plan: "gold" }),
        ],
        [401, 404, 404, 404, 422],
        "anonymous; no such org; an admin's view and change by anyone else; no such plan",
      );
    },
  );

  await check(
    "the operator's view is the account's, with the plan set for it; a restore keeps its reason and time",
    async () => {
      const a = await system.person("pa");
      const before = await adminPlan(a.login);
      eq(before.assignment, null, "on the default");
      eq(
        obj(before.storage, "the operator's storage").included_bytes,
        300_000,
        "the account's usage too",
      );
      await setPlan(a.login, "paid");
      const set = obj((await adminPlan(a.login)).assignment);
      eq(
        [set.plan, set.source, set.reason, typeof set.changed_at],
        ["paid", "admin", "test", "string"],
        "assignment",
      );
      const own = await plan(a);
      eq(
        ["assignment" in own, "engine_minutes" in own, obj(own.plan).name],
        [false, false, "paid"],
        "the account's own view",
      );
      const was = {
        plan: "tiny",
        reason: "restored",
        changed_at: "2026-02-01T00:00:00.000Z",
      };
      await ok(system.admin, "PUT", `/admin/accounts/${a.login}/plan`, was);
      eq(
        (await adminPlan(a.login)).assignment,
        {
          plan: "tiny",
          source: "admin",
          reason: was.reason,
          changed_at: was.changed_at,
        },
        "as it was",
      );
      eq(
        (
          await send(
            system.admin.token,
            "PUT",
            `/admin/accounts/${a.login}/plan`,
            { plan: "free", changed_at: "yesterday" },
          )
        ).status,
        422,
        "a time that isn't one",
      );
    },
  );

  await check(
    "an organization's plan is its members' and the administrators' to see; anyone else gets 404",
    async () => {
      const uma = await system.person("uma");
      const out = await system.person("out");
      const made = await fetch(`${system.base}/api/orgs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${uma.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ login: "club" }),
      });
      eq(made.status, 201, `the organization: ${await made.text()}`);
      const p = obj(await ok(uma, "GET", "/orgs/club/plan"));
      eq([p.account, obj(p.plan).name], ["club", "free"], "its owner");
      eq(
        (await send(out.token, "GET", "/orgs/club/plan")).status,
        404,
        "an outsider",
      );
      eq(
        obj(await ok(system.admin, "GET", "/orgs/club/plan")).account,
        "club",
        "an administrator",
      );
      // An administrator who's also in the organization still reads who set its plan: an export does.
      const house = await fetch(`${system.base}/api/orgs`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${system.admin.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ login: "house" }),
      });
      eq(house.status, 201, `the administrator's own: ${await house.text()}`);
      await ok(system.admin, "PUT", "/admin/accounts/house/plan", {
        plan: "paid",
        reason: "ours",
      });
      const set = obj((await adminPlan("house")).assignment);
      eq([set.plan, set.reason], ["paid", "ours"], "its assignment");
    },
  );

  await check(
    "repositories: the plan's third is made, the fourth refused with plan_limit; deleting one makes room, and an agent's count against its person",
    async () => {
      const a = await system.person("rp");
      const bot = await system.agentOf(a, "bot");
      await system.repo(a, "r1");
      await system.repo(a, "r2");
      await system.repo(a, "r3");
      const r = await send(a.token, "POST", "/user/repos", { name: "r4" });
      eq(r.status, 403, `the fourth: ${r.text}`);
      const said = limit(r);
      eq(
        said.limit,
        {
          code: "repositories_limit",
          account: a.login,
          plan: "free",
          used: 3,
          included: 3,
          refused_at: 3,
        },
        "plan_limit",
      );
      expect(
        /owns 3 repositories, as many as the Free plan allows/.test(
          said.message,
        ),
        `words: ${said.message}`,
      );
      eq(said.hint, PAGE, "hint");
      const b = await send(bot.token, "POST", "/user/repos", { name: "r5" });
      eq(
        [b.status, obj(limit(b).limit ?? {}).account],
        [403, a.login],
        `its agent's: ${b.text}`,
      );
      eq(
        (await send(a.token, "DELETE", `/repos/${a.login}/r1`)).status,
        204,
        "delete one",
      );
      const again = await until(
        () => send(a.token, "POST", "/user/repos", { name: "r4" }),
        (x) => x.status === 201,
      );
      eq(again.status, 201, `then the fourth: ${again.text}`);
    },
  );

  await check(
    "agents: the plan's second is made, the third refused with plan_limit",
    async () => {
      const a = await system.person("ag");
      await system.agentOf(a, "one");
      await system.agentOf(a, "two");
      const r = await send(a.token, "POST", "/user/agents", { name: "three" });
      eq(r.status, 403, `the third: ${r.text}`);
      const said = limit(r);
      eq(
        said.limit,
        {
          code: "agents_limit",
          account: a.login,
          plan: "free",
          used: 2,
          included: 2,
          refused_at: 2,
        },
        "plan_limit",
      );
      eq(said.hint, PAGE, "hint");
      eq((await plan(a)).agents, { count: 2, included: 2 }, "the plan's count");
    },
  );

  await check(
    "storage: quiet under 80%; a pack past 110% refused whole, in git's words; past 80% the push, the plan and the inbox say so; past the limit a push is refused before its pack; deleting it for good frees it",
    async () => {
      const a = await system.person("st");
      const url = system.remote(await system.repo(a, "s"), a);
      const w = await work(200_000);
      const first = await push(w, url);
      eq(first.code, 0, `200 kB of 300: ${first.stderr}`);
      expect(
        !first.stderr.includes("githost:"),
        `nothing said under 80%: ${first.stderr}`,
      );
      const kept = await settled(a);
      expect(
        kept > 200_000 && kept < 240_000,
        `used ${String(kept)} for a 200 kB push`,
      );
      await commit(w, "big.bin", randomBytes(150_000));
      const big = await push(w, url);
      expect(big.code !== 0, "a pack past 330 kB is refused");
      expect(
        /would add .* past 330 kB, where the Free plan \(300 kB\) refuses new storage/.test(
          big.stderr,
        ) &&
          /\(largest: s \d+ kB; a deleted one counts/.test(big.stderr) &&
          big.stderr.includes(PAGE),
        `the refusal's words: ${big.stderr}`,
      );
      eq(await settled(a), kept, "nothing of it is kept");
      await git(w, "reset", "-q", "--hard", "HEAD~1");
      await commit(w, "more.bin", randomBytes(50_000));
      const more = await push(w, url);
      eq(more.code, 0, `50 kB more fits: ${more.stderr}`);
      const now = await settled(a);
      eq(await warnings(a), [["storage_warning", 80]], `at ${String(now)}`);
      await commit(w, "small.txt", "warned");
      const warned = await push(w, url);
      eq(warned.code, 0, "pushes go on");
      expect(
        /remote: githost: storage \d+ kB of 300 kB \(8\d%\) on the Free plan\. Over 330 kB, pushes and uploads are refused\. Free space or upgrade: /.test(
          warned.stderr,
        ) && warned.stderr.includes(PAGE),
        `the push says so: ${warned.stderr}`,
      );
      const told = await notices(a, 1);
      eq(
        told.map((t) => [obj(t.subject).type, t.repository]),
        [["AccountNotice", null]],
        "told once in the inbox",
      );
      expect(
        /storage .*\(8\d%\) on the Free plan/.test(
          str(obj(told[0]?.subject).title),
        ),
        `the notice: ${JSON.stringify(told[0])}`,
      );
      const spare = "refs/heads/spare";
      eq((await push(w, url, `HEAD:${spare}`)).code, 0, "a second branch");
      await setPlan(a.login, "tiny");
      const gone = await push(w, url, `:${spare}`);
      eq(gone.code, 0, `past the limit, a branch is deleted: ${gone.stderr}`);
      await commit(w, "tiny.txt", "tiny");
      const tiny = await push(w, url);
      expect(
        tiny.code !== 0 &&
          /storage is .* of the 1 kB the Tiny plan includes .*so pushes and uploads are refused\. To push again, free space by deleting .*until it's deleted for good/.test(
            tiny.stderr,
          ),
        `refused before its pack: ${tiny.stderr}`,
      );
      await deleteForGood(a, "s");
      eq(
        await until(
          () => used(a),
          (x) => x === 0,
        ),
        0,
        "its storage is freed",
      );
    },
  );

  await check(
    "a push far past the limit is told why, whether or not storage was over before it: git says so, not that the connection dropped",
    async () => {
      const a = await system.person("far");
      const url = system.remote(await system.repo(a, "far"), a);
      const w = await work(1_000);
      const big = async (): Promise<ShResult> => {
        await commit(w, "far.bin", randomBytes(30_000_000));
        return await push(w, url);
      };
      const told = (r: ShResult, words: RegExp): void => {
        expect(
          r.code !== 0 &&
            words.test(r.stderr) &&
            r.stderr.includes(PAGE) &&
            !/RPC failed|hung up|disconnect|reset|unexpected/i.test(r.stderr),
          `git says: ${r.stderr}`,
        );
      };
      // Room for some, not for this: only its size says so.
      told(
        await big(),
        /would add .* past 330 kB, where the Free plan \(300 kB\)/,
      );
      eq(await settled(a), 0, "nothing of it is kept");
      // Over already: known before the pack is read.
      await git(w, "reset", "-q", "--hard", "HEAD~1");
      eq((await push(w, url)).code, 0, "a small push fits");
      await settled(a);
      await setPlan(a.login, "tiny");
      told(await big(), /storage is .* of the 1 kB the Tiny plan includes/);
    },
  );

  await check(
    "a release asset counts with the packs, is refused past 110% with plan_limit, and frees its bytes when it's deleted",
    async () => {
      const a = await system.person("re");
      const repo = await system.repo(a, "k");
      const w = await work(1_000);
      eq((await push(w, system.remote(repo, a))).code, 0, "push");
      const packs = await settled(a);
      const release = num(
        obj(
          await ok(a, "POST", `/repos/${repo}/releases`, {
            tag_name: "v1",
            target_commitish: "main",
          }),
        ).id,
      );
      const asset = (name: string, bytes: number) =>
        send(
          a.token,
          "POST",
          `/repos/${repo}/releases/${String(release)}/assets?name=${name}`,
          randomBytes(bytes),
        );
      const big = await asset("big.bin", 200_000);
      eq(big.status, 201, `200 kB: ${big.text}`);
      eq(await settled(a), packs + 200_000, "counted");
      const over = await asset("more.bin", 150_000);
      eq(over.status, 403, `150 kB more: ${over.text}`);
      const said = limit(over);
      eq(
        said.limit,
        {
          code: "storage_limit",
          account: a.login,
          plan: "free",
          used: packs + 200_000,
          included: 300_000,
          refused_at: 330_000,
        },
        "plan_limit",
      );
      eq(said.hint, PAGE, "hint");
      expect(
        /This release asset upload would add 150 kB .* past 330 kB/.test(
          said.message,
        ),
        `words: ${said.message}`,
      );
      eq(await settled(a), packs + 200_000, "nothing held for it");
      eq(
        (
          await send(
            a.token,
            "DELETE",
            `/repos/${repo}/releases/assets/${String(num(obj(big.json).id))}`,
          )
        ).status,
        204,
        "delete the asset",
      );
      eq(
        await until(
          () => used(a),
          (x) => x === packs,
        ),
        packs,
        "freed",
      );
    },
  );

  await check(
    "pushes at once are each counted once: deleting the repositories for good leaves nothing",
    async () => {
      const a = await system.person("cc");
      await setPlan(a.login, "paid");
      const names = ["c1", "c2", "c3", "c4"];
      const urls: string[] = [];
      for (const name of names)
        urls.push(system.remote(await system.repo(a, name), a));
      const firsts = await Promise.all(names.map(() => work(30_000)));
      const pushed = await Promise.all(
        firsts.map((w, i) => push(w, must(urls[i], "a remote"))),
      );
      eq(
        pushed.map((p) => p.code),
        [0, 0, 0, 0],
        `to four repositories: ${pushed.map((p) => p.stderr).join(" | ")}`,
      );
      const four = await settled(a);
      expect(
        four > 120_000 && four < 160_000,
        `used ${String(four)} for four 30 kB pushes`,
      );
      const one = must(urls[0], "a remote");
      const clones: string[] = [];
      for (const name of names) {
        const dir = join(tmp, `cc-${name}`);
        await git(tmp, "clone", "-q", one, dir);
        await commit(dir, `${name}.bin`, randomBytes(25_000));
        clones.push(dir);
      }
      const same = await Promise.all(
        clones.map((w, i) => push(w, one, `HEAD:refs/heads/b${String(i)}`)),
      );
      eq(
        same.map((p) => p.code),
        [0, 0, 0, 0],
        `to one repository: ${same.map((p) => p.stderr).join(" | ")}`,
      );
      const all = await settled(a);
      expect(
        all > four + 100_000 && all < four + 140_000,
        `used ${String(all)}, ${String(all - four)} of it for four 25 kB pushes`,
      );
      for (const name of names) await deleteForGood(a, name);
      eq(
        await until(
          () => used(a),
          (x) => x === 0,
        ),
        0,
        "nothing left counted",
      );
    },
  );

  await check(
    "CI minutes: each job rounded up to one; the plan and the inbox warn at 80% and 100%; past 110% a run ends failed and says why; a larger plan runs again",
    async () => {
      const a = await system.person("ci");
      const repo = await system.repo(a, "w");
      const w = join(tmp, "ci");
      await git(tmp, "init", "-q", "-b", "main", w);
      mkdirSync(join(w, ".github/workflows"), { recursive: true });
      for (const jobs of [1, 2, 8])
        writeFileSync(
          join(w, `.github/workflows/ci${String(jobs)}.yml`),
          CI(jobs),
        );
      await git(w, "add", ".");
      await git(w, "commit", "-qm", "ci");
      const pushed = await push(w, system.remote(repo, a));
      eq(pushed.code, 0, pushed.stderr);
      const runs = async () =>
        arr(
          obj(await ok(a, "GET", `/repos/${repo}/actions/runs`)).workflow_runs,
        )
          .map((r) => obj(r))
          .toSorted((x, y) => num(y.id) - num(x.id));
      /** Dispatch the workflow of `jobs` jobs; its run once it has completed. */
      const run = async (jobs: number) => {
        const before = (await runs()).length;
        const r = await send(
          a.token,
          "POST",
          `/repos/${repo}/actions/workflows/ci${String(jobs)}.yml/dispatches`,
          { ref: "main" },
        );
        eq(r.status, 204, `dispatch: ${r.text}`);
        const after = await until(
          runs,
          (l) => l.length > before && l[0]?.status === "completed",
          120_000,
        );
        const last = must(after[0], "a run");
        eq(
          [after.length, last.status],
          [before + 1, "completed"],
          `the run of ${String(jobs)}`,
        );
        return last;
      };
      const minutes = async (want: number) => {
        const m = await until(
          async () => num(obj((await plan(a)).ci_minutes).used),
          (x) => x >= want,
        );
        eq(m, want, "minutes used");
      };
      eq((await run(8)).conclusion, "success", "eight jobs");
      await minutes(8);
      eq(await warnings(a), [["ci_minutes_warning", 80]], "at 8 of 10");
      eq((await notices(a, 1)).length, 1, "one notice at 80%");
      eq((await run(2)).conclusion, "success", "two more");
      await minutes(10);
      eq(await warnings(a), [["ci_minutes_warning", 100]], "at 10 of 10");
      eq((await notices(a, 2)).length, 2, "a second at 100%");
      eq((await run(1)).conclusion, "success", "at the limit, one still runs");
      await minutes(11);
      const refused = await run(1);
      eq(refused.conclusion, "failure", "past 110%");
      const jobs = arr(
        obj(
          await ok(
            a,
            "GET",
            `/repos/${repo}/actions/runs/${String(num(refused.id))}/jobs`,
          ),
        ).jobs,
      );
      eq(obj(jobs[0]).name, "Not started: CI minutes used up", "the job");
      // As GitHub says why a job never started: an annotation on it.
      const why = obj(
        arr(
          await ok(
            a,
            "GET",
            `/repos/${repo}/check-runs/${String(num(obj(jobs[0]).id))}/annotations`,
          ),
        )[0],
      );
      expect(
        /has used 11 CI minutes in \w+, past 11 \(the Free plan includes 10\), so new CI runs are refused until \w+ 1 \(UTC\)\. Upgrade to run sooner\./.test(
          str(why.message),
        ) && str(why.message).includes(PAGE),
        `why: ${str(why.message)}`,
      );
      await minutes(11);
      await setPlan(a.login, "paid");
      eq((await run(1)).conclusion, "success", "on a larger plan");
    },
  );
}

try {
  const system = await startSystem({
    tmp,
    port: await servePort(),
    token: randomBytes(16).toString("hex"),
    env: {
      GITHOST_PLANS: JSON.stringify(PLANS),
      GITHOST_RUNNER_ALLOW_UNISOLATED: "1",
      // run.ts's fake runner is in this environment; this host's jobs need serve's own.
      RUNNER_URL: "",
      RUNNER_SECRET: "",
    },
  });
  try {
    await main(system);
  } finally {
    await system.stop();
  }
} catch (e) {
  failures++;
  console.log(`FAIL setup: ${(e as Error).stack ?? String(e)}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures > 0 ? `${String(failures)} failed` : "all passed");
process.exit(failures > 0 ? 1 : 0);
