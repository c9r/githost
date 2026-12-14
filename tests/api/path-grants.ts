// Path grants (program project/platform issues/path-grants.md; docs/API.md "Path grants"): a
// writer's grant, token or agent grant may name the folders and files it may change. What a
// path-limited writer relies on, checked with git itself:
// - a push is judged on what it introduces: its own files inside the grant go through, a file
//   outside is refused naming the path and the grant, and merging the default branch in (which
//   brings everyone else's files) never refuses;
// - on the default branch, a push is judged on old → new;
// - a token's paths narrow further, and say so;
// - POST /files (and so MCP commit_files) refuses the same way;
// - reads aren't narrowed; a writer with no paths pays nothing (no header to the engine).
import type { Helpers } from "./types.ts";

interface Grant {
  name: string;
  paths: string[] | null;
}
interface Token {
  token: string;
  paths: string[] | null;
}

export async function run(t: Helpers): Promise<void> {
  const { check, eq, ok, call, git, sh, tmp, mk, bearer, remote, expect } = t;
  const R = `paths-${t.R}`;
  const lead = await mk("pgl");
  const w = await mk("pgw");
  const rd = await mk("pgr");
  await ok("POST", "/api/repos", {
    body: {
      name: R,
      writers: [
        lead.name,
        { name: w.name, paths: ["projects/geo/", "AGENTS.md"] },
      ],
      readers: [rd.name],
    },
  });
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
      const g = (await ok<{ grants: Grant[] | null }>("GET", `/api/repos/${R}`))
        .grants;
      expect(g !== null, "the administrator sees the grants");
      eq(
        g.find((x) => x.name === w.name)?.paths,
        ["projects/geo/", "AGENTS.md"],
        "the writer's paths",
      );
      eq(
        g.find((x) => x.name === lead.name)?.paths,
        null,
        "the lead's: every path",
      );
      const bad = await call("PUT", `/api/repos/${R}/grants/${rd.name}`, {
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
