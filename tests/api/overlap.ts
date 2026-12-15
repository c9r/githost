// Overlap and watches (V3; apps/gateway/src/overlap/store.ts, docs/api/record.md "Overlaps"), end to end
// through real git pushes on a real serve: two agents change one file on two branches; the second
// push prints the overlap (`remote:` lines naming who, which branch, which pull request, how long
// ago); both agents get collab.overlap in their notifications (reason subscribed); GET …/overlaps
// and the pull request page show it; merging the pull request removes its rows; a change to
// AGENTS.md on the default branch reaches the agents with open work; a pull request into a branch
// other than main is measured against that base. The push makes at
// most one more subrequest, for every name its lines give.
import { createHash } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { defaultOrder } from "./order.ts";
import type { Helpers } from "./types.ts";

interface Account {
  name: string;
  token: string;
}
interface Invited {
  /** Only when they must accept one (they can't be added at once). */
  invitation?: { id: number } | undefined;
}
interface Pull {
  number: number;
}
interface Hit {
  path: string;
  branch: string | null;
  ref: string;
  pull_request?: { number: number } | null;
  agent: { login: string };
  on_behalf_of?: { login: string } | null;
  pushed_at: unknown;
}
interface Thread {
  reason: string;
  repository?: { full_name: string };
  subject: { url?: string; title: string };
}
interface FeedEvent {
  type: string;
  ref?: string;
  other_ref?: string;
  notify: { participants: { login: string }[] };
}
interface Feed {
  events: FeedEvent[];
}
interface Page {
  overlaps: {
    status: number;
    body: { branch: string; agent: { login: string }; paths: string[] }[];
  };
}

export async function overlap(t: Helpers) {
  const { check, ok, call, git, sh, eq, bearer, remote, mk, tmp, R: base } = t;
  const expect: Helpers["expect"] = t.expect;
  const R = `ov-${base}`;
  const poll = async <T>(
    f: () => Promise<T>,
    okf: (v: T) => boolean,
    what: string,
    ms = 30_000,
  ): Promise<T> => {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (okf(v)) return v;
      if (Date.now() - t0 > ms)
        throw new Error(
          `${what}: not after ${ms / 1000} s: ${JSON.stringify(v).slice(0, 400)}`,
        );
      await new Promise((r) => setTimeout(r, 200));
    }
  };
  // Two agents (unowned), and a person with an agent of their own (the "(for …)" wording).
  const pia = await mk("ov-pia");
  const quin = await mk("ov-quin");
  const ana = await ok<Account>("POST", "/api/users", {
    body: { login: `ov-ana-${base}` },
  });
  const { login: botLogin } = await ok<{ login: string }>(
    "POST",
    "/api/v3/user/agents",
    { auth: bearer(ana), body: { login: `ov-bot-${base}` } },
  );
  const minted = await ok<{ token: string }>(
    "POST",
    `/api/v3/users/${encodeURIComponent(botLogin)}/tokens`,
    {
      auth: bearer(ana),
      body: {
        name: "ov",
        permissions: { contents: "write", metadata: "read" },
        repositories: [`acceptance/${R}`],
        expires_at: null,
      },
    },
  );
  // Basic for an owned agent ignores the username (the token alone identifies it): the bare name serves the git URL.
  const bot = { name: `ov-bot-${base}`, token: minted.token };
  // A second agent of ana's (the same-owner rule: both agents hear, ana doesn't).
  const { login: bot2Login } = await ok<{ login: string }>(
    "POST",
    "/api/v3/user/agents",
    { auth: bearer(ana), body: { login: `ov-bot2-${base}` } },
  );
  const minted2 = await ok<{ token: string }>(
    "POST",
    `/api/v3/users/${encodeURIComponent(bot2Login)}/tokens`,
    {
      auth: bearer(ana),
      body: {
        name: "ov2",
        permissions: { contents: "write", metadata: "read" },
        repositories: [`acceptance/${R}`],
        expires_at: null,
      },
    },
  );
  const bot2 = { name: `ov-bot2-${base}`, token: minted2.token };
  await ok("POST", "/api/repos", {
    body: {
      name: R,
      writers: [pia.name, quin.name, botLogin, bot2Login, ana.name],
      readers: [],
    },
  });
  const V = `/api/v3/repos/acceptance/${R}`;
  const as = (a: { token: string }) => ({ auth: bearer(a) });
  // A person who reads the repository, signed in to the web: the `remote:` link is a page they open.
  const reader = await ok<Account>("POST", "/api/users", {
    body: { login: `ov-rd-${base}` },
  });
  const inv = (
    await ok<Invited>("PUT", `/api/repos/${R}/grants/${reader.name}`, {
      body: { role: "read" },
    })
  ).invitation;
  if (inv !== undefined)
    await ok("PATCH", `/api/v3/user/repository_invitations/${inv.id}`, {
      auth: `Bearer ${reader.token}`,
    });
  const { session } = await ok<{ session: string }>("POST", "/api/session", {
    auth: null,
    body: { name: reader.name, token: reader.token },
  });
  /** The push output's link, opened verbatim as the reader: its page answers 200. */
  const opens = async (out: string, what: string) => {
    const url = /remote: .*?: (https?:\/\/\S+)/.exec(out)?.[1];
    expect(url !== undefined, `${what}: a link in ${out}`);
    const r = await fetch(url, {
      headers: { cookie: `githost_session=${session}` },
      redirect: "manual",
    });
    eq(r.status, 200, `${what}: GET ${url}`);
    return url;
  };

  const work = join(tmp, "ov");
  await git(tmp, "init", "-q", "-b", "main", work);
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "src/geo.ts"), "export const geo = 1;\n");
  writeFileSync(join(work, "AGENTS.md"), "# Rules\n");
  await git(work, "add", ".");
  await git(work, "commit", "-qm", "first");
  await git(work, "push", "-q", remote(R, pia), "main");
  const main0 = await git(work, "rev-parse", "HEAD");
  /** A branch from main0 that changes `files`, pushed by `who`: git's output. */
  const branch = async (name: string, who: Account, files: string[]) => {
    await git(work, "checkout", "-q", "-B", name, main0);
    for (const f of files)
      writeFileSync(join(work, f), `${name} ${f} ${Math.random()}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-qm", `${name}: change ${files.join(", ")}`);
    const r = await sh("git", ["push", remote(R, who), name], work);
    eq(r.code, 0, `push ${name}: ${r.stderr}`);
    return r.stderr;
  };
  const inbox = (a: { token: string }) =>
    ok<Thread[]>("GET", "/api/v3/notifications?all=true", as(a));
  /** `who`'s collab.overlap thread about its own branch (each side has its own, with its own ref). */
  const overlapThread = (own: string) => (l: Thread[]) =>
    l.find(
      (x) =>
        x.repository?.full_name === `acceptance/${R}` &&
        (x.subject.url ?? "").endsWith(`/overlaps?ref=${own}`),
    );

  // pia changes src/geo.ts on pia/fix and opens a pull request; quin changes it on quin/fix.
  const first = await branch("pia/fix", pia, ["src/geo.ts", "src/a.ts"]);
  const pr = await ok<Pull>("POST", `${V}/pulls`, {
    ...as(pia),
    body: { title: "Fix geo", head: "pia/fix", base: "main" },
  });
  // The index step runs from the Repo DO's alarm, after the push: wait until pia's paths are in.
  await poll(
    () => ok<Hit[]>("GET", `${V}/overlaps?path=src/geo.ts`, as(pia)),
    (l) => l.length === 1,
    "pia's paths indexed",
  );
  const second = await branch("quin/fix", quin, ["src/geo.ts", "src/b.ts"]);

  await check(
    "overlap: the first push prints none; the second prints who, which branch, which pull request, how long ago, and a link",
    async () => {
      expect(!/also changed/.test(first), `first push: ${first}`);
      const line = new RegExp(
        `remote: src/geo\\.ts is also changed by ${pia.name}( for \\S+)? on pia/fix, pushed (just now|\\d+ min ago)\\s*$`,
        "m",
      );
      expect(line.test(second), `second push's output: ${second}`);
      expect(
        new RegExp(
          `remote: See pull request #${pr.number}: http://\\S+/acceptance/${R}/pull/${pr.number}/files\\s*$`,
          "m",
        ).test(second),
        `link line: ${second}`,
      );
      await opens(second, "the pull request's files");
      expect(!/conflict/i.test(second), "informational: never 'conflict'");
    },
  );

  await check(
    "overlap: both agents get collab.overlap (reason subscribed), once",
    async () => {
      // Each in its own words: its subject names the other branch and links its own ref's overlaps.
      for (const [a, own, other] of [
        [pia, "pia/fix", "quin/fix"],
        [quin, "quin/fix", `pia/fix (pull request #${pr.number})`],
      ] as [Account, string, string][]) {
        const find = overlapThread(own);
        const th = find(
          await poll(
            () => inbox(a),
            (l) => find(l) !== undefined,
            `${a.name}'s collab.overlap`,
          ),
        );
        eq(th!.reason, "subscribed", `${a.name}'s reason`);
        expect(
          th!.subject.title.startsWith("src/geo.ts also changed by ") &&
            th!.subject.title.endsWith(` on ${other}`),
          `${a.name}'s title: ${th!.subject.title}`,
        );
      }
      // In the feed too, where people see it.
      const f = await poll(
        () =>
          ok<Feed>(
            "GET",
            `/api/repos/${R}/events?types=collab.overlap&limit=100`,
            as(pia),
          ),
        (r) => r.events.some((e) => e.type === "collab.overlap"),
        "collab.overlap in the feed",
      );
      const e = f.events.find((x) => x.type === "collab.overlap");
      expect(
        JSON.stringify(e).includes("src/geo.ts"),
        `feed row: ${JSON.stringify(e).slice(0, 300)}`,
      );
    },
  );

  await check(
    "overlap: GET …/overlaps by ref and by path, ≤ 50 rows, 1 Repo DO call; 422 without either",
    async () => {
      const byRef = await ok<Hit[]>(
        "GET",
        `${V}/overlaps?ref=quin/fix`,
        as(quin),
      );
      eq(
        byRef.map((h) => [
          h.path,
          h.branch,
          h.pull_request?.number ?? null,
          h.agent.login,
        ]),
        [["src/geo.ts", "pia/fix", pr.number, pia.name]],
        "quin/fix's overlaps",
      );
      expect(typeof byRef[0]?.pushed_at === "string", "pushed_at");
      const byPath = await ok<Hit[]>(
        "GET",
        `${V}/overlaps?path=src/geo.ts`,
        as(quin),
      );
      eq(
        byPath.map((h) => h.branch).sort(defaultOrder),
        ["pia/fix", "quin/fix"],
        "src/geo.ts's branches",
      );
      eq(
        (await call("GET", `${V}/overlaps`, as(quin))).status,
        422,
        "no ref, no path",
      );
      const r = await call("GET", `${V}/overlaps?path=src/geo.ts`, as(quin));
      const n = Number(r.headers.get("x-githost-subrequests"));
      expect(
        n > 0 && n <= 4,
        `GET …/overlaps: ${n} subrequests (authorize ≤ 3 + 1 Repo DO)`,
      );
    },
  );

  await check(
    'overlap: the pull request page bundle has "Other branches changing these files" from its one Repo DO read',
    async () => {
      const page = await ok<Page>(
        "GET",
        `${V}/pulls/${pr.number}/page`,
        as(pia),
      );
      eq(page.overlaps.status, 200, "overlaps part");
      eq(
        page.overlaps.body.map((o) => [o.branch, o.agent.login, o.paths]),
        [["quin/fix", quin.name, ["src/geo.ts"]]],
        "other work on this pull's files",
      );
    },
  );

  await check(
    "overlap: an agent working for a person is named with them; the push makes at most one more subrequest than one without overlap",
    async () => {
      await branch("bot/fix", bot, ["src/geo.ts"]);
      await poll(
        () => ok<Hit[]>("GET", `${V}/overlaps?path=src/geo.ts`, as(pia)),
        (l) => l.length === 3,
        "bot's paths indexed",
      );
      await git(work, "checkout", "-q", "quin/fix");
      writeFileSync(join(work, "src/geo.ts"), `quin again ${Math.random()}\n`);
      await git(work, "commit", "-qam", "again");
      const r = await sh("git", ["push", remote(R, quin), "quin/fix"], work);
      expect(
        new RegExp(
          `src/geo\\.ts is also changed by ${bot.name} for ${ana.name} on bot/fix, pushed`,
        ).test(r.stderr),
        `output: ${r.stderr}`,
      );
      expect(
        /remote: .*the newest is bot\/fix compared with main: \S+\/compare\?base=main&head=bot\/fix\s*$/m.test(
          r.stderr,
        ),
        `compare link: ${r.stderr}`,
      );
      await opens(
        r.stderr
          .split("\n")
          .filter((l) => /compare\?/.test(l))
          .join("\n"),
        "bot/fix compared with main",
      );
      // The same push as receive-pack requests made here (so the counter is seen): a new branch at
      // quin's tip (paths against main: overlaps) and one at main's (no paths), each an empty pack.
      const push = async (ref: string, oid: string) => {
        const pkt = (l: string) =>
          (l.length + 4).toString(16).padStart(4, "0") + l;
        const cmds =
          pkt(
            `${"0".repeat(40)} ${oid} ${ref}\0report-status side-band-64k\n`,
          ) + "0000";
        const head = Buffer.from([
          0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0,
        ]);
        const pack = Buffer.concat([
          head,
          createHash("sha1").update(head).digest(),
        ]);
        const res = await fetch(`${t.BASE}/${R}.git/git-receive-pack`, {
          method: "POST",
          headers: {
            authorization: `Basic ${Buffer.from(`${quin.name}:${quin.token}`).toString("base64")}`,
            "content-type": "application/x-git-receive-pack-request",
          },
          body: Buffer.concat([Buffer.from(cmds), pack]),
        });
        return {
          n: Number(res.headers.get("x-githost-subrequests")),
          text: Buffer.from(await res.arrayBuffer()).toString("latin1"),
        };
      };
      const quinTip = await git(work, "rev-parse", "HEAD");
      const withOverlap = await push("refs/heads/quin/copy", quinTip);
      const without = await push("refs/heads/plain", main0);
      expect(
        /also changed by/.test(withOverlap.text),
        `raw push prints the overlap: ${withOverlap.text.slice(0, 400)}`,
      );
      expect(
        !/also changed by/.test(without.text),
        "a push without overlap prints none",
      );
      expect(
        without.n > 0 &&
          withOverlap.n >= without.n &&
          withOverlap.n <= without.n + 1 &&
          withOverlap.n <= 7,
        `receive-pack subrequests: ${withOverlap.n} with overlap, ${without.n} without (one more at most, for every name; ceiling 7)`,
      );
    },
  );

  await check(
    "overlap: a refs/for push into the default branch prints the overlap and is indexed as refs/pull/<n>/head",
    async () => {
      await git(work, "checkout", "-q", "-B", "for-push", main0);
      writeFileSync(
        join(work, "src/geo.ts"),
        `from refs/for ${Math.random()}\n`,
      );
      await git(work, "commit", "-qam", "geo via refs/for");
      const r = await sh(
        "git",
        ["push", remote(R, quin), "HEAD:refs/for/main"],
        work,
      );
      eq(r.code, 0, `push refs/for/main: ${r.stderr}`);
      const n = Number(/Opened pull request #(\d+)/.exec(r.stderr)?.[1]);
      expect(n > 0, `opened: ${r.stderr}`);
      expect(
        /remote: src\/geo\.ts is also changed by /.test(r.stderr),
        `refs/for push's output: ${r.stderr}`,
      );
      const rows = await poll(
        () =>
          ok<Hit[]>("GET", `${V}/overlaps?ref=refs/pull/${n}/head`, as(quin)),
        (l) => l.length > 0,
        "refs/pull/<n>/head indexed",
      );
      expect(
        rows.every((h) => h.path === "src/geo.ts"),
        `rows: ${JSON.stringify(rows.map((h) => h.path))}`,
      );
      const byPath = await ok<Hit[]>(
        "GET",
        `${V}/overlaps?path=src/geo.ts`,
        as(quin),
      );
      expect(
        byPath.some(
          (h) =>
            h.ref === `refs/pull/${n}/head` &&
            h.pull_request?.number === n &&
            h.branch === null,
        ),
        "listed by path with its pull request",
      );
    },
  );

  await check(
    "overlap: two agents of one person: the second hears at push, both are named in the event, the person gets nothing",
    async () => {
      const out = await branch("bot2/fix", bot2, ["src/geo.ts"]);
      // The line names the newest other push to the file; the API lists them all, bot/fix among them.
      expect(
        /remote: src\/geo\.ts is also changed by /.test(out),
        `bot2's push: ${out}`,
      );
      // bot2/fix's own paths are indexed by the Repo DO's alarm after the push, so its overlaps
      // appear when that runs: under a loaded gate, not yet at the push's return.
      const ofBot = (h: Hit) =>
        h.branch === "bot/fix" &&
        h.agent.login === botLogin &&
        h.on_behalf_of?.login === ana.name;
      await poll(
        () => ok<Hit[]>("GET", `${V}/overlaps?ref=bot2/fix`, as(pia)),
        (rows) => rows.some(ofBot),
        "bot2/fix's overlaps name bot/fix for ana",
      );
      const pair = (e: FeedEvent) =>
        e.type === "collab.overlap" &&
        [e.ref, e.other_ref].sort(defaultOrder).join(" ") ===
          "refs/heads/bot/fix refs/heads/bot2/fix";
      const f = await poll(
        () =>
          ok<Feed>(
            "GET",
            `/api/repos/${R}/events?types=collab.overlap&limit=100`,
            as(pia),
          ),
        (r) => r.events.some(pair),
        "bot/fix and bot2/fix's collab.overlap",
      );
      // One event, one feed row: both agents are its participants, each with its own subject.
      const ev = f.events.filter(pair);
      eq(ev.length, 1, "one collab.overlap for the pair");
      eq(
        ev[0]?.notify.participants.map((p) => p.login).sort(),
        [botLogin, bot2Login].sort(),
        "both agents are told, and only they",
      );
      // Nothing for ana is an absence, so wait for the event's delivery first: once bot2's thread is
      // in, the event has gone through the notify queues, and anything it meant for ana with it.
      await poll(
        () => inbox(bot2),
        (l) => overlapThread("bot2/fix")(l) !== undefined,
        "bot2's collab.overlap thread",
      );
      const mine = (
        await ok<Thread[]>("GET", "/api/v3/notifications?all=true", as(ana))
      ).filter((x) => x.repository?.full_name === `acceptance/${R}`);
      eq(
        mine.length,
        0,
        `ana's inbox has nothing from ${R}: ${JSON.stringify(mine.map((x) => x.subject.title))}`,
      );
    },
  );

  await check(
    "overlap: a branch and the base of its open pull request are one line of work, not an overlap (push, API both ways, the pull request page)",
    async () => {
      // pia's st/base changes src/st.ts; quin cuts st/feat from it (so st/feat carries st/base's change).
      await branch("st/base", pia, ["src/st.ts"]);
      await poll(
        () => ok<Hit[]>("GET", `${V}/overlaps?path=src/st.ts`, as(pia)),
        (l) => l.some((h) => h.branch === "st/base"),
        "st/base indexed",
      );
      await git(work, "checkout", "-q", "-B", "st/feat", "st/base");
      writeFileSync(join(work, "src/st.ts"), `st/feat ${Math.random()}\n`);
      await git(work, "commit", "-qam", "st/feat: build on st/base");
      eq(
        (await sh("git", ["push", remote(R, quin), "st/feat"], work)).code,
        0,
        "push st/feat",
      );
      const into = await ok<Pull>("POST", `${V}/pulls`, {
        ...as(quin),
        body: { title: "Build on st/base", head: "st/feat", base: "st/base" },
      });
      await poll(
        () => ok<Hit[]>("GET", `${V}/overlaps?path=src/st.ts`, as(quin)),
        (l) => l.some((h) => h.branch === "st/feat"),
        "st/feat indexed",
      );
      writeFileSync(
        join(work, "src/st.ts"),
        `st/feat again ${Math.random()}\n`,
      );
      await git(work, "commit", "-qam", "st/feat: again");
      const again = await sh("git", ["push", remote(R, quin), "st/feat"], work);
      eq(again.code, 0, `push st/feat again: ${again.stderr}`);
      expect(
        !/on st\/base/.test(again.stderr),
        `st/feat's push names its own base: ${again.stderr}`,
      );
      // The rows are re-measured against the pull request's base after the push (the collab
      // queue's check), so read until that has landed rather than racing it.
      await poll(
        () => ok<Hit[]>("GET", `${V}/overlaps?ref=st/feat`, as(quin)),
        (l) => l.length === 0,
        "st/feat's overlaps leave out its base",
      );
      await poll(
        () => ok<Hit[]>("GET", `${V}/overlaps?ref=st/base`, as(pia)),
        (l) => l.length === 0,
        "st/base's overlaps leave out the pull request into it",
      );
      const page = await ok<Page>(
        "GET",
        `${V}/pulls/${into.number}/page`,
        as(quin),
      );
      eq(
        page.overlaps.body.map((o) => o.branch),
        [],
        "the pull request page leaves out its base",
      );
    },
  );

  await check(
    "overlap: a pull request is measured against its base: a branch cut from stable, into stable, doesn't carry stable's divergence from main",
    async () => {
      // stable diverges from main in src/stable.ts; rel/feat, cut from stable, changes src/feat.ts and
      // asks to merge into stable; rel/other, from main, changes only src/stable.ts.
      await branch("stable", pia, ["src/stable.ts"]);
      await git(work, "checkout", "-q", "-B", "rel/feat", "stable");
      writeFileSync(join(work, "src/feat.ts"), `rel/feat ${Math.random()}\n`);
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "rel/feat: a feature for stable");
      eq(
        (await sh("git", ["push", remote(R, quin), "rel/feat"], work)).code,
        0,
        "push rel/feat",
      );
      // At push, before a pull request states its base, the branch is measured against main.
      await poll(
        () => ok<Hit[]>("GET", `${V}/overlaps?path=src/feat.ts`, as(quin)),
        (l) => l.some((h) => h.branch === "rel/feat"),
        "rel/feat indexed",
      );
      const rel = await ok<Pull>("POST", `${V}/pulls`, {
        ...as(quin),
        body: {
          title: "A feature for stable",
          head: "rel/feat",
          base: "stable",
        },
      });
      // The pull request's code owners pass measures merge-base(stable, head)..head: src/feat.ts only.
      await poll(
        () => ok<Hit[]>("GET", `${V}/overlaps?path=src/stable.ts`, as(quin)),
        (l) => !l.some((h) => h.branch === "rel/feat"),
        "rel/feat measured against stable",
      );
      const out = await branch("rel/other", bot2, ["src/stable.ts"]);
      expect(
        !/on rel\/feat/.test(out),
        `rel/other's push doesn't name rel/feat: ${out}`,
      );
      // As above: read once rel/other's rows show stable's change and not rel/feat's.
      const rows = await poll(
        () => ok<Hit[]>("GET", `${V}/overlaps?ref=rel/other`, as(quin)),
        (l) =>
          !l.some((h) => h.branch === "rel/feat") &&
          l.some((h) => h.branch === "stable"),
        "rel/other's overlaps",
      );
      expect(
        !rows.some((h) => h.branch === "rel/feat"),
        `rel/other's overlaps: ${JSON.stringify(rows.map((h) => h.branch))}`,
      );
      expect(
        rows.some((h) => h.branch === "stable"),
        `stable's own change is still an overlap: ${JSON.stringify(rows.map((h) => h.branch))}`,
      );
      const page = await ok<Page>(
        "GET",
        `${V}/pulls/${rel.number}/page`,
        as(quin),
      );
      expect(
        !page.overlaps.body.some((o) => o.branch === "rel/other"),
        `#${rel.number}'s page: ${JSON.stringify(page.overlaps.body.map((o) => o.branch))}`,
      );
      eq(
        (
          await ok<Hit[]>("GET", `${V}/overlaps?path=src/feat.ts`, as(quin))
        ).filter((h) => h.branch === "rel/feat").length,
        1,
        "rel/feat keeps its own path",
      );
    },
  );

  await check(
    "overlap: merging the pull request removes its rows; deleting a branch removes its rows",
    async () => {
      await ok("PUT", `${V}/pulls/${pr.number}/merge`, {
        ...as(pia),
        body: { merge_method: "merge" },
      });
      const after = await ok<Hit[]>(
        "GET",
        `${V}/overlaps?path=src/geo.ts`,
        as(quin),
      );
      expect(
        !after.some((h) => h.branch === "pia/fix"),
        `pia/fix's rows gone: ${JSON.stringify(after.map((h) => h.branch))}`,
      );
      const del = await sh(
        "git",
        ["push", remote(R, bot), "--delete", "bot/fix"],
        work,
      );
      eq(del.code, 0, `delete bot/fix: ${del.stderr}`);
      const later = await ok<Hit[]>(
        "GET",
        `${V}/overlaps?path=src/geo.ts`,
        as(quin),
      );
      expect(
        !later.some((h) => h.branch === "bot/fix"),
        `bot/fix's rows gone: ${JSON.stringify(later.map((h) => h.branch))}`,
      );
    },
  );

  await check(
    "watches: AGENTS.md changed on the default branch reaches the agents with open work (collab.watched_path_changed)",
    async () => {
      await git(work, "fetch", "-q", remote(R, pia), "main");
      await git(work, "checkout", "-q", "-B", "main", "FETCH_HEAD");
      writeFileSync(
        join(work, "AGENTS.md"),
        "# Rules\n\nRun the gate before landing.\n",
      );
      await git(work, "commit", "-qam", "rules: run the gate");
      const oid = await git(work, "rev-parse", "HEAD");
      const r = await sh("git", ["push", remote(R, pia), "main"], work);
      eq(r.code, 0, `push main: ${r.stderr}`);
      const watched = (l: Thread[]) =>
        l.find(
          (x) =>
            x.repository?.full_name === `acceptance/${R}` &&
            (x.subject.url ?? "").endsWith(`/commits/${oid}`),
        );
      const th = watched(
        await poll(
          () => inbox(quin),
          (l) => watched(l) !== undefined,
          "quin's watch notice",
        ),
      );
      eq(th!.reason, "subscribed", "reason");
      expect(
        /AGENTS\.md changed on main/.test(th!.subject.title),
        `title: ${th!.subject.title}`,
      );
    },
  );

  await check(
    "overlap: a push names other agents' branches, never the pusher's own",
    async () => {
      // From main as it is now, so each branch changes only src/own.ts.
      await git(work, "fetch", "-q", remote(R, pia), "main");
      const tip = await git(work, "rev-parse", "FETCH_HEAD");
      const push = async (name: string, who: Account) => {
        await git(work, "checkout", "-q", "-B", name, tip);
        writeFileSync(join(work, "src/own.ts"), `${name} ${Math.random()}\n`);
        await git(work, "add", "src/own.ts");
        await git(work, "commit", "-qm", `${name}: change src/own.ts`);
        const r = await sh("git", ["push", remote(R, who), name], work);
        eq(r.code, 0, `push ${name}: ${r.stderr}`);
        return r.stderr;
      };
      const indexed = (n: number) =>
        poll(
          () => ok<Hit[]>("GET", `${V}/overlaps?path=src/own.ts`, as(pia)),
          (l) => l.length === n,
          `${n} branch(es) on src/own.ts indexed`,
        );
      await push("pia/own-1", pia);
      await indexed(1);
      const again = await push("pia/own-2", pia);
      expect(!/also changed/.test(again), `pia's second branch: ${again}`);
      await indexed(2);
      const other = await push("quin/own", quin);
      expect(
        new RegExp(
          `remote: src/own\\.ts is also changed by ${pia.name}( for \\S+)? on pia/own-[12],`,
        ).test(other),
        `quin's push: ${other}`,
      );
    },
  );
}
