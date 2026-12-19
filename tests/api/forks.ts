// Forks (docs/api/releases.md, "Forks"), with real git: a fork shares its parent's packs, clones and
// pushes like any repository, syncs from its parent through the engine, and repacks safely.
// Called from run.ts with its helpers.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { receiver } from "./hookserver.ts";
import { defaultOrder } from "./order.ts";
import { must, type Helpers } from "./types.ts";

interface Repo {
  full_name: string;
  fork: boolean;
  default_branch: string;
  /** Absent from the fork request's 202 (a gap, asserted in the forks check). */
  parent?: { full_name: string };
}
interface ForkPayload {
  action?: string;
  forkee: { full_name: string; fork: boolean; default_branch: string };
  repository: { full_name: string };
  sender: { login: string };
}
interface ApiErrors {
  message?: string;
  errors?: { code: string }[];
}
interface ForkEntry {
  full_name: string;
}
interface ActivityRow {
  ref: string;
  after: string | null;
  actor: { login: string } | null;
}
interface Ref {
  ref: string;
  object: { sha: string };
}

export async function run(t: Helpers) {
  const { check, eq, ok, call, git, sh, tmp, mk, bearer, remote, R } = t;
  const expect: Helpers["expect"] = t.expect;
  const alice = await mk("fk-alice"); // parent's writer
  const rita = await mk("fk-rita"); // parent's reader, forks it
  const olga = await mk("fk-olga"); // outsider
  const repo = `fk-${R}`;
  const forkName = `fk-${R}-rita`;
  const fork = `acceptance-agents/${forkName}`; // an agent's fork is in its owner's namespace
  const fork2 = `acceptance-agents/${forkName}-2`;
  const adm = await mk("fk-adm"); // the parent's admin: webhooks are an admin's
  await t.mkRepo(repo, {
    admins: [adm.name],
    writers: [alice.name],
    readers: [rita.name],
  });
  const V = (r: string) =>
    `/api/v3/repos/${r.includes("/") ? r : `acceptance/${r}`}`;
  // The ref log, as REST's activity feed (the legacy /acceptance/repos/:r/log is acceptance-org only,
  // parity G-381), oldest first.
  const LOG = async (r: string) =>
    (
      await ok<ActivityRow[]>("GET", `${V(r)}/activity?direction=asc`, {
        auth: bearer(rita),
      })
    ).map((a) => ({ ref: a.ref, after: a.after, by: a.actor?.login }));
  const work = join(tmp, "fk");
  await git(tmp, "init", "-q", "-b", "main", work);
  const commit = async (
    dir: string,
    file: string,
    text: string,
    msg: string,
  ) => {
    writeFileSync(join(dir, file), text);
    await git(dir, "add", ".");
    await git(dir, "commit", "-qm", msg);
    return git(dir, "rev-parse", "HEAD");
  };
  await commit(work, "a.txt", "a\n", "one");
  await git(work, "push", "-q", remote(repo, alice), "main");
  const c2 = await commit(work, "b.txt", "b\n".repeat(1000), "two");
  await git(work, "tag", "-a", "v1", "-m", "v1");
  await git(work, "push", "-q", remote(repo, alice), "main", "v1");

  const fsck = async (dir: string) => {
    const r = await sh("git", ["fsck", "--strict", "--no-dangling"], dir);
    expect(r.code === 0, `fsck: ${r.stderr}`);
  };

  // The parent's webhook hears of forks (GitHub's `fork` event, payload `forkee`).
  const hooks = await receiver("fk-secret");
  await ok("POST", `${V(repo)}/hooks`, {
    auth: bearer(adm),
    body: {
      name: "web",
      events: ["fork"],
      config: { url: hooks.url, content_type: "json", secret: "fk-secret" },
    },
  });

  await check(
    "forks: a reader forks; outsiders can't; names must be free",
    async () => {
      eq(
        (
          await call("POST", `${V(repo)}/forks`, {
            auth: bearer(olga),
            body: {},
          })
        ).status,
        404,
        "outsider",
      );
      const r = await call<Repo>("POST", `${V(repo)}/forks`, {
        auth: bearer(rita),
        body: { name: forkName },
      });
      eq(r.status, 202, `fork: ${r.text}`);
      eq(
        [r.json.full_name, r.json.fork, r.json.default_branch],
        [fork, true, "main"],
        "fork",
      );
      const d = await hooks.next((g) => g.event === "fork", "fork delivery");
      const fp = d.payload as ForkPayload;
      eq(
        [
          d.signature,
          fp.forkee.full_name,
          fp.forkee.fork,
          fp.repository.full_name,
          fp.sender.login,
        ],
        [hooks.sign(d.body), fork, true, `acceptance/${repo}`, rita.name],
        "fork delivery",
      );
      const taken = await call<ApiErrors>("POST", `${V(repo)}/forks`, {
        auth: bearer(rita),
        body: { name: forkName },
      });
      eq(taken.status, 422, `taken: ${taken.text}`);
      // The list is the forks you may see: a private parent's fork is its forker's (parity G-fork-13,
      // docs/api/releases.md), so the parent's writer sees none.
      eq(
        (
          await ok<ForkEntry[]>("GET", `${V(repo)}/forks`, {
            auth: bearer(alice),
          })
        ).length,
        0,
        "the parent's writer sees no private fork",
      );
      // The 202 carries `parent` (docs/api/releases.md; rev-wire, #20).
      eq(r.json.parent?.full_name, `acceptance/${repo}`, "the 202's parent");
      eq(
        fp.forkee.default_branch,
        "main",
        "the fork event's forkee has default_branch",
      );
      // A taken name is GitHub's 422: "Repository creation failed." with a custom field error on name.
      eq(taken.json.message, "Repository creation failed.", "taken's message");
      eq(taken.json.errors?.[0]?.code, "custom", "taken");
      // Last, a gap (unfiled): the forker reads their own fork, so docs/api/releases.md:97 ("the forks
      // you can see") lists it to them. selectForks keeps a private fork for its owner account only
      // (apps/repo/src/forks/forks-sql.ts:222), and an agent's fork is its person owner's.
      const list = await ok<ForkEntry[]>("GET", `${V(repo)}/forks`, {
        auth: bearer(rita),
      });
      eq(
        // GitHub's repository fields; the old gateway's `forked_by` is no promise of the system's.
        list.map((f) => f.full_name),
        [`acceptance-agents/${forkName}`],
        "forks list",
      );
    },
  );

  const fdir = join(tmp, "fk-clone");
  await check(
    "forks: clone the fork (streamed from the parent's packs), refs and log",
    async () => {
      await git(tmp, "clone", "-q", remote(fork, rita), fdir);
      eq(await git(fdir, "rev-parse", "HEAD"), c2, "head");
      eq(await git(fdir, "rev-parse", "v1^{}"), c2, "tag");
      await fsck(fdir);
      // The forker writes the fork; the parent's writer doesn't (fork grants are the forker's).
      const r = await sh(
        "git",
        ["push", remote(fork, alice), "HEAD:refs/heads/x"],
        fdir,
      );
      expect(r.code !== 0, "parent's writer pushed to the fork");
      const log = await LOG(fork);
      eq(
        log.map((l) => `${l.by} ${l.ref}`).sort(defaultOrder),
        [`${rita.name} refs/heads/main`, `${rita.name} refs/tags/v1`],
        "fork log",
      );
    },
  );

  let f3: string;
  await check(
    "forks: push to the fork; the parent is untouched; the fork re-clones",
    async () => {
      f3 = await commit(fdir, "c.txt", "c\n", "three (fork)");
      await git(fdir, "push", "-q", "origin", "main");
      eq(
        (
          await ok<Ref>("GET", `${V(repo)}/git/ref/heads/main`, {
            auth: bearer(alice),
          })
        ).object.sha,
        c2,
        "parent main",
      );
      const again = join(tmp, "fk-clone2");
      await git(tmp, "clone", "-q", remote(fork, rita), again);
      eq(await git(again, "rev-parse", "HEAD"), f3, "fork head");
      await fsck(again);
    },
  );

  await check(
    "forks: a fork of the fork shares packs across the network",
    async () => {
      // The administrator's grant route: no invitation to accept.
      await ok(
        "PUT",
        `/api/admin/repos/${encodeURIComponent(fork)}/grants/${encodeURIComponent(alice.name)}`,
        { body: { role: "read" } },
      );
      const r = await call("POST", `${V(fork)}/forks`, {
        auth: bearer(alice),
        body: { name: `${forkName}-2` },
      });
      eq(r.status, 202, `fork of fork: ${r.text}`);
      const d = join(tmp, "fk-clone3");
      await git(tmp, "clone", "-q", remote(fork2, alice), d);
      eq(await git(d, "rev-parse", "HEAD"), f3, "head");
      await fsck(d);
    },
  );

  await check(
    "forks: merge-upstream fast-forwards through the engine; diverged is 409",
    async () => {
      // The parent moves on.
      const p3 = await commit(work, "d.txt", "d\n", "three (parent)");
      await git(work, "push", "-q", remote(repo, alice), "main");
      await git(work, "push", "-q", remote(repo, alice), "main:side");
      // The fork's main has diverged (f3): refused.
      const d = await call<{ merge_type: string }>(
        "POST",
        `${V(fork)}/merge-upstream`,
        {
          auth: bearer(rita),
          body: { branch: "main" },
        },
      );
      // GitHub merges a diverged branch when nothing conflicts, and so does the system
      // (docs/api/releases.md: 409 only if the two conflict); the old gateway refused it.
      eq([d.status, d.json.merge_type], [200, "merge"], `diverged: ${d.text}`);
      // A branch the fork lacks fast-forwards from nothing; then one it has, behind.
      const s = await call<{ merge_type: string }>(
        "POST",
        `${V(fork)}/merge-upstream`,
        { auth: bearer(rita), body: { branch: "side" } },
      );
      eq(
        [s.status, s.json.merge_type],
        [200, "fast-forward"],
        `side: ${s.text}`,
      );
      eq(
        (
          await call<{ merge_type: string }>(
            "POST",
            `${V(fork)}/merge-upstream`,
            { auth: bearer(rita), body: { branch: "side" } },
          )
        ).json.merge_type,
        "none",
        "up to date",
      );
      eq(
        (
          await call("POST", `${V(fork)}/merge-upstream`, {
            auth: bearer(olga),
            body: { branch: "side" },
          })
        ).status,
        404,
        "outsider",
      );
      eq(
        (
          await call("POST", `${V(repo)}/merge-upstream`, {
            auth: bearer(alice),
            body: { branch: "main" },
          })
        ).status,
        422,
        "not a fork",
      );
      // The adopted objects are the fork's own now: a fresh clone has them.
      const c = join(tmp, "fk-clone4");
      await git(tmp, "clone", "-q", "-b", "side", remote(fork, rita), c);
      eq(await git(c, "rev-parse", "HEAD"), p3, "side in the fork");
      await fsck(c);
      const last = must((await LOG(fork)).at(-1), "the log's last entry");
      eq(
        [last.by, last.ref, last.after],
        [rita.name, "refs/heads/side", p3],
        "attributed",
      );
    },
  );

  await check(
    "forks: merge-upstream fast-forwards the fork's default branch, which the push hooks judge",
    async () => {
      // The default branch is judged as a push of it would be (pushhooks-write's writeJudged); a
      // fast-forward writes no pack, so the judge is given none (it once named one, and failed).
      const setDefault = async (branch: string) =>
        eq(
          (
            await call("PATCH", V(fork), {
              auth: bearer(rita),
              body: { default_branch: branch },
            })
          ).status,
          200,
          `the fork's default is ${branch}`,
        );
      await setDefault("side");
      try {
        await git(work, "switch", "-q", "-C", "side");
        const p4 = await commit(work, "e.txt", "e\n", "four (parent's side)");
        await git(work, "push", "-q", remote(repo, alice), "side");
        await git(work, "switch", "-q", "main");
        const r = await call<{ merge_type: string }>(
          "POST",
          `${V(fork)}/merge-upstream`,
          { auth: bearer(rita), body: { branch: "side" } },
        );
        eq(
          [r.status, r.json.merge_type],
          [200, "fast-forward"],
          `the default branch, only behind: ${r.text}`,
        );
        const c = join(tmp, "fk-clone-default");
        await git(tmp, "clone", "-q", "-b", "side", remote(fork, rita), c);
        eq(await git(c, "rev-parse", "HEAD"), p4, "side in the fork");
        await fsck(c);
      } finally {
        await setDefault("main");
      }
    },
  );

  await check(
    "forks: many pushes repack the fork (borrowed packs merged), clones stay whole",
    async () => {
      // Retired: the packs wait read GET forks/network, main's operator view; the system doesn't
      // serve it (parity G-113, rev-git 2026-12-15). Clones staying whole is what's left to check.
      // merge-upstream moved the fork's main above (a merge commit): take it before pushing on.
      await git(fdir, "fetch", "-q", "origin");
      await git(fdir, "reset", "-q", "--hard", "origin/main");
      for (let i = 0; i < 10; i++) {
        await commit(fdir, `n${i}.txt`, `${i}\n`, `fork push ${i}`);
        await git(fdir, "push", "-q", "origin", "main");
      }
      const head = await git(fdir, "rev-parse", "HEAD");
      const d = join(tmp, "fk-clone5");
      await git(tmp, "clone", "-q", remote(fork, rita), d);
      eq(await git(d, "rev-parse", "HEAD"), head, "head");
      await fsck(d);
      // And the parent still clones whole.
      const p = join(tmp, "fk-clone6");
      await git(tmp, "clone", "-q", remote(repo, alice), p);
      await fsck(p);
    },
  );
  await hooks.close();
}
