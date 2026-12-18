// Path grants (program project/platform issues/path-grants.md; docs/API.md "Path grants"): a
// writer's grant, token or agent grant may name the folders and files it may change. What a
// path-limited writer relies on, checked with git itself:
// - a push is judged on what it introduces: its own files inside the grant go through, a file
//   outside is refused naming the path and the grant, and merging the default branch in (which
//   brings everyone else's files) never refuses;
// - on the default branch, a push is judged on old → new;
// - a token's paths narrow further, and say so;
// - POST /files (and so MCP commit_files) refuses the same way, and so do merging a pull
//   request and entering the merge queue, judged on the pull request's changes;
// - reads aren't narrowed; a writer with no paths pays nothing (no header to the engine).
import type { Helpers } from "./types.ts";

interface Token {
  token: string;
  paths: string[] | null;
}

export async function run(t: Helpers): Promise<void> {
  const { check, eq, ok, call, git, sh, tmp, mk, bearer, remote } = t;
  const expect: Helpers["expect"] = t.expect;
  const R = `paths-${t.R}`;
  const lead = await mk("pgl");
  const w = await mk("pgw");
  const rd = await mk("pgr");
  await t.mkRepo(R, {
    writers: [
      lead.name,
      { name: w.name, paths: ["projects/geo/", "AGENTS.md"] },
    ],
    readers: [rd.name],
  });
  const grantOf = (login: string) =>
    `/api/admin/repos/${encodeURIComponent(`acceptance/${R}`)}/grants/${encodeURIComponent(login)}`;
  const V = `/api/v3/repos/acceptance/${R}`;
  const L = `${tmp}/paths-lead-${t.R}`;
  const W = `${tmp}/paths-w-${t.R}`;
  const put = (dir: string, path: string, text: string) =>
    sh("sh", [
      "-c",
      `mkdir -p "$(dirname "$1")" && printf '%s' "$2" > "$1"`,
      "sh",
      `${dir}/${path}`,
      text,
    ]);
  const commit = async (dir: string, msg: string) => {
    await git(dir, "add", "-A");
    await git(dir, "commit", "-q", "-m", msg);
  };
  /** A push's result: git's exit code and what it printed. */
  const push = async (
    dir: string,
    who: { name: string; token: string },
    ...refs: string[]
  ) => {
    const r = await sh(
      "git",
      ["push", "--porcelain", remote(R, who), ...refs],
      dir,
    );
    return { code: r.code, out: `${r.stdout}\n${r.stderr}` };
  };

  await sh("git", ["init", "-q", "-b", "main", L]);
  await put(L, "README.md", "hello\n");
  await put(L, "projects/geo/a.md", "a\n");
  await put(L, "projects/other/b.md", "b\n");
  await put(L, "AGENTS.md", "agents\n");
  await commit(L, "seed");
  eq((await push(L, lead, "main")).code, 0, "the lead seeds main");

  await check(
    "path grants: a grant's paths are shown, and malformed ones refused",
    async () => {
      // What the grants say is read back by what they do (the checks below): the system has no
      // route that lists a repository's grants with their paths (old GET /api/repos/R).
      const bad = await call("PUT", grantOf(rd.name), {
        body: { role: "write", paths: ["src/*.ts"] },
      });
      eq(bad.status, 400, `a wildcard: ${bad.text}`);
    },
  );

  await sh("git", ["clone", "-q", remote(R, w), W]);
  await git(W, "config", "user.email", "w@example.com");
  await git(W, "config", "user.name", "w");
  await git(W, "checkout", "-q", "-b", "feat");

  await check(
    "path grants: a branch inside the grant goes through",
    async () => {
      await put(W, "projects/geo/a.md", "a, better\n");
      await commit(W, "geo");
      const r = await push(W, w, "feat");
      eq(r.code, 0, `push: ${r.out}`);
    },
  );

  await check(
    "path grants: a file outside the grant is refused, naming the path and the grant",
    async () => {
      await put(W, "README.md", "mine now\n");
      await commit(W, "readme");
      const r = await push(W, w, "feat");
      expect(r.code !== 0, `refused: ${r.out}`);
      expect(
        r.out.includes(
          `${w.name}'s grant allows writing projects/geo/, AGENTS.md only; this changes README.md`,
        ),
        `the refusal names the grant and the path: ${r.out}`,
      );
      await git(W, "reset", "-q", "--hard", "HEAD~1");
    },
  );

  await check(
    "path grants: merging the default branch in never refuses",
    async () => {
      await put(L, "README.md", "hello again\n");
      await put(L, "projects/other/c.md", "c\n");
      await commit(L, "main moves on");
      eq((await push(L, lead, "main")).code, 0, "the lead's push");
      await git(
        W,
        "fetch",
        "-q",
        remote(R, w),
        "+refs/heads/main:refs/remotes/origin/main",
      );
      await git(W, "merge", "-q", "--no-edit", "origin/main");
      const r = await push(W, w, "feat");
      eq(r.code, 0, `the merge's push: ${r.out}`);
      // Main moves again after the merge: the branch still introduces only its own files.
      await put(L, "projects/other/d.md", "d\n");
      await commit(L, "and again");
      eq((await push(L, lead, "main")).code, 0, "the lead's second push");
      await put(W, "AGENTS.md", "agents, updated\n");
      await commit(W, "agents");
      const r2 = await push(W, w, "feat");
      eq(r2.code, 0, `after main moved: ${r2.out}`);
    },
  );

  await check(
    "path grants: on the default branch, old → new is checked",
    async () => {
      await git(
        W,
        "fetch",
        "-q",
        remote(R, w),
        "+refs/heads/main:refs/remotes/origin/main",
      );
      await git(W, "checkout", "-q", "-B", "main", "origin/main");
      await put(W, "projects/geo/e.md", "e\n");
      await commit(W, "geo on main");
      eq((await push(W, w, "main")).code, 0, "inside the grant");
      await put(W, "projects/other/f.md", "f\n");
      await commit(W, "other on main");
      const r = await push(W, w, "main");
      expect(
        r.code !== 0 && r.out.includes("this changes projects/other/f.md"),
        `outside: ${r.out}`,
      );
      await git(W, "reset", "-q", "--hard", "HEAD~1");
    },
  );

  await check(
    "path grants: a token's paths narrow further, and say so",
    async () => {
      const tok = await ok<Token>("POST", "/api/v3/user/tokens", {
        auth: bearer(w),
        body: {
          name: "geo-data",
          permissions: { contents: "write", metadata: "read" },
          repositories: [`acceptance/${R}`],
          paths: ["projects/geo/data/"],
        },
      });
      eq(tok.paths, ["projects/geo/data/"], "the token shows its paths");
      const narrow = { name: w.name, token: tok.token };
      await git(W, "checkout", "-q", "feat");
      await put(W, "projects/geo/data/x.csv", "1\n");
      await commit(W, "data");
      eq((await push(W, narrow, "feat")).code, 0, "inside both");
      await put(W, "projects/geo/a.md", "a, by the token\n");
      await commit(W, "outside the token");
      const r = await push(W, narrow, "feat");
      expect(
        r.code !== 0 &&
          r.out.includes(
            "this token allows writing projects/geo/data/ only; this changes projects/geo/a.md",
          ),
        `the token's refusal: ${r.out}`,
      );
      await git(W, "reset", "-q", "--hard", "HEAD~1");
      const bad = await call("POST", "/api/v3/user/tokens", {
        auth: bearer(w),
        body: {
          name: "x",
          permissions: { contents: "write" },
          repositories: "all",
          paths: ["/"],
        },
      });
      eq(bad.status, 422, `a root path: ${bad.text}`);
    },
  );

  await check(
    "path grants: POST /files refuses outside the grant, and commits inside it",
    async () => {
      const out = await call<{ message: string }>("POST", `${V}/files`, {
        auth: bearer(w),
        body: {
          branch: "feat",
          message: "outside",
          edits: [{ path: "README.md", content: "x\n", base: null }],
        },
      });
      eq(out.status, 403, `outside: ${out.text}`);
      expect(
        out.json.message.includes("this changes README.md"),
        `names the path: ${out.text}`,
      );
      const inn = await call("POST", `${V}/files`, {
        auth: bearer(w),
        body: {
          branch: "feat",
          message: "inside",
          edits: [
            { path: "projects/geo/new.md", content: "new\n", base: null },
          ],
        },
      });
      eq(inn.status, 201, `inside: ${inn.text}`);
    },
  );

  await check(
    "path grants: a lead with part of the repository starts a worker with part of that",
    async () => {
      // The lead (an agent writing projects/geo/ only, above) makes a worker whose grant names
      // projects/geo/tiles/, a writer of its own here, and mints its token: the worker is held to
      // its grant and to its lead's.
      // The lead is a person's agent, not an acceptance agent: an acceptance agent's owner is a person
      // nobody signs in as, and only an agent's owner rotates its token (docs/api/auth.md), which a
      // lead that makes agents needs to be full-access.
      const lwOwner = await mk("pgo", "user");
      const lwLogin = `${lwOwner.name}/pglw-${t.R}`;
      await ok("POST", "/api/v3/user/agents", {
        auth: bearer(lwOwner),
        body: { name: `pglw-${t.R}` },
      });
      const lw = {
        name: lwLogin,
        token: (
          await ok<{ token: string }>(
            "POST",
            `/api/v3/agents/${lwLogin}/token`,
            {
              auth: bearer(lwOwner),
            },
          )
        ).token,
      };
      // A person's agent reaches what its person does: the lead's owner may write here, and the lead
      // holds only projects/geo/ of it.
      await ok("PUT", grantOf(lwOwner.name), { body: { role: "write" } });
      await ok("PUT", grantOf(lw.name), {
        body: { role: "write", paths: ["projects/geo/"] },
      });
      const wide = await call("POST", "/api/v3/user/agents", {
        auth: bearer(lw),
        body: {
          name: `pgx-${t.R}`,
          grant: {
            permissions: { contents: "write", metadata: "read" },
            repositories: [`acceptance/${R}`],
            paths: ["projects/"],
          },
        },
      });
      eq(
        wide.status,
        201,
        `a lead with no agent grant of its own may give any: ${wide.text}`,
      );
      const workerName = `pgwk-${t.R}`;
      const made = await call<{ login: string }>(
        "POST",
        "/api/v3/user/agents",
        {
          auth: bearer(lw),
          body: {
            name: workerName,
            grant: {
              permissions: {
                contents: "write",
                metadata: "read",
                // making agents is a permission (docs/api/accounts.md): the worker holds it, to be refused wider
                agents: "write",
              },
              repositories: [`acceptance/${R}`],
              paths: ["projects/geo/tiles/"],
            },
          },
        },
      );
      eq(made.status, 201, `the worker: ${made.text}`);
      // An owned agent's login is `owner/name`: the full login in paths and messages.
      const worker = made.json.login;
      const sub = await call("POST", "/api/v3/user/agents", {
        // A full-access credential, as making an agent needs: its owner (the lead's person) rotates it
        // in (docs/api/auth.md). The lead's own rotation is 403 "Only an agent's owner replaces its token".
        auth: bearer(
          await ok<{ token: string }>(
            "POST",
            `/api/v3/agents/${worker}/token`,
            {
              auth: bearer(lwOwner),
            },
          ),
        ),
        body: {
          name: `pgsub-${t.R}`,
          grant: {
            permissions: { contents: "write", metadata: "read" },
            repositories: [`acceptance/${R}`],
            paths: ["projects/geo/"],
          },
        },
      });
      // Grants don't nest (#105, docs/api/accounts.md "An agent's grant"): an agent's child may be
      // wider than the agent, bounded only by a grant a person chose, and nobody chose one here. What
      // the worker itself may write is still its own grant, below.
      eq(
        sub.status,
        201,
        `a worker's child may be wider than the worker: ${sub.text}`,
      );
      await ok("PUT", grantOf(worker), {
        body: { role: "write" },
      });
      const tok = await ok<Token>(
        "POST",
        `/api/v3/users/${encodeURIComponent(worker)}/tokens`,
        {
          // An agent's tokens are its owner's to mint (docs/api/auth.md), not its lead's.
          auth: bearer(lwOwner),
          body: {
            name: "work",
            permissions: { contents: "write", metadata: "read" },
            repositories: [`acceptance/${R}`],
            // no expires_at: a token minted with another ends no later than it does
          },
        },
      );
      // Basic ignores an owned agent's username: the bare name serves the git URL.
      const wk = { name: workerName, token: tok.token };
      await git(
        W,
        "fetch",
        "-q",
        remote(R, w),
        "+refs/heads/main:refs/remotes/origin/main",
      );
      await git(W, "checkout", "-q", "-B", "tiles", "origin/main");
      await put(W, "projects/geo/tiles/t.md", "t\n");
      await commit(W, "tiles");
      const inside = await push(W, wk, "tiles");
      eq(inside.code, 0, `inside the worker's grant: ${inside.out}`);
      await put(W, "projects/geo/a.md", "a, by the worker\n");
      await commit(W, "outside the worker's grant");
      const r = await push(W, wk, "tiles");
      expect(
        r.code !== 0 &&
          r.out.includes(
            `${worker}'s agent grant allows writing projects/geo/tiles/ only; this changes projects/geo/a.md`,
          ),
        `the worker's refusal names its grant: ${r.out}`,
      );
      await git(W, "reset", "-q", "--hard", "HEAD~1");
      // main moves on outside the worker's paths; merging it in goes through.
      await git(L, "pull", "-q", "--rebase", remote(R, lead), "main");
      await put(L, "README.md", "hello, once more\n");
      await commit(L, "main again");
      eq((await push(L, lead, "main")).code, 0, "the lead's push");
      await git(
        W,
        "fetch",
        "-q",
        remote(R, w),
        "+refs/heads/main:refs/remotes/origin/main",
      );
      await git(W, "merge", "-q", "--no-edit", "origin/main");
      const merged = await push(W, wk, "tiles");
      eq(merged.code, 0, `the worker's merge of main: ${merged.out}`);
      const files = await call<{ message: string }>("POST", `${V}/files`, {
        auth: bearer(wk),
        body: {
          branch: "tiles",
          message: "x",
          edits: [{ path: "projects/geo/b.md", content: "b\n", base: null }],
        },
      });
      eq(
        files.status,
        403,
        `POST /files outside the worker's grant: ${files.text}`,
      );
    },
  );

  await check(
    "path grants: merging and entering the merge queue are judged on the pull request's changes",
    async () => {
      // The lead opens two pull requests: one changes README.md, the other projects/geo/ only.
      // The geo writer can't merge or queue the first (the 403 names the path and the grant), and
      // merges the second.
      const pr = async (branch: string, path: string) => {
        await git(W, "checkout", "-q", "-B", branch, "origin/main");
        await put(W, path, `${branch}\n`);
        await commit(W, branch);
        await git(
          W,
          "push",
          "-q",
          remote(R, lead),
          `HEAD:refs/heads/${branch}`,
        );
        return (
          await ok<{ number: number }>("POST", `${V}/pulls`, {
            auth: bearer(lead),
            body: { title: branch, head: branch, base: "main" },
          })
        ).number;
      };
      await git(W, "fetch", "-q", "origin");
      const out = await pr("pg-readme", "README.md");
      const inside = await pr("pg-geo", "projects/geo/merged.md");
      const m = await call("PUT", `${V}/pulls/${out}/merge`, {
        auth: bearer(w),
        body: {},
      });
      eq(m.status, 403, `merging README.md: ${m.text}`);
      expect(
        m.text.includes("README.md") && m.text.includes(`${w.name}'s grant`),
        `the refusal names the path and the grant: ${m.text}`,
      );
      const q = await call("PUT", `${V}/pulls/${out}/queue`, {
        auth: bearer(w),
        body: {},
      });
      eq(q.status, 403, `queueing README.md: ${q.text}`);
      const g = await call("PUT", `${V}/pulls/${inside}/merge`, {
        auth: bearer(w),
        body: {},
      });
      eq(g.status, 200, `merging projects/geo/ only: ${g.text}`);
    },
  );

  await check("path grants: reads aren't narrowed", async () => {
    const r = await sh(
      "git",
      ["ls-remote", remote(R, w), "refs/heads/main"],
      W,
    );
    eq(r.code, 0, "the writer reads every path's history");
    const rr = await sh(
      "git",
      ["ls-remote", remote(R, rd), "refs/heads/feat"],
      W,
    );
    eq(rr.code, 0, "and so does a reader");
  });
}
