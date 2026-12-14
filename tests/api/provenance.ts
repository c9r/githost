// Provenance (docs/api/record.md "Provenance"; program projects/platform/notebooks/provenance.md): who
// pushed each commit (the authenticated principal, by id), for whom (its owner, by id), and why
// (sessions: Agent-Session trailers, `git push -o session=`, or the API). The design's nine
// invariants each have checks here, named "provenance <n>: …".
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { receiver } from "./hookserver.ts";
import type { Delivery } from "./hookserver.ts";
import { must, type Helpers, type Resp } from "./types.ts";

interface Session {
  url: string;
  via: string;
}
interface Provenance {
  pushed_by: { login: string; id: number; type: string; kind: string };
  on_behalf_of: { login: string; id: number };
  chain: unknown;
  sessions: Session[];
  origin?: string;
}
/** A pull request read on its own carries a summary of its commits' provenance. */
interface PullProvenance {
  sessions: Session[];
  truncated: boolean;
  agents: unknown;
}
interface Pull {
  number: number;
  provenance?: PullProvenance | undefined;
}
interface PullCommit {
  sha: string;
  provenance?: Provenance | undefined;
}
interface V3Commit {
  sha: string;
  commit: { author: { name: string } };
  provenance: Provenance;
}
interface ApiCommit {
  oid: string;
  provenance: Provenance;
}
interface Blame {
  ranges: { commit: string }[];
  commits: Record<string, { provenance: Provenance }>;
}
interface LogRow {
  new: string;
  agent_id: number;
  on_behalf_of: unknown;
  session: string;
  chain: unknown;
}
interface FeedEvent {
  type: string;
  new?: string;
  agent_id: number;
  on_behalf_of: unknown;
  session?: string;
  sessions: unknown;
}
/** The body of a "push" or "provenance" webhook. */
interface ProvenanceHook {
  after?: string;
  provenance?: unknown;
  pusher: { name: string };
  commits?: string[];
  action?: string;
  session?: string;
  sender?: { login: string };
}
/** Who a call is made as: a token (and a name, where a git remote is made). */
type Actor = { name: string; token: string };
const hook = (d: Delivery) => d.payload as ProvenanceHook | null;

export async function run(t: Helpers) {
  const expect: Helpers["expect"] = t.expect;
  const { check, eq, ok, call, git, sh, tmp, mk, bearer, remote, R } = t;
  const poll = async <T>(
    f: () => Promise<T>,
    okf: (v: T) => boolean,
    what: string,
  ) => {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (okf(v)) return v;
      if (Date.now() - t0 > 15_000)
        throw new Error(
          `${what}: not after 15 s: ${JSON.stringify(v).slice(0, 300)}`,
        );
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  // A person and the agent it owns (on_behalf_of), a second writer, a reader and an outsider.
  const ana = await ok<{ name: string; token: string; id: number }>(
    "POST",
    "/api/users",
    { body: { login: `pv-ana-${R}` } },
  );
  const botName = `pv-bot-${R}`;
  const made = await ok<{ id: number; login: string }>(
    "POST",
    "/api/v3/user/agents",
    { auth: bearer(ana), body: { login: botName } },
  );
  const botLogin = made.login;
  const minted = await ok<{ token: string }>(
    "POST",
    `/api/v3/users/${encodeURIComponent(botLogin)}/tokens`,
    {
      auth: bearer(ana),
      body: {
        name: "pv",
        permissions: {
          contents: "write",
          pull_requests: "write",
          metadata: "read",
        },
        repositories: [`acceptance/pv-${R}`],
        expires_at: null,
      },
    },
  );
  // Basic for an owned agent ignores the username (the token alone identifies it): the bare name serves the git URL.
  const bot = { name: botName, token: minted.token };
  const kai = await mk("pv-kai"); // writer, not the pusher
  const rdr = await mk("pv-rdr"); // reader
  const out = await mk("pv-out"); // outsider
  const adm = await mk("pv-adm", "user", true); // site admin
  const repo = `pv-${R}`;
  await ok("POST", "/api/repos", {
    body: {
      name: repo,
      writers: [botLogin, kai.name, ana.name],
      readers: [rdr.name],
    },
  });
  const V = `/api/v3/repos/acceptance/${repo}`;
  const A = `/api/repos/${repo}`;
  const as = (a: { token: string }) => ({ auth: bearer(a) });
  const S = (n: string) => `https://agents.example/session/${n}`;
  const work = join(tmp, "pv");
  await git(tmp, "init", "-q", "-b", "main", work);
  const commit = async (file: string, msg: string, extra: string[] = []) => {
    writeFileSync(join(work, file), `${file} ${Math.random()}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-q", ...extra, "-m", msg);
    return git(work, "rev-parse", "HEAD");
  };
  const push = (who: Actor, opts: string[], ...refs: string[]) =>
    sh(
      "git",
      ["push", ...opts.flatMap((o) => ["-o", o]), remote(repo, who), ...refs],
      work,
    );

  // Three commits, one per attach path; the first forges its author and claims a session.
  const cTrailer = await commit(
    "a.txt",
    `trailer\n\nAgent-Session: ${S("trailer")}\nAgent-Session: ftp://not-a-session`,
    ["--author", "rhea <rhea@githost>"],
  );
  const pushed = await push(bot, [], "main");
  const cPush = await commit("b.txt", "push option");
  const pushedOpt = await push(bot, [`session=${S("push")}`], "main");
  const cApi = await commit("c.txt", "api");
  const pushed2 = await push(bot, [], "main");

  await check(
    "provenance 3: an invalid trailer is ignored and counted in the push's response (sessions_ignored)",
    async () => {
      eq(pushed.code, 0, `push: ${pushed.stderr}`);
      expect(
        /remote: provenance: sessions_ignored=1/.test(pushed.stderr),
        `stderr: ${pushed.stderr}`,
      );
      eq(pushedOpt.code, 0, `push: ${pushedOpt.stderr}`);
      eq(pushed2.code, 0, `push: ${pushed2.stderr}`);
    },
  );

  await check(
    "provenance 1: pushed_by and on_behalf_of come from the principal by id; a forged author and a trailer set neither",
    async () => {
      const p = await ok<Provenance>(
        "GET",
        `${V}/provenance/${cTrailer}`,
        as(kai),
      );
      eq(
        p.pushed_by,
        { login: botLogin, id: made.id, type: "Bot", kind: "agent" },
        "pushed_by",
      );
      eq(p.on_behalf_of, { login: ana.name, id: ana.id }, "on_behalf_of");
      // V2: the agent's chain, its creator up to a person (here its person).
      eq(p.chain, [{ login: ana.name, id: ana.id, type: "User" }], "chain");
      eq(p.sessions, [{ url: S("trailer"), via: "trailer" }], "sessions");
      const c = await ok<V3Commit>("GET", `${V}/commits/${cTrailer}`, as(kai));
      eq(c.commit.author.name, "rhea", "the author stays a claim");
      eq(c.provenance.pushed_by.login, botLogin, "commit provenance");
    },
  );

  await check(
    "provenance 4: a reader reads but can't attach (403); an outsider gets 404 everywhere",
    async () => {
      eq(
        (await call("GET", `${V}/provenance/${cPush}`, as(rdr))).status,
        200,
        "reader reads",
      );
      eq(
        (
          await call("POST", `${V}/provenance/sessions`, {
            ...as(rdr),
            body: { commits: [cApi], session: S("x") },
          })
        ).status,
        403,
        "reader attach",
      );
      for (const [m, p, body] of [
        ["GET", `${V}/provenance/${cPush}`],
        ["GET", `${V}/commits/${cPush}`],
        ["GET", `${V}/commits`],
        ["GET", `${V}/blame/a.txt`],
        ["GET", `${A}/blame?path=a.txt`],
        ["GET", `${V}/pulls`],
        [
          "POST",
          `${V}/provenance/sessions`,
          { commits: [cApi], session: S("x") },
        ],
      ] as [string, string, unknown?][])
        eq(
          (await call(m, p, { ...as(out), body })).status,
          404,
          `outsider ${m} ${p}`,
        );
    },
  );

  await check(
    "provenance 4: a writer who isn't the pusher can't attach (403, naming the commit); nothing applied",
    async () => {
      const r = await call<{ commits: string[] }>(
        "POST",
        `${V}/provenance/sessions`,
        { ...as(kai), body: { commits: [cApi], session: S("kai") } },
      );
      eq(r.status, 403, r.text);
      eq(r.json.commits, [cApi], "named");
      eq(
        (await ok<Provenance>("GET", `${V}/provenance/${cApi}`, as(kai)))
          .sessions,
        [],
        "unchanged",
      );
    },
  );

  await check(
    "provenance 6: the API attaches a session; its pusher's owner may attach too, and an admin",
    async () => {
      const r = await call("POST", `${V}/provenance/sessions`, {
        ...as(ana),
        body: { commits: [cApi], session: S("api") },
      });
      eq(r.status, 201, r.text);
      eq(
        (await ok<Provenance>("GET", `${V}/provenance/${cApi}`, as(rdr)))
          .sessions,
        [{ url: S("api"), via: "api" }],
        "attached",
      );
    },
  );

  await check(
    "provenance 2: sessions are write-once: attaching again is 422 naming the commit, all or nothing",
    async () => {
      const before = await ok<Provenance>(
        "GET",
        `${V}/provenance/${cTrailer}`,
        as(kai),
      );
      const r = await call<{ commits: string[] }>(
        "POST",
        `${V}/provenance/sessions`,
        {
          ...as(adm),
          body: { commits: [cTrailer, cApi], session: S("again") },
        },
      );
      eq(r.status, 422, r.text);
      eq(r.json.commits, [cApi], "names the commit that has one");
      eq(
        await ok<Provenance>("GET", `${V}/provenance/${cTrailer}`, as(kai)),
        before,
        "the other commit is untouched (all or nothing)",
      );
    },
  );

  await check(
    "provenance 4: a repository admin attaches to another agent's commit",
    async () => {
      await commit("k.txt", "kai's");
      eq((await push(kai, [], "main")).code, 0, "kai pushes");
      const c = await git(work, "rev-parse", "HEAD");
      eq(
        (
          await call("POST", `${V}/provenance/sessions`, {
            ...as(bot),
            body: { commits: [c], session: S("bot-on-kai") },
          })
        ).status,
        403,
        "bot can't",
      );
      eq(
        (
          await call("POST", `${V}/provenance/sessions`, {
            ...as(adm),
            body: { commits: [c], session: S("admin") },
          })
        ).status,
        201,
        "admin can",
      );
      eq(
        (await ok<Provenance>("GET", `${V}/provenance/${c}`, as(rdr))).pushed_by
          .login,
        kai.name,
        "pusher unchanged",
      );
    },
  );

  await check(
    "provenance 2: re-pushing a commit with another -o session doesn't change its session",
    async () => {
      const r = await push(
        bot,
        [`session=${S("second")}`],
        `${cPush}:refs/heads/again`,
      );
      eq(r.code, 0, r.stderr);
      eq(
        (await ok<Provenance>("GET", `${V}/provenance/${cPush}`, as(kai)))
          .sessions,
        [{ url: S("push"), via: "push" }],
        "first push wins",
      );
    },
  );

  await check(
    "provenance 1+2: another writer's -o session can't land on a commit someone else pushed; its own pusher's can",
    async () => {
      // A (bot) pushes X with no session to a branch, then deletes it: X is here but unreachable,
      // so a later push of anything built on X carries X in its pack again.
      await git(work, "checkout", "-q", "-b", "x-base", "main");
      const x = await commit("x.txt", "x");
      eq((await push(bot, [], "x-base:x-a")).code, 0, "A pushes X");
      eq((await push(bot, [], ":x-a")).code, 0, "A deletes the branch");
      const y = await commit("y.txt", "y");
      const r = await push(kai, [`session=${S("evil")}`], "x-base:x-b");
      eq(r.code, 0, r.stderr);
      let px = await ok<Provenance>("GET", `${V}/provenance/${x}`, as(rdr));
      eq(
        [px.pushed_by.login, px.sessions],
        [botLogin, []],
        "X keeps A as pusher and no session",
      );
      eq(
        (await ok<Provenance>("GET", `${V}/provenance/${y}`, as(rdr))).sessions,
        [{ url: S("evil"), via: "push" }],
        "B's own commit Y has B's session",
      );
      // A re-pushes X with a new commit on top and -o session (X unreachable again once x-b
      // goes, so the pack carries it): its own pusher may set it.
      eq((await push(kai, [], ":x-b")).code, 0, "delete x-b");
      await git(work, "checkout", "-q", "-b", "x-again", x);
      await commit("z.txt", "z");
      eq(
        (await push(bot, [`session=${S("mine")}`], "x-again")).code,
        0,
        "A re-pushes X under Z",
      );
      px = await ok<Provenance>("GET", `${V}/provenance/${x}`, as(rdr));
      eq(
        px.sessions,
        [{ url: S("mine"), via: "push" }],
        "A's own re-push sets X's session",
      );
    },
  );
  await git(work, "checkout", "-q", "main");

  await check(
    "provenance 3: an invalid -o session refuses the whole push and no ref moves",
    async () => {
      const was = (
        await ok<{ commit: { sha: string } }>(
          "GET",
          `${V}/branches/main`,
          as(kai),
        )
      ).commit.sha;
      await commit("d.txt", "refused");
      const long = `https://agents.example/${"a".repeat(2049 - "https://agents.example/".length)}`;
      for (const bad of [
        "ftp://agents.example/s",
        "https://user:pw@agents.example/s",
        `https://agents.example/s?token=abc`,
        long,
      ]) {
        const r = await push(bot, [`session=${bad}`], "main");
        expect(r.code !== 0, `pushed with ${bad.slice(0, 60)}`);
        expect(/remote: session: /.test(r.stderr), `stderr: ${r.stderr}`);
      }
      eq(
        (
          await ok<{ commit: { sha: string } }>(
            "GET",
            `${V}/branches/main`,
            as(kai),
          )
        ).commit.sha,
        was,
        "main unmoved",
      );
      const ok2048 = `https://agents.example/${"a".repeat(2048 - "https://agents.example/".length)}`;
      const r = await push(bot, [`session=${ok2048}`], "main");
      eq(r.code, 0, `2048 bytes is accepted: ${r.stderr}`);
    },
  );

  await check(
    "provenance 6: every path shows on v3 and /api commits, and on v3 and /api blame",
    async () => {
      const list = await ok<V3Commit[]>(
        "GET",
        `${V}/commits?sha=main&per_page=10`,
        as(rdr),
      );
      const by = Object.fromEntries(
        list.map((c): [string, Provenance] => [c.sha, c.provenance]),
      );
      eq(
        must(by[cTrailer], "the trailer commit in the list").sessions,
        [{ url: S("trailer"), via: "trailer" }],
        "trailer",
      );
      eq(
        must(by[cPush], "the pushed commit in the list").sessions,
        [{ url: S("push"), via: "push" }],
        "push",
      );
      eq(
        must(by[cApi], "the api commit in the list").sessions,
        [{ url: S("api"), via: "api" }],
        "api",
      );
      const apiList = await ok<ApiCommit[]>(
        "GET",
        `${A}/commits?ref=main&limit=10`,
        as(rdr),
      );
      eq(
        apiList.find((c) => c.oid === cPush)!.provenance.sessions,
        [{ url: S("push"), via: "push" }],
        "/api commits",
      );
      const blamed: [
        file: string,
        commit: string,
        via: string,
        session: string,
      ][] = [
        ["a.txt", cTrailer, "trailer", "trailer"],
        ["b.txt", cPush, "push", "push"],
        ["c.txt", cApi, "api", "api"],
      ];
      for (const [f, c, via, s] of blamed) {
        const v3 = await ok<Blame>(
          "GET",
          `${V}/blame/${f}?ref=main&ranges=1-1`,
          as(rdr),
        );
        eq(
          must(v3.ranges[0], `${f}'s first v3 blame range`).commit,
          c,
          `${f} blamed`,
        );
        const v3c = must(v3.commits[c], `${f}'s commit in v3 blame`);
        eq(v3c.provenance.sessions, [{ url: S(s), via }], `v3 blame ${f}`);
        eq(v3c.provenance.pushed_by.id, made.id, "pusher id");
        const api = await ok<Blame>(
          "GET",
          `${A}/blame?ref=main&path=${f}`,
          as(rdr),
        );
        eq(
          must(api.commits[c], `${f}'s commit in /api blame`).provenance
            .sessions,
          [{ url: S(s), via }],
          `/api blame ${f}`,
        );
      }
    },
  );

  await check(
    "provenance 6: a pull request shows its commits' provenance and its own summary (sessions, agents)",
    async () => {
      await git(work, "checkout", "-q", "-b", "feat", "main");
      const c = await commit(
        "e.txt",
        `feat\n\nAgent-Session: ${S("feat-trailer")}`,
      );
      eq((await push(bot, [], "feat")).code, 0, "push feat");
      const n = (
        await ok<Pull>("POST", `${V}/pulls`, {
          ...as(bot),
          body: { title: "feat", head: "feat", base: "main" },
        })
      ).number;
      await commit("f.txt", "feat 2");
      eq(
        (await push(bot, [`session=${S("feat-push")}`], "feat")).code,
        0,
        "push feat 2",
      );
      const commits = await ok<PullCommit[]>(
        "GET",
        `${V}/pulls/${n}/commits`,
        as(rdr),
      );
      const pc = commits.find((x) => x.sha === c);
      expect(
        pc?.provenance !== undefined,
        `pull commits: ${JSON.stringify(commits).slice(0, 400)}`,
      );
      eq(
        pc.provenance.sessions,
        [{ url: S("feat-trailer"), via: "trailer" }],
        "pull commits",
      );
      const apc = (
        await ok<PullCommit[]>("GET", `${A}/pulls/${n}/commits`, as(rdr))
      ).find((x) => x.sha === c);
      eq(apc?.provenance?.pushed_by.login, botLogin, "/api pull commits");
      const pull = await ok<Pull>("GET", `${V}/pulls/${n}`, as(rdr));
      expect(
        pull.provenance !== undefined,
        `pull: ${Object.keys(pull).join(",")}`,
      );
      eq(
        pull.provenance.sessions.map((s) => [s.url, s.via]),
        [[S("feat-push"), "push"]],
        "summary sessions (pushes since it opened)",
      );
      eq(
        pull.provenance.agents,
        [
          {
            login: botLogin,
            id: made.id,
            on_behalf_of: { login: ana.name, id: ana.id },
          },
        ],
        "summary agents",
      );
      const listed = await ok<Pull[]>("GET", `${V}/pulls?state=open`, as(rdr));
      eq(
        listed.find((p) => p.number === n)!.provenance,
        undefined,
        "not in lists (single-pull reads only)",
      );
      // An API attachment to the pull's head commit joins its summary.
      const head = await git(work, "rev-parse", "HEAD");
      eq(
        (
          await call("POST", `${V}/provenance/sessions`, {
            ...as(bot),
            body: { commits: [head], session: S("feat-api") },
          })
        ).status,
        422,
        "the head has the push's session already",
      );
      await commit("g.txt", "feat 3");
      eq((await push(bot, [], "feat")).code, 0, "push feat 3");
      const g = await git(work, "rev-parse", "HEAD");
      eq(
        (
          await call("POST", `${V}/provenance/sessions`, {
            ...as(bot),
            body: { commits: [g], session: S("feat-api") },
          })
        ).status,
        201,
        "attach to the head",
      );
      const after = await ok<Pull>("GET", `${V}/pulls/${n}`, as(rdr));
      eq(
        after.provenance!.sessions.map((s) => [s.url, s.via]),
        [
          [S("feat-push"), "push"],
          [S("feat-api"), "api"],
        ],
        "summary has the API session",
      );
      await git(work, "checkout", "-q", "main");
    },
  );

  await check(
    "provenance 7: a push reports at most 20 distinct trailer sessions to a pull, then truncated",
    async () => {
      await git(work, "checkout", "-q", "-b", "many", "main");
      await commit("m.txt", "many");
      eq((await push(bot, [], "many")).code, 0, "push many");
      const n = (
        await ok<Pull>("POST", `${V}/pulls`, {
          ...as(bot),
          body: { title: "many", head: "many", base: "main" },
        })
      ).number;
      for (let i = 0; i < 20; i++)
        await commit(
          `m${i}.txt`,
          `m${i}\n\nAgent-Session: ${S(`m${String(i).padStart(2, "0")}`)}`,
        );
      eq((await push(bot, [], "many")).code, 0, "push 20");
      let p = await ok<Pull>("GET", `${V}/pulls/${n}`, as(rdr));
      eq(
        [p.provenance!.sessions.length, p.provenance!.truncated],
        [20, false],
        "20: all, not truncated",
      );
      await commit("m20.txt", `m20\n\nAgent-Session: ${S("m20")}`);
      eq((await push(bot, [], "many")).code, 0, "push 21st");
      p = await ok<Pull>("GET", `${V}/pulls/${n}`, as(rdr));
      eq(
        [p.provenance!.sessions.length, p.provenance!.truncated],
        [20, true],
        "21: 20 kept, truncated",
      );
      await git(work, "checkout", "-q", "main");
    },
  );

  await check(
    "provenance 7: attach takes at most 100 commits (101 is 422) and only valid URLs",
    async () => {
      const c = await git(work, "rev-parse", "main");
      const r = await call("POST", `${V}/provenance/sessions`, {
        ...as(bot),
        body: { commits: Array(101).fill(c), session: S("x") },
      });
      eq(r.status, 422, r.text);
      for (const bad of [
        "javascript:alert(1)",
        "https://a:b@agents.example/",
        `https://agents.example/s#access_token=x`,
      ])
        eq(
          (
            await call("POST", `${V}/provenance/sessions`, {
              ...as(bot),
              body: { commits: [c], session: bad },
            })
          ).status,
          422,
          bad,
        );
    },
  );

  await check(
    "provenance 8: the acceptance log keeps exactly agent, ref, old, new",
    async () => {
      const log = await ok<object[]>("GET", `/acceptance/repos/${repo}/log`);
      expect(log.length > 0, "entries");
      for (const e of log)
        eq(Object.keys(e), ["agent", "ref", "old", "new"], "keys");
    },
  );

  await check(
    "provenance: audits: attach ≤4, provenance/{sha} ≤5 subrequests",
    async () => {
      const c = await git(work, "rev-parse", "main");
      const cost = (r: Resp) => Number(r.headers.get("x-githost-subrequests"));
      const g = await call("GET", `${V}/provenance/${c}`, as(rdr));
      expect(cost(g) <= 5, `GET provenance: ${cost(g)}`);
      const p = await call("POST", `${V}/provenance/sessions`, {
        ...as(kai),
        body: { commits: [c], session: S("cost") },
      });
      expect(cost(p) <= 4, `POST attach: ${cost(p)} (${p.status})`);
    },
  );

  // ---- landing 2: events, feed, webhooks, and server rewrites ----
  const hooks = await receiver("pv-secret");
  await ok("POST", `${V}/hooks`, {
    body: {
      name: "web",
      events: ["push", "provenance"],
      config: { url: hooks.url, content_type: "json", secret: "pv-secret" },
    },
  });
  const sync = async () => {
    await git(
      work,
      "fetch",
      "-q",
      remote(repo, bot),
      "+refs/heads/*:refs/remotes/o/*",
    );
    await git(work, "checkout", "-q", "-B", "main", "o/main");
  };
  await sync();

  await check(
    "provenance 6: the push event and its webhook carry provenance (pusher, owner, option, trailers); so do the feed and the log",
    async () => {
      await commit("h1.txt", `h1\n\nAgent-Session: ${S("hook-trailer")}`);
      eq(
        (await push(bot, [`session=${S("hook-push")}`], "main")).code,
        0,
        "push",
      );
      const after = await git(work, "rev-parse", "HEAD");
      const d = await hooks.next(
        (x) => x.event === "push" && hook(x)?.after === after,
        "push webhook",
      );
      eq(
        hook(d)!.provenance,
        {
          pushed_by: {
            login: botLogin,
            id: made.id,
            type: "Bot",
            kind: "agent",
          },
          on_behalf_of: { login: ana.name, id: ana.id },
          chain: [{ login: ana.name, id: ana.id, type: "User" }],
          session: S("hook-push"),
          sessions: [S("hook-trailer")],
          sessions_truncated: false,
        },
        "webhook provenance",
      );
      eq(hook(d)!.pusher.name, botLogin, "GitHub's pusher unchanged");
      const log = await ok<LogRow[]>("GET", `${A}/log?limit=5`, as(rdr));
      const row = log.find((r) => r.new === after)!;
      eq(
        [row.agent_id, row.on_behalf_of, row.session, row.chain],
        [
          made.id,
          { login: ana.name, id: ana.id },
          S("hook-push"),
          [{ login: ana.name, id: ana.id, type: "User" }],
        ],
        "/api log row",
      );
      const feed = await poll(
        () =>
          ok<{ events: FeedEvent[] }>("GET", `${A}/events?limit=50`, as(rdr)),
        (f) =>
          f.events.some((e) => e.type === "ref.updated" && e.new === after),
        "feed",
      );
      const e = feed.events.find(
        (e) => e.type === "ref.updated" && e.new === after,
      )!;
      eq(
        [e.agent_id, e.on_behalf_of, e.session, e.sessions],
        [
          made.id,
          { login: ana.name, id: ana.id },
          S("hook-push"),
          [S("hook-trailer")],
        ],
        "feed row",
      );
      // The acceptance log is still exactly the four fields.
      for (const x of await ok<object[]>(
        "GET",
        `/acceptance/repos/${repo}/log`,
      ))
        eq(Object.keys(x), ["agent", "ref", "old", "new"], "acceptance keys");
    },
  );

  await check(
    "provenance 6: an API attachment is its own provenance event, in the feed and to webhooks",
    async () => {
      await commit("h2.txt", "h2");
      eq((await push(bot, [], "main")).code, 0, "push");
      const c = await git(work, "rev-parse", "HEAD");
      eq(
        (
          await call("POST", `${V}/provenance/sessions`, {
            ...as(bot),
            body: { commits: [c], session: S("hook-api") },
          })
        ).status,
        201,
        "attach",
      );
      const d = await hooks.next(
        (x) => x.event === "provenance" && hook(x)?.commits?.[0] === c,
        "provenance webhook",
      );
      eq(
        [hook(d)!.action, hook(d)!.session, hook(d)!.sender?.login],
        ["session_attached", S("hook-api"), botLogin],
        "payload",
      );
      await poll(
        () =>
          ok<{ events: FeedEvent[] }>("GET", `${A}/events?limit=50`, as(rdr)),
        (f) =>
          f.events.some(
            (e) => e.type === "provenance" && e.session === S("hook-api"),
          ),
        "feed",
      );
    },
  );

  // Branches for the rewrites, all from today's main.
  const base = await git(work, "rev-parse", "HEAD");
  const branchOff = async (name: string, files: [string, string][]) => {
    await git(work, "checkout", "-q", "-B", name, base);
    const out: string[] = [];
    for (const [f, msg] of files) out.push(await commit(f, msg));
    return out;
  };
  const [sq1] = await branchOff("sq", [
    ["sq1.txt", `sq1\n\nAgent-Session: ${S("sq-trailer")}`],
    ["sq2.txt", "sq2"],
  ]);
  eq((await push(bot, [], "sq")).code, 0, "push sq");
  const sqN = (
    await ok<Pull>("POST", `${V}/pulls`, {
      ...as(bot),
      body: { title: "squash me", head: "sq", base: "main" },
    })
  ).number;
  await commit("sq3.txt", "sq3");
  eq((await push(bot, [`session=${S("sq-push")}`], "sq")).code, 0, "push sq3");
  const [rb1, rb2] = await branchOff("rb", [
    ["rb1.txt", "rb1"],
    ["rb2.txt", `rb2\n\nAgent-Session: ${S("rb-trailer")}`],
  ]);
  eq((await push(bot, [`session=${S("rb-push")}`], "rb")).code, 0, "push rb");
  const rbN = (
    await ok<Pull>("POST", `${V}/pulls`, {
      ...as(bot),
      body: { title: "rebase me", head: "rb", base: "main" },
    })
  ).number;
  const [mc1] = await branchOff("mc", [["mc.txt", "mc line\n"]]);
  eq((await push(bot, [`session=${S("mc-push")}`], "mc")).code, 0, "push mc");
  const mcN = (
    await ok<Pull>("POST", `${V}/pulls`, {
      ...as(bot),
      body: { title: "merge me", head: "mc", base: "main" },
    })
  ).number;
  await git(work, "checkout", "-q", "main");

  await check(
    "provenance 5: a squash commit carries the sessions as its own Agent-Session trailers, visible to plain git log",
    async () => {
      const m = await call<{ sha: string }>("PUT", `${V}/pulls/${sqN}/merge`, {
        ...as(kai),
        body: { merge_method: "squash" },
      });
      eq(m.status, 200, m.text);
      await sync();
      const msg = await git(work, "log", "-1", "--format=%B", m.json.sha);
      for (const u of [S("sq-trailer"), S("sq-push")])
        expect(msg.includes(`Agent-Session: ${u}`), `trailer ${u} in: ${msg}`);
      const p = await ok<Provenance>(
        "GET",
        `${V}/provenance/${m.json.sha}`,
        as(rdr),
      );
      eq(p.pushed_by.login, kai.name, "the merger pushed it");
      eq(
        p.sessions.map((s) => s.via),
        p.sessions.map(() => "squash"),
        "via squash",
      );
      eq(
        new Set(p.sessions.map((s) => s.url)),
        new Set([S("sq-trailer"), S("sq-push")]),
        "sessions",
      );
      expect(sq1 !== undefined, "kept");
    },
  );

  await check(
    "provenance 5: a rebase merge's commits carry their originals' sessions, with origin",
    async () => {
      const m = await call<{ sha: string }>("PUT", `${V}/pulls/${rbN}/merge`, {
        ...as(kai),
        body: { merge_method: "rebase" },
      });
      eq(m.status, 200, m.text);
      await sync();
      const [n2, n1] = (
        await git(work, "log", "-2", "--format=%H", m.json.sha)
      ).split("\n");
      expect(n1 !== rb1 && n2 !== rb2, "rewritten");
      const p1 = await ok<Provenance>("GET", `${V}/provenance/${n1}`, as(rdr));
      eq(
        [p1.origin, p1.sessions, p1.pushed_by.login],
        [rb1, [{ url: S("rb-push"), via: "rebase" }], kai.name],
        "first",
      );
      const p2 = await ok<Provenance>("GET", `${V}/provenance/${n2}`, as(rdr));
      eq(
        [p2.origin, p2.sessions],
        [
          rb2,
          [
            { url: S("rb-trailer"), via: "trailer" },
            { url: S("rb-push"), via: "rebase" },
          ],
        ],
        "second (its trailer survives too)",
      );
    },
  );

  await check(
    "provenance 5: after a merge commit, blame still reaches the original commit and its session",
    async () => {
      const m = await call<{ sha: string }>("PUT", `${V}/pulls/${mcN}/merge`, {
        ...as(kai),
        body: { merge_method: "merge" },
      });
      eq(m.status, 200, m.text);
      const b = await ok<Blame>("GET", `${V}/blame/mc.txt?ref=main`, as(rdr));
      eq(
        must(b.ranges[0], "mc.txt's first blame range").commit,
        mc1,
        "blamed on the original",
      );
      eq(
        must(
          b.commits[must(mc1, "mc's commit")],
          "the original commit in blame",
        ).provenance.sessions,
        [{ url: S("mc-push"), via: "push" }],
        "its session",
      );
    },
  );

  await check(
    "provenance 5: a local rebase and force push keeps trailer sessions",
    async () => {
      await sync();
      await git(work, "checkout", "-q", "-B", "lr", base);
      const old = await commit(
        "lr.txt",
        `lr\n\nAgent-Session: ${S("lr-trailer")}`,
      );
      eq(
        (await push(bot, [`session=${S("lr-push")}`], "lr")).code,
        0,
        "push lr",
      );
      await git(work, "rebase", "-q", "main");
      const neu = await git(work, "rev-parse", "HEAD");
      expect(neu !== old, "rebased");
      eq((await push(bot, [], "+lr")).code, 0, "force push");
      const p = await ok<Provenance>("GET", `${V}/provenance/${neu}`, as(rdr));
      eq(
        p.sessions,
        [{ url: S("lr-trailer"), via: "trailer" }],
        "the trailer follows; the option doesn't (docs say so)",
      );
      await git(work, "checkout", "-q", "main");
    },
  );

  await check(
    "push limits: a push of more than 3 tags says on its remote: lines that they got no events",
    async () => {
      for (const t of ["t1", "t2", "t3", "t4"]) await git(work, "tag", t);
      const four = await push(bot, [], "t1", "t2", "t3", "t4");
      eq(four.code, 0, `push: ${four.stderr}`);
      expect(
        /remote: githost: 4 tags in this push got no events/.test(four.stderr),
        `stderr: ${four.stderr}`,
      );
      for (const t of ["t5", "t6"]) await git(work, "tag", t);
      const two = await push(bot, [], "t5", "t6");
      eq(two.code, 0, `push: ${two.stderr}`);
      expect(!/got no events/.test(two.stderr), `stderr: ${two.stderr}`);
    },
  );
  await hooks.close();
}
