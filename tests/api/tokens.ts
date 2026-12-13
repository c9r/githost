// MODEL.md §3 credentials, end to end on git and the API (the parts run.ts's "fine-grained
// tokens" check doesn't cover; projects/platform/notebooks/accounts.md has the checklist):
// prefixes, expiry (the exact instant is a unit test: test/token-live.test.ts), revocation at once on git, permissions on fetch,
// last_used_at from git use. Run from run.ts.
import { join } from "node:path";
import type { Helpers } from "./types.ts";

interface Account {
  name: string;
  token: string;
}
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
  let tia: Account, repo: Repo, work: string;
  const url = (t: string, user: string = tia.name) =>
    `http://${encodeURIComponent(user)}:${encodeURIComponent(t)}@127.0.0.1:${PORT}/${tia.name}/kept.git`;
  const lsRemote = (t: string, user?: string) =>
    sh("git", ["ls-remote", url(t, user)], work);
  // gh's git credential helper sends `x-access-token:<token>`, as GitHub accepts (docs/api/gh.md "gh").
  const XAT = "x-access-token";
  const basicAs = (user: string, t: string) => `Basic ${btoa(`${user}:${t}`)}`;
  const mint = (body: Record<string, unknown>) =>
    ok<Minted>("POST", `${V}/user/tokens`, {
      auth: bearer(tia),
      body: { name: "t", repositories: [repo.full_name], ...body },
    });

  await check(
    "tokens: prefixes as documented: ghp_ personal (…login), gho_ session; a job's ghs_ is pinned in ci.ts",
    async () => {
      tia = await ok<Account>("POST", "/api/users", {
        body: { login: `tia-${R}` },
      });
      repo = await ok<Repo>("POST", "/api/repos", {
        auth: bearer(tia),
        body: { owner: tia.name, name: "kept" },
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
        /^ghp_[A-Za-z0-9_-]{43}/.test(p.token) && p.token.endsWith(tia.name),
        `personal ${p.token}`,
      );
      const s = await ok<{ session: string }>("POST", "/api/session", {
        auth: null,
        body: { name: tia.name, token: tia.token },
      });
      expect(
        /^gho_[A-Za-z0-9_-]{43}/.test(s.session) &&
          s.session.endsWith(tia.name),
        `session ${s.session}`,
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
            auth: bearer(tia),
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
            auth: bearer(tia),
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
      // The name in Basic must still be the token's own: another real login with tia's token is refused.
      const tob = await ok<Account>("POST", "/api/users", {
        body: { login: `tob-${R}` },
      });
      eq(
        (await call("GET", `${V}/user`, { auth: basicAs(tob.name, tia.token) }))
          .status,
        401,
        "API: another login with tia's token",
      );
      expect(
        (await lsRemote(tia.token, tob.name)).code !== 0,
        "git: another login with tia's token",
      );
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
        await ok<Minted[]>("GET", `${V}/user/tokens`, { auth: bearer(tia) })
      ).find((x) => x.id === g.id);
      expect(
        row !== undefined && row.last_used_at !== null,
        `last_used_at after git use: ${JSON.stringify(row)}`,
      );
    },
  );

  await check(
    "tokens: a fine-grained token reads and acknowledges its own notifications, and still can't change the account",
    async () => {
      const ft = await mint({ permissions: { issues: "write" } });
      // Its own read state only (auth/can.ts "own-inbox"): each is 2xx, not 403.
      const asFt = { auth: bearer(ft) };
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
            body: { repo: repo.full_name, type: "Issue", number: 1 },
          })
        ).status,
        204,
        "read a subject",
      );
      eq(
        (await call("PUT", `${V}/notifications`, { ...asFt, body: {} })).status,
        202,
        "mark all read",
      );
      // An account write is still refused.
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
