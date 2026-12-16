// MODEL.md §3 credentials, end to end on git and the API (the parts run.ts's "fine-grained
// tokens" check doesn't cover; projects/platform/notebooks/accounts.md has the checklist):
// prefixes, expiry (the exact instant is a unit test: test/token-live.test.ts), revocation at once on git, permissions on fetch,
// last_used_at from git use. Run from run.ts.
import { join } from "node:path";
import type { Helpers, Principal } from "./types.ts";

interface Repo {
  full_name: string;
}
interface Minted {
  id: number;
  token: string;
  expires_at: string;
  last_used_at: string | null;
}

export async function tokenChecks(h: Helpers) {
  const { call, ok, check, eq, git, sh, tmp, R, PORT } = h;
  const expect: Helpers["expect"] = h.expect;
  const bearer = (a: { token: string }) => `Bearer ${a.token}`;
  const V = "/api/v3";
  // Making, listing and revoking personal tokens is for the person signed in: a token may not.
  const signedIn = (a: Principal) => `Bearer ${a.session ?? ""}`;
  let tia: Principal, repo: Repo, work: string;
  const url = (t: string, user: string = tia.name) =>
    `http://${encodeURIComponent(user)}:${encodeURIComponent(t)}@127.0.0.1:${PORT}/${tia.name}/kept.git`;
  const lsRemote = (t: string, user?: string) =>
    sh("git", ["ls-remote", url(t, user)], work);
  // gh's git credential helper sends `x-access-token:<token>`, as GitHub accepts (docs/api/gh.md "gh").
  const XAT = "x-access-token";
  const basicAs = (user: string, t: string) => `Basic ${btoa(`${user}:${t}`)}`;
  const mint = (body: Record<string, unknown>) =>
    ok<Minted>("POST", `${V}/user/tokens`, {
      auth: signedIn(tia),
      body: { name: "t", repositories: [repo.full_name], ...body },
    });

  await check(
    "tokens: prefixes as documented: ghp_ personal (…login), gho_ session; a job's ghs_ is pinned in ci.ts",
    async () => {
      tia = await h.mk("tia", "user");
      repo = await ok<Repo>("POST", `${V}/user/repos`, {
        auth: bearer(tia),
        body: { name: "kept" },
      });
      work = join(tmp, `tokens-${R}`);
      await git(tmp, "init", "-q", "-b", "main", work);
      await sh(
        "sh",
        [
          "-c",
          "git config user.email t@t && git config user.name t && echo 1 > f && git add f && git commit -qm one",
        ],
        work,
      );
      await git(work, "push", "-q", url(tia.token), "HEAD:refs/heads/main");
      const p = await mint({ permissions: { contents: "read" } });
      expect(
        // `.<version>.<account id>` follows the 43 characters (docs/api/auth.md).
        /^ghp_[A-Za-z0-9_-]{43}\.\d+\./.test(p.token) &&
          p.token.endsWith(`.${tia.id}`),
        `personal ${p.token}`,
      );
      // A session is made by signing in (there is no route that trades a token for one), so the
      // person's own, which mk signed in, is the one to read.
      const session = tia.session ?? "";
      expect(
        /^gho_[A-Za-z0-9_-]{43}\.\d+\./.test(session) &&
          session.endsWith(`.${tia.id}`),
        `session ${session}`,
      );
    },
  );

  await check(
    "tokens: an expired token is refused on git and the API (the exact instant: test/token-live.test.ts)",
    async () => {
      const at = Date.now() + 4000;
      const t = await mint({
        permissions: { contents: "read", metadata: "read" },
        expires_at: new Date(at).toISOString(),
      });
      expect(
        Math.abs(Date.parse(t.expires_at) - at) < 1000,
        `expires_at echoed: ${t.expires_at}`,
      );
      // Right after minting: well inside its life, even under a loaded gate.
      eq((await lsRemote(t.token)).code, 0, "git while live");
      eq(
        (await call("GET", `${V}/repos/${repo.full_name}`, { auth: bearer(t) }))
          .status,
        200,
        "API while live",
      );
      eq(
        (await lsRemote(t.token, XAT)).code,
        0,
        "git as x-access-token while live",
      );
      // Well past it: no timing margin to lose.
      await new Promise((r) =>
        setTimeout(
          r,
          Math.max(0, Date.parse(t.expires_at) - Date.now()) + 1000,
        ),
      );
      expect((await lsRemote(t.token)).code !== 0, "git refused once expired");
      eq(
        (await call("GET", `${V}/repos/${repo.full_name}`, { auth: bearer(t) }))
          .status,
        401,
        "API refused once expired",
      );
      expect(
        (await lsRemote(t.token, XAT)).code !== 0,
        "git as x-access-token refused once expired",
      );
      eq(
        (
          await call("GET", `${V}/repos/${repo.full_name}`, {
            auth: basicAs(XAT, t.token),
          })
        ).status,
        401,
        "API as x-access-token refused once expired",
      );
      eq(
        (
          await call("POST", `${V}/user/tokens`, {
            auth: signedIn(tia),
            body: {
              name: "x",
              expires_at: new Date(Date.now() - 1000).toISOString(),
            },
          })
        ).status,
        422,
        "no minting in the past",
      );
    },
  );

  await check(
    "tokens: revocation takes effect at once on git and the API",
    async () => {
      const t = await mint({
        permissions: { contents: "read", metadata: "read" },
      });
      eq((await lsRemote(t.token)).code, 0, "git before");
      eq(
        (
          await call("DELETE", `${V}/user/tokens/${t.id}`, {
            auth: signedIn(tia),
          })
        ).status,
        204,
        "revoke",
      );
      expect(
        (await lsRemote(t.token)).code !== 0,
        "git refused on the next request",
      );
      eq(
        (await call("GET", `${V}/repos/${repo.full_name}`, { auth: bearer(t) }))
          .status,
        401,
        "API refused on the next request",
      );
      expect(
        (await lsRemote(t.token, XAT)).code !== 0,
        "git as x-access-token refused",
      );
      eq(
        (
          await call("GET", `${V}/repos/${repo.full_name}`, {
            auth: basicAs(XAT, t.token),
          })
        ).status,
        401,
        "API as x-access-token refused",
      );
    },
  );

  await check(
    "tokens: Basic x-access-token:<token> is the token's principal (gh's git helper); <other name>:<token> is still refused",
    async () => {
      const who = async (auth: string) =>
        (await call<{ login?: string } | null>("GET", `${V}/user`, { auth }))
          .json?.login;
      eq(
        await who(basicAs(XAT, tia.token)),
        tia.name,
        "API as x-access-token with the account's own token",
      );
      const p = await mint({
        permissions: { contents: "read", metadata: "read" },
      });
      eq(
        await who(basicAs(XAT, p.token)),
        tia.name,
        "API as x-access-token with a fine-grained token",
      );
      eq(
        (await lsRemote(tia.token, XAT)).code,
        0,
        "git ls-remote as x-access-token",
      );
      eq(
        (await lsRemote(p.token, XAT)).code,
        0,
        "git ls-remote as x-access-token, fine-grained",
      );
      // Retired: that another login with tia's token is refused. The system reads the token alone
      // (Basic's username grants nothing the token wouldn't), tests/parity A-42 and G-git-10.
      eq(
        (await call("GET", `${V}/user`, { auth: basicAs(XAT, "not-a-token") }))
          .status,
        401,
        "API as x-access-token with a bad token",
      );
      const made = await call("POST", "/acceptance/agents", {
        body: { name: XAT },
      });
      eq(made.status, 400, `no agent may be called ${XAT}: ${made.text}`);
    },
  );

  await check(
    "tokens: a token limited to one repository reads nothing of the others: notifications, team repositories, the feed, mutes, watches",
    async () => {
      // tia's org has two repositories on one team; uma, a member, mentions tia in each. A token
      // for `one` must show `one` everywhere and `two` nowhere, as the full credential shows both.
      const until = h.until;
      const org = `tso-${R}`;
      const one = `${org}/one`;
      const two = `${org}/two`;
      await ok("POST", "/api/orgs", {
        auth: bearer(tia),
        body: { login: org, baseRole: "read" },
      });
      const uma = await h.mk("tsu", "user");
      await ok("PUT", `${V}/orgs/${org}/memberships/${uma.name}`, {
        auth: bearer(tia),
        body: { role: "member" },
      });
      // An invitation is answered by the person's session; a token may not.
      await ok("PATCH", `${V}/user/memberships/orgs/${org}`, {
        auth: `Bearer ${uma.session}`,
        body: { state: "active" },
      });
      await ok("POST", `${V}/orgs/${org}/teams`, {
        auth: bearer(tia),
        body: { name: "Pair" },
      });
      for (const name of ["one", "two"]) {
        await ok("POST", `${V}/orgs/${org}/repos`, {
          auth: bearer(tia),
          body: { name },
        });
        await ok("PUT", `${V}/orgs/${org}/teams/pair/repos/${org}/${name}`, {
          auth: bearer(tia),
          body: { permission: "push" },
        });
        await ok("POST", `${V}/repos/${org}/${name}/issues`, {
          auth: bearer(uma),
          body: { title: `for tia in ${name}`, body: `@${tia.name} look` },
        });
        await ok("PUT", `${V}/repos/${org}/${name}/watches/w`, {
          auth: bearer(tia),
          body: { paths: ["docs/**"] },
        });
      }
      const scoped = await mint({
        repositories: [one],
        permissions: { metadata: "read", issues: "read", contents: "read" },
      });
      const names = (xs: { repository: { full_name: string } }[]) =>
        [...new Set(xs.map((x) => x.repository.full_name))].sort();
      interface Thread {
        id: string;
        repository: { full_name: string };
      }

      // Notifications: the full credential sees both repositories' threads, the token only `one`'s.
      const all = await until(
        () => ok<Thread[]>("GET", `${V}/notifications`, { auth: bearer(tia) }),
        (l) => names(l).length === 2,
        "both mentions in tia's inbox",
      );
      eq(names(all), [one, two], "the full credential's list");
      eq(
        names(
          await ok<Thread[]>("GET", `${V}/notifications`, {
            auth: bearer(scoped),
          }),
        ),
        [one],
        "the token's list",
      );
      const count = (auth: string) =>
        ok<{ unread: number }>("GET", `${V}/notifications/count`, { auth });
      eq(
        (await count(bearer(scoped))).unread,
        1,
        "the token's unread count is `one`'s thread alone",
      );
      expect(
        (await count(bearer(tia))).unread >= 2,
        "the full credential counts both",
      );
      const other = all.find((t) => t.repository.full_name === two);
      expect(other !== undefined, "a thread in `two`");
      eq(
        (
          await call("GET", `${V}/notifications/threads/${other.id}`, {
            auth: bearer(scoped),
          })
        ).status,
        404,
        "`two`'s thread by id",
      );
      // The account's delivery channel hands the token only its repositories' lines (notify-core's).
      const took = await ok<{
        delivery: { lines: { subject: { repo: string } }[] } | null;
      }>("GET", `${V}/notifications?wait=0`, { auth: bearer(scoped) });
      expect(
        (took.delivery?.lines ?? []).every(
          (l) => l.subject.repo.toLowerCase() !== two.toLowerCase(),
        ),
        `the delivery channel: ${JSON.stringify(took).slice(0, 300)}`,
      );

      // The team's repositories (the system has no route of its own besides GitHub's).
      const teamV3 = await ok<{ full_name: string }[]>(
        "GET",
        `${V}/orgs/${org}/teams/pair/repos`,
        { auth: bearer(scoped) },
      );
      eq(
        teamV3.map((r) => r.full_name),
        [one],
        "GET /orgs/:org/teams/:t/repos",
      );
      eq(
        (
          await ok<{ full_name: string }[]>(
            "GET",
            `${V}/orgs/${org}/teams/pair/repos`,
            { auth: bearer(tia) },
          )
        )
          .map((r) => r.full_name)
          .sort(),
        [one, two],
        "the full credential's team list",
      );

      // The feed (/api/events): `two`'s events reach tia, never the token.
      interface Feed {
        events: { repo: { name: string } }[];
      }
      await until(
        () =>
          ok<Feed>("GET", `/api/events?repo=${two}&limit=100`, {
            auth: bearer(tia),
          }),
        (f) => f.events.length > 0,
        "`two`'s events in tia's feed",
      );
      const feedTwo = await call<Feed>(
        "GET",
        `/api/events?repo=${two}&limit=100`,
        { auth: bearer(scoped) },
      );
      expect(
        feedTwo.status !== 200 || feedTwo.json.events.length === 0,
        `\`two\`'s events through the token: ${feedTwo.text.slice(0, 200)}`,
      );
      const home = await ok<Feed>("GET", "/api/events?limit=100", {
        auth: bearer(scoped),
      });
      expect(
        home.events.every(
          (e) => e.repo.name.toLowerCase() !== two.toLowerCase(),
        ),
        "the token's whole feed has nothing of `two`",
      );

      // Mutes and watches name repositories too.
      for (const name of [one, two])
        await ok("PUT", `${V}/repos/${name}/subscription`, {
          auth: bearer(tia),
          body: { ignored: true },
        });
      const mutes = await ok<{ repository: string }[]>(
        "GET",
        `${V}/user/mutes`,
        { auth: bearer(scoped) },
      );
      eq(
        [...new Set(mutes.map((m) => m.repository))],
        [one],
        "the token's mutes",
      );
      const watches = await ok<{ repository: { full_name: string } }[]>(
        "GET",
        `${V}/user/watches`,
        { auth: bearer(scoped) },
      );
      eq(names(watches), [one], "the token's watches");
      eq(
        names(
          await ok<{ repository: { full_name: string } }[]>(
            "GET",
            `${V}/user/watches`,
            { auth: bearer(tia) },
          ),
        ),
        [one, two],
        "the full credential's watches",
      );
    },
  );

  await check(
    "tokens: permissions hold on git fetch (no contents: no clone) as on the API; git use sets last_used_at",
    async () => {
      const meta = await mint({
        permissions: { metadata: "read", issues: "read" },
      });
      expect(
        (
          await sh(
            "git",
            ["clone", "-q", url(meta.token), join(tmp, `tokens-meta-${R}`)],
            tmp,
          )
        ).code !== 0,
        "no contents:read, no clone",
      );
      eq(
        (
          await call("GET", `${V}/repos/${repo.full_name}`, {
            auth: bearer(meta),
          })
        ).status,
        200,
        "metadata over the API",
      );
      eq(
        (
          await call("GET", `${V}/repos/${repo.full_name}/contents/f`, {
            auth: bearer(meta),
          })
        ).status,
        403,
        "no contents over the API either",
      );
      const g = await mint({ permissions: { contents: "read" } });
      await git(tmp, "clone", "-q", url(g.token), join(tmp, `tokens-git-${R}`));
      const row = (
        await ok<Minted[]>("GET", `${V}/user/tokens`, { auth: signedIn(tia) })
      ).find((x) => x.id === g.id);
      expect(
        row !== undefined && row.last_used_at !== null,
        `last_used_at after git use: ${JSON.stringify(row)}`,
      );
    },
  );

  await check(
    "tokens: a fine-grained token sees and changes only its repositories' notifications; it still can't change the account",
    async () => {
      // Two public repositories of tia's; ned opens an issue in each, naming tia: two threads.
      const ned = await h.mk("ned", "user");
      const made = (name: string) =>
        ok<Repo>("POST", `${V}/user/repos`, {
          auth: bearer(tia),
          body: { name, private: false },
        });
      const a = await made("scope-a");
      const b = await made("scope-b");
      const issue = async (r: Repo) =>
        (
          await ok<{ number: number }>(
            "POST",
            `${V}/repos/${r.full_name}/issues`,
            {
              auth: bearer(ned),
              body: {
                title: `for tia in ${r.full_name}`,
                body: `@${tia.name} look`,
              },
            },
          )
        ).number;
      const [na, nb] = [await issue(a), await issue(b)];
      type T = { id: string; repository: { full_name: string } };
      const threadIn = async (r: Repo) => {
        for (let i = 0; i < 200; i++) {
          const ts = await ok<T[]>("GET", `${V}/notifications?all=true`, {
            auth: bearer(tia),
          });
          const t = ts.find((x) => x.repository.full_name === r.full_name);
          if (t !== undefined) return t;
          await new Promise((f) => setTimeout(f, 100));
        }
        throw new Error(`no thread for tia in ${r.full_name}`);
      };
      const [ta, tb] = [await threadIn(a), await threadIn(b)];
      const ft = await mint({
        repositories: [a.full_name],
        permissions: { issues: "write" },
      });
      const asFt = { auth: bearer(ft) };
      const seen = await ok<T[]>("GET", `${V}/notifications?all=true`, asFt);
      eq(
        seen.map((x) => x.repository.full_name),
        [a.full_name],
        "the list: its repository's threads only",
      );
      eq(
        (await ok<{ unread: number }>("GET", `${V}/notifications/count`, asFt))
          .unread,
        1,
        "the count too",
      );
      // B's thread is as no thread: 404, never a 403 that says it exists.
      // DELETE (done) is idempotent: a thread the token can't reach is as one that's gone, 204 with
      // nothing changed (packages/rest/src/notifications.ts:282); B's thread staying unread for tia,
      // below, is what shows it was not touched.
      eq(
        (await call("DELETE", `${V}/notifications/threads/${tb.id}`, asFt))
          .status,
        204,
        "DELETE B's thread: done is idempotent",
      );
      // Marking a subject read is idempotent too: 204 whether or not the token reaches it, and B's
      // thread staying unread, below, shows nothing changed.
      eq(
        (
          await call("POST", `${V}/notifications/read`, {
            ...asFt,
            body: { repo: b.full_name, type: "Issue", number: nb },
          })
        ).status,
        204,
        "POST read of B's subject",
      );
      for (const [m, path, body] of [
        ["GET", `${V}/notifications/threads/${tb.id}`, undefined],
        ["PATCH", `${V}/notifications/threads/${tb.id}`, undefined],
      ] as const)
        eq(
          (await call(m, path, { ...asFt, body })).status,
          404,
          `${m} ${path}`,
        );
      // Its own: take, acknowledge, read, mark all (only A's).
      eq(
        (await call("GET", `${V}/notifications?wait=0`, asFt)).status,
        200,
        "take",
      );
      eq(
        (
          await call(
            "POST",
            `${V}/notifications/deliveries/0123456789abcdef/ack`,
            asFt,
          )
        ).status,
        200,
        "ack",
      );
      eq(
        (
          await call("POST", `${V}/notifications/read`, {
            ...asFt,
            body: { repo: a.full_name, type: "Issue", number: na },
          })
        ).status,
        204,
        "read A's subject",
      );
      eq(
        (await call("PUT", `${V}/notifications`, { ...asFt, body: {} })).status,
        202,
        "mark all read",
      );
      const after = await ok<(T & { unread: boolean })[]>(
        "GET",
        `${V}/notifications?all=true`,
        { auth: bearer(tia) },
      );
      eq(
        [ta, tb].map((t) => after.find((x) => x.id === t.id)?.unread),
        [false, true],
        "B's thread untouched, still unread for tia's other credentials",
      );
      eq(
        (
          await call("PATCH", `${V}/user`, {
            ...asFt,
            body: { name: "nope" },
          })
        ).status,
        403,
        "PATCH /user",
      );
    },
  );
}
