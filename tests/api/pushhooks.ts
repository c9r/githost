// Push hooks (apps/gateway/src/pushhooks/; program project/hooks) end to end with plain git on a
// real serve: an admin commits .githost/register.ts and .githost/config; the owner's keep-comments
// example refuses deleting an issue and lets an edit through; a content hook sees old and new
// text; a throwing hook refuses naming itself; a non-admin can't change .githost/; a broken
// register.ts refuses the push that brings it; an admin's .githost/-only push gets past a broken
// hook; `-o githost.hooks=skip` is an admin's; every run is on GET …/push-hooks. Subrequests: a push
// nothing matches makes exactly a push's without hooks (no Loader call); one that matches, one more.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Helpers } from "./types.ts";

interface Runs {
  registration: {
    hooks: { name: string; paths: string[] | null; content: boolean }[];
    builtins: Record<string, string[] | null>;
  } | null;
  runs: {
    ref: string;
    hook: string;
    outcome: string;
    message: string | null;
    pusher: { login: string };
  }[];
}

const REGISTER = `// The program's own rules for this repository.
interface Change { path: string; status: string; oldOid?: string; old?: string; new?: string }
interface Push { ref: string; changes: Change[] }
type Verdict = { refuse: string } | null | undefined;
type Next = (e: Push) => Promise<Verdict>;

export function register(on: (event: "push", m: object, hook: Function) => { catch(h: Function): void }): void {
  // Notes start with who wrote them and when.
  on("push", { paths: ["notes/**"], content: true }, function noteDated(_$: unknown, e: Push, next: Next) {
    for (const c of e.changes)
      if (c.new !== undefined && !c.new.startsWith("*("))
        return { refuse: \`\${c.path}: start a note with *(author, date)*\` };
    return next(e);
  });
  // Shows what a content hook sees.
  on("push", { paths: ["echo/**"], content: true }, function echo(_$: unknown, e: Push) {
    const c = e.changes[0]!;
    return { refuse: \`\${c.status} old=\${JSON.stringify(c.old)} new=\${JSON.stringify(c.new)} oldOid=\${c.oldOid === undefined ? "none" : "set"}\` };
  });
  on("push", { paths: ["boom/**"] }, function thrower(): never {
    throw new Error("kaboom");
  });
  // Release branches stay (a deletion carries no changes: a hook without paths sees it).
  on("push", { ref: ["refs/heads/release-*"] }, function keepReleases(_$: unknown, e: Push & { new: string }) {
    return /^0+$/.test(e.new) ? { refuse: \`\${e.ref} is a release: it stays\` } : undefined;
  });
  // A new issue says when it's done (githost-product's use pass: MCP open_issue went around this).
  on("push", { paths: ["issues/**"], content: true }, function doneWhen(_$: unknown, e: Push, next: Next) {
    for (const c of e.changes)
      if (c.status === "A" && c.new !== undefined && !c.new.includes("Done when"))
        return { refuse: \`\${c.path}: say when it's done (a "Done when:" line)\` };
    return next(e);
  });
}
`;

const CONFIG = `status: STATUS.md
issues: issues/
builtins:
  keep-comments: ["**/issues/**"]
`;

export async function pushHooks(t: Helpers) {
  const {
    check,
    ok,
    call,
    git,
    sh,
    eq,
    bearer,
    remote,
    mk,
    tmp,
    R: base,
    BASE,
    basic,
  } = t;
  const expect: Helpers["expect"] = t.expect;
  const R = `ph-${base}`;
  const C = `ph-control-${base}`;
  const admin = await mk("ph-admin");
  const writer = await mk("ph-writer");
  // A writer whose path grant names .githost/: may change the hooks wherever its paths are checked.
  const granted = await mk("ph-granted");
  await ok("POST", "/api/repos", {
    body: {
      name: R,
      writers: [
        admin.name,
        writer.name,
        { name: granted.name, paths: [".githost/"] },
      ],
      readers: [],
    },
  });
  await ok("POST", "/api/repos", {
    body: { name: C, writers: [writer.name], readers: [] },
  });
  await ok("PUT", `/api/repos/${R}/grants/${admin.name}`, {
    body: { role: "admin" },
  });

  const dir = (who: string) => join(tmp, `ph-${who}`);
  const write = (d: string, path: string, text: string) => {
    mkdirSync(dirname(join(d, path)), { recursive: true });
    writeFileSync(join(d, path), text);
  };
  /** Commit everything in `d` and push it; the push's stderr (git's `remote:` lines) and whether it went. */
  const push = async (d: string, msg: string, ...args: string[]) => {
    await git(d, "add", "-A");
    await git(d, "commit", "-qm", msg);
    const r = await sh("git", ["push", ...args, "origin", "HEAD:main"], d);
    if (r.code !== 0) await git(d, "reset", "-q", "--hard", "@{u}");
    else await git(d, "fetch", "-q", "origin");
    return { ok: r.code === 0, err: r.stderr };
  };
  const clone = async (
    who: string,
    a: { name: string; token: string },
    repo = R,
  ) => {
    rmSync(dir(who), { recursive: true, force: true });
    await git(tmp, "clone", "-q", remote(repo, a), dir(who));
    await git(dir(who), "config", "user.email", `${who}@example.com`);
    await git(dir(who), "config", "user.name", who);
    return dir(who);
  };

  // The writer starts the repository with conversation files, notes and code.
  const w0 = join(tmp, `ph-seed`);
  await git(tmp, "init", "-q", "-b", "main", w0);
  await git(w0, "config", "user.email", "seed@example.com");
  await git(w0, "config", "user.name", "seed");
  write(w0, "issues/1.md", "---\nstate: open\n---\nfirst\n");
  write(w0, "issues/2.md", "---\nstate: open\n---\nsecond\n");
  write(w0, "notes/a.md", "*(seed, 2026-12-13)*\nhello\n");
  write(w0, "echo/x.txt", "one\n");
  write(w0, "src/a.ts", "export const a = 1;\n");
  await git(w0, "add", "-A");
  await git(w0, "commit", "-qm", "seed");
  await git(w0, "push", "-q", remote(R, writer), "main");
  await git(w0, "push", "-q", remote(C, writer), "main");
  const wd = await clone("writer", writer);
  const ad = await clone("admin", admin);

  await check(
    "push hooks: a non-admin's change to .githost/ is refused",
    async () => {
      write(wd, ".githost/register.ts", REGISTER);
      const r = await push(wd, "hooks by a writer");
      expect(!r.ok, "refused");
      expect(
        /githost refused refs\/heads\/main:\s+remote:\s+only a repository admin, or a grant naming \.githost\/, can change the hooks/.test(
          r.err,
        ),
        r.err,
      );
    },
  );

  await check(
    "push hooks: a broken register.ts refuses the push that brings it",
    async () => {
      write(ad, ".githost/register.ts", "export function register(on {\n");
      const r = await push(ad, "broken hooks");
      expect(!r.ok, "refused");
      expect(/register\.ts:1:\d+: /.test(r.err), r.err);
    },
  );

  await check(
    "push hooks: an admin registers register.ts and config",
    async () => {
      write(ad, ".githost/register.ts", REGISTER);
      write(ad, ".githost/config", CONFIG);
      const r = await push(ad, "hooks");
      expect(r.ok, r.err);
      const got = await ok<Runs>(
        "GET",
        `/api/v3/repos/acceptance/${R}/push-hooks`,
        { auth: bearer(admin) },
      );
      eq(
        got.registration?.hooks.map((h) => h.name),
        ["noteDated", "echo", "thrower", "keepReleases", "doneWhen"],
        "registered hooks",
      );
      eq(
        got.registration?.builtins,
        { "keep-comments": ["**/issues/**"] },
        "built-ins",
      );
      await git(wd, "pull", "-q", "--rebase", "origin", "main");
    },
  );

  await check(
    "push hooks: deleting an issue is refused with the pointer to deleted: true",
    async () => {
      await git(wd, "rm", "-q", "issues/1.md");
      const r = await push(wd, "delete an issue");
      expect(!r.ok, "refused");
      expect(
        /keep-comments \(built in\) refused refs\/heads\/main/.test(r.err),
        r.err,
      );
      expect(
        /issues\/1\.md: .*set `deleted: true` in its front matter/.test(r.err),
        r.err,
      );
      expect(
        /\[remote rejected\] HEAD -> main \(refused by keep-comments\)/.test(
          r.err,
        ),
        r.err,
      );
    },
  );

  await check("push hooks: any edit of an issue passes", async () => {
    write(wd, "issues/1.md", "---\nstate: closed\ndeleted: true\n---\n");
    const r = await push(wd, "empty an issue");
    expect(r.ok, r.err);
  });

  await check("push hooks: a content hook sees old and new text", async () => {
    write(wd, "echo/x.txt", "two\n");
    const r = await push(wd, "echo");
    expect(!r.ok, "refused");
    expect(r.err.includes(`old="one\\n" new="two\\n"`), r.err);
    expect(
      /register\.ts's hook echo refused refs\/heads\/main/.test(r.err),
      r.err,
    );
  });

  await check(
    "push hooks: a content hook sees a deletion as its path and oldOid, with no text",
    async () => {
      await git(wd, "rm", "-q", "echo/x.txt");
      const r = await push(wd, "delete the echo");
      expect(!r.ok, "refused");
      expect(r.err.includes("D old=undefined new=undefined oldOid=set"), r.err);
    },
  );

  await check(
    "push hooks: a program hook refuses with its own message",
    async () => {
      write(wd, "notes/b.md", "undated\n");
      const r = await push(wd, "undated note");
      expect(!r.ok, "refused");
      expect(
        /notes\/b\.md: start a note with \*\(author, date\)\*/.test(r.err),
        r.err,
      );
    },
  );

  await check(
    "push hooks: a throwing hook refuses, naming itself",
    async () => {
      write(wd, "boom/x", "x\n");
      const r = await push(wd, "boom");
      expect(!r.ok, "refused");
      expect(
        /register\.ts's hook thrower refused refs\/heads\/main:\s+remote:\s+threw: kaboom/.test(
          r.err,
        ),
        r.err,
      );
    },
  );

  await check(
    "push hooks: -o githost.hooks=skip is an admin's, and recorded as skipped",
    async () => {
      write(wd, "boom/x", "x\n");
      const r = await push(wd, "boom, skipping", "-o", "githost.hooks=skip");
      expect(
        !r.ok &&
          /only a repository admin can push without the hooks/.test(r.err),
        r.err,
      );
      await git(ad, "pull", "-q", "--rebase", "origin", "main");
      write(ad, "boom/y", "y\n");
      const s = await push(ad, "boom, skipped", "-o", "githost.hooks=skip");
      expect(s.ok, s.err);
      expect(/hooks skipped for refs\/heads\/main/.test(s.err), s.err);
      await git(wd, "pull", "-q", "--rebase", "origin", "main");
    },
  );

  await check(
    "push hooks: an admin's .githost/-only push gets past a broken hook",
    async () => {
      await git(ad, "pull", "-q", "--rebase", "origin", "main");
      write(
        ad,
        ".githost/register.ts",
        `export function register(on) { on("push", function broken() { throw new Error("oops"); }); }\n`,
      );
      const r = await push(ad, "a hook that refuses everything");
      expect(r.ok, r.err);
      await git(wd, "pull", "-q", "--rebase", "origin", "main");
      write(wd, "src/b.ts", "export const b = 2;\n");
      const blocked = await push(wd, "anything");
      expect(
        !blocked.ok && /hook broken refused/.test(blocked.err),
        blocked.err,
      );
      write(ad, ".githost/register.ts", REGISTER);
      const fixed = await push(ad, "fix the hooks");
      expect(fixed.ok, fixed.err);
      expect(
        /hooks skipped for refs\/heads\/main: an admin's push that changes only \.githost\//.test(
          fixed.err,
        ),
        fixed.err,
      );
      await git(wd, "pull", "-q", "--rebase", "origin", "main");
      write(wd, "src/b.ts", "export const b = 2;\n");
      const after = await push(wd, "anything, again");
      expect(after.ok, after.err);
    },
  );

  await check(
    "push hooks: every run is witnessed on GET …/push-hooks",
    async () => {
      const got = await ok<Runs>(
        "GET",
        `/api/v3/repos/acceptance/${R}/push-hooks?per_page=100`,
        { auth: bearer(writer) },
      );
      const seen = new Set(got.runs.map((x) => `${x.hook}:${x.outcome}`));
      for (const k of [
        "keep-comments:refuse",
        "keep-comments:pass",
        "echo:refuse",
        "noteDated:refuse",
        "thrower:threw",
        "thrower:skipped",
        "broken:threw",
        "broken:skipped",
      ])
        expect(seen.has(k), `${k} in ${[...seen].join(", ")}`);
      expect(
        got.runs.every(
          (x) =>
            x.pusher.login === writer.name || x.pusher.login === admin.name,
        ),
        "attributed",
      );
    },
  );

  // Write routes (pushhooks/write.ts): a commit the host makes is judged as a push of it would be.
  const V3 = `/api/v3/repos/acceptance/${R}`;
  const tipOf = async () =>
    (
      await ok<{ commit: { sha: string } }>("GET", `${V3}/branches/main`, {
        auth: bearer(writer),
      })
    ).commit.sha;
  const files = async (
    who: { token: string },
    edits: Record<string, unknown>[],
  ) =>
    call<{ message?: string }>("POST", `${V3}/files`, {
      auth: bearer(who),
      body: {
        branch: "main",
        expect: await tipOf(),
        message: "via the API",
        edits,
      },
    });
  await check(
    "push hooks judge write routes: deleting an issue through the files API is refused by keep-comments",
    async () => {
      const r = await files(writer, [{ path: "issues/2.md", delete: true }]);
      eq(r.status, 422, r.text);
      expect(
        /githost's keep-comments \(built in\) refused refs\/heads\/main:\n {2}issues\/2\.md: .*deleted: true/.test(
          r.json.message ?? "",
        ),
        r.text,
      );
    },
  );
  await check(
    "push hooks judge write routes: a program hook refuses a files-API commit, naming itself",
    async () => {
      const r = await files(writer, [
        { path: `notes/api-${Date.now()}.md`, content: "undated\n" },
      ]);
      eq(r.status, 422, r.text);
      expect(
        /register\.ts's hook noteDated refused refs\/heads\/main:\n {2}notes\/api-\d+\.md: start a note/.test(
          r.json.message ?? "",
        ),
        r.text,
      );
      const fine = await files(writer, [
        {
          path: `notes/api-${Date.now()}.md`,
          content: "*(writer, 2026-12-13)*\nok\n",
        },
      ]);
      eq(fine.status, 201, fine.text);
    },
  );
  await check(
    "push hooks judge write routes: MCP commit_files can't delete an issue either",
    async () => {
      const r = await call<{
        result?: { isError?: boolean; content?: { text: string }[] };
      }>("POST", "/mcp", {
        auth: bearer(writer),
        headers: { accept: "application/json, text/event-stream" },
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "commit_files",
            arguments: {
              repo: `acceptance/${R}`,
              branch: "main",
              expect: await tipOf(),
              message: "delete via MCP",
              edits: [{ path: "issues/2.md", delete: true }],
            },
          },
        },
      });
      const text =
        r.json.result?.content?.map((c) => c.text).join("\n") ?? r.text;
      expect(r.json.result?.isError === true, text);
      expect(
        /keep-comments \(built in\) refused refs\/heads\/main/.test(text),
        text,
      );
    },
  );
  await check(
    "push hooks judge write routes: MCP open_issue is refused as git is, and lands once the issue says when it's done",
    async () => {
      const open = async (markdown: string) => {
        const r = await call<{
          result?: { isError?: boolean; content?: { text: string }[] };
        }>("POST", "/mcp", {
          auth: bearer(writer),
          headers: { accept: "application/json, text/event-stream" },
          body: {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "open_issue",
              arguments: {
                repo: `acceptance/${R}`,
                title: `Filed ${Date.now()}`,
                markdown,
              },
            },
          },
        });
        return {
          error: r.json.result?.isError === true,
          text: r.json.result?.content?.map((c) => c.text).join("\n") ?? r.text,
        };
      };
      const bare = await open("Something to do.\n");
      expect(bare.error, bare.text);
      expect(
        /hook doneWhen refused refs\/heads\/main/.test(bare.text),
        bare.text,
      );
      const done = await open("Something to do.\n\nDone when: it's done.\n");
      expect(!done.error, done.text);
    },
  );
  await check(
    "push hooks judge write routes: .githost/register.ts through the files API is an admin's",
    async () => {
      const w = await files(writer, [
        { path: ".githost/register.ts", content: `${REGISTER}// a writer's\n` },
      ]);
      // Refused before the hooks see it, by the repository's access paths (code/files.ts).
      eq(w.status, 403, w.text);
      expect(
        /only a repository admin, or a grant naming \.githost\/, can change the hooks/.test(
          w.json.message ?? "",
        ),
        w.text,
      );
      const a = await files(admin, [
        { path: ".githost/register.ts", content: `${REGISTER}// an admin's\n` },
      ]);
      eq(a.status, 201, a.text);
      const got = await ok<Runs>("GET", `${V3}/push-hooks`, {
        auth: bearer(admin),
      });
      eq(
        got.registration?.hooks.map((h) => h.name),
        ["noteDated", "echo", "thrower", "keepReleases", "doneWhen"],
        "registered from the API commit",
      );
      await git(wd, "pull", "-q", "--rebase", "origin", "main");
    },
  );

  await check(
    "push hooks judge write routes: a grant naming .githost/ changes the hooks through the files API, MCP and a merge",
    async () => {
      const viaFiles = await files(granted, [
        {
          path: ".githost/register.ts",
          content: `${REGISTER}// granted, files\n`,
        },
      ]);
      eq(viaFiles.status, 201, viaFiles.text);
      const viaMcp = await call<{
        result?: { isError?: boolean; content?: { text: string }[] };
      }>("POST", "/mcp", {
        auth: bearer(granted),
        headers: { accept: "application/json, text/event-stream" },
        body: {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "commit_files",
            arguments: {
              repo: `acceptance/${R}`,
              branch: "main",
              expect: await tipOf(),
              message: "hooks via MCP",
              edits: [
                {
                  path: ".githost/register.ts",
                  content: `${REGISTER}// granted, MCP\n`,
                },
              ],
            },
          },
        },
      });
      expect(
        viaMcp.json.result?.isError !== true,
        viaMcp.json.result?.content?.map((c) => c.text).join("\n") ??
          viaMcp.text,
      );
      // A branch that changes only the hooks, merged by the granted writer into main.
      const branch = `granted-${Date.now()}`;
      const onBranch = await call("POST", `${V3}/files`, {
        auth: bearer(granted),
        body: {
          branch,
          from: "main",
          message: "hooks on a branch",
          edits: [
            {
              path: ".githost/register.ts",
              content: `${REGISTER}// granted, merged\n`,
            },
          ],
        },
      });
      eq(onBranch.status, 201, onBranch.text);
      const pr = await ok<{ number: number }>("POST", `${V3}/pulls`, {
        auth: bearer(granted),
        body: { title: "hooks, granted", head: branch, base: "main" },
      });
      const m = await call("PUT", `${V3}/pulls/${pr.number}/merge`, {
        auth: bearer(granted),
        body: { merge_method: "merge" },
      });
      eq(m.status, 200, m.text);
      const got = await ok<Runs>("GET", `${V3}/push-hooks`, {
        auth: bearer(admin),
      });
      eq(
        got.registration?.hooks.map((h) => h.name),
        ["noteDated", "echo", "thrower", "keepReleases", "doneWhen"],
        "registered from the granted merge",
      );
      await git(wd, "pull", "-q", "--rebase", "origin", "main");
    },
  );
  await check(
    "push hooks judge write routes: the API's branch deletion, as git's",
    async () => {
      const made = await sh(
        "git",
        ["push", "origin", "HEAD:refs/heads/release-1"],
        wd,
      );
      expect(made.code === 0, made.stderr);
      const api = await call<{ message?: string }>(
        "DELETE",
        `${V3}/git/refs/heads/release-1`,
        { auth: bearer(writer) },
      );
      eq(api.status, 422, api.text);
      expect(
        /register\.ts's hook keepReleases refused refs\/heads\/release-1:\n {2}refs\/heads\/release-1 is a release: it stays/.test(
          api.json.message ?? "",
        ),
        api.text,
      );
      const viaGit = await sh(
        "git",
        ["push", "origin", "--delete", "release-1"],
        wd,
      );
      expect(
        viaGit.code !== 0 && /keepReleases refused/.test(viaGit.stderr),
        viaGit.stderr,
      );
    },
  );
  await check(
    "push hooks judge write routes: a suggestion applied to a pull request's branch",
    async () => {
      await git(wd, "pull", "-q", "--rebase", "origin", "main");
      await git(wd, "checkout", "-q", "-b", "sugg");
      write(wd, "notes/sugg.md", "*(writer, 2026-12-13)*\nsuggest here\n");
      await git(wd, "add", "-A");
      await git(wd, "commit", "-qm", "a dated note");
      const up = await sh("git", ["push", "origin", "sugg"], wd);
      expect(up.code === 0, up.stderr);
      const head = await git(wd, "rev-parse", "HEAD");
      await git(wd, "checkout", "-q", "main");
      const pr = await ok<{ number: number }>("POST", `${V3}/pulls`, {
        auth: bearer(writer),
        body: { title: "a note", head: "sugg", base: "main" },
      });
      const cm = await ok<{ id: number }>(
        "POST",
        `${V3}/pulls/${pr.number}/comments`,
        {
          auth: bearer(admin),
          body: {
            body: "```suggestion\nundated\n```",
            commit_id: head,
            path: "notes/sugg.md",
            line: 1,
            side: "RIGHT",
          },
        },
      );
      const r = await call<{ message?: string }>(
        "POST",
        `/api/repos/${R}/pulls/${pr.number}/suggestions`,
        { auth: bearer(writer), body: { comments: [cm.id] } },
      );
      eq(r.status, 422, r.text);
      expect(
        /register\.ts's hook noteDated refused refs\/heads\/sugg:\n {2}notes\/sugg\.md: start a note/.test(
          r.json.message ?? "",
        ),
        r.text,
      );
    },
  );

  // Merges (pulls/merge.ts): the base's move is judged before it lands; auto-merge says why it
  // didn't on the pull request, once, and waits for a change.
  await check(
    "push hooks judge merges: a pull request a hook refuses doesn't merge, through the API or auto-merge",
    async () => {
      await git(ad, "pull", "-q", "--rebase", "origin", "main");
      await git(ad, "checkout", "-q", "-b", "undated");
      write(ad, `notes/pr-${Date.now()}.md`, "undated\n");
      await git(ad, "add", "-A");
      await git(ad, "commit", "-qm", "an undated note");
      // The admin's override gets the branch up; the merge into main is judged again.
      const up = await sh(
        "git",
        ["push", "-o", "githost.hooks=skip", "origin", "undated"],
        ad,
      );
      expect(up.code === 0, up.stderr);
      await git(ad, "checkout", "-q", "main");
      const before = await tipOf();
      const pr = await ok<{ number: number }>("POST", `${V3}/pulls`, {
        auth: bearer(writer),
        body: { title: "an undated note", head: "undated", base: "main" },
      });
      const m = await call<{ message?: string }>(
        "PUT",
        `${V3}/pulls/${pr.number}/merge`,
        { auth: bearer(writer), body: { merge_method: "merge" } },
      );
      eq(m.status, 422, m.text);
      expect(
        /register\.ts's hook noteDated refused refs\/heads\/main:\n {2}notes\/pr-\d+\.md: start a note/.test(
          m.json.message ?? "",
        ),
        m.text,
      );
      eq(await tipOf(), before, "main didn't move");
      await ok("PUT", `${V3}/pulls/${pr.number}/auto-merge`, {
        auth: bearer(writer),
        body: { merge_method: "merge" },
      });
      type Ev = { event: string; reason?: string | null };
      const refusals = async () =>
        (
          await ok<Ev[]>(
            "GET",
            `${V3}/issues/${pr.number}/timeline?per_page=100`,
            { auth: bearer(writer) },
          )
        ).filter((e) => e.event === "auto_merge_refused");
      let seen: Ev[] = [];
      for (let i = 0; i < 80 && seen.length === 0; i++) {
        seen = await refusals();
        if (seen.length === 0) await new Promise((r) => setTimeout(r, 250));
      }
      eq(seen.length, 1, "auto-merge's refusal on the timeline");
      expect(
        /hook noteDated refused/.test(seen[0]?.reason ?? ""),
        JSON.stringify(seen),
      );
      // Nothing changed, so nothing tries again.
      await new Promise((r) => setTimeout(r, 2000));
      eq((await refusals()).length, 1, "tried once");
      eq(await tipOf(), before, "main still where it was");
    },
  );

  // Subrequests, read off raw receive-pack requests (git doesn't show the header): a push of one
  // new file outside every matcher costs what the same push costs in a repository without hooks.
  const raw = async (
    d: string,
    repo: string,
    who: { name: string; token: string },
    path = `src/raw-${Date.now()}.ts`,
    accepted = true,
  ) => {
    const old = await git(d, "rev-parse", "HEAD");
    write(d, path, "x\n");
    await git(d, "add", "-A");
    await git(d, "commit", "-qm", "raw");
    const neu = await git(d, "rev-parse", "HEAD");
    const pack = (
      await sh(
        "sh",
        [
          "-c",
          `git rev-list --objects ${neu} ^${old} | git pack-objects --stdout -q | base64`,
        ],
        d,
      )
    ).stdout;
    const line = `${old} ${neu} refs/heads/main\0report-status\n`;
    const cmds =
      (line.length + 4).toString(16).padStart(4, "0") + line + "0000";
    const res = await fetch(`${BASE}/${repo}.git/git-receive-pack`, {
      method: "POST",
      headers: {
        authorization: basic(who),
        "content-type": "application/x-git-receive-pack-request",
      },
      body: Buffer.concat([Buffer.from(cmds), Buffer.from(pack, "base64")]),
    });
    const text = await res.text();
    const want = accepted
      ? /ok refs\/heads\/main/
      : /ng refs\/heads\/main refused by hook/;
    expect(
      res.status === 200 && want.test(text),
      `raw push to ${repo}: ${text.slice(0, 300)}`,
    );
    if (accepted) await git(d, "fetch", "-q", "origin");
    else await git(d, "reset", "-q", "--hard", old);
    return Number(res.headers.get("x-githost-subrequests"));
  };
  await check(
    "push hooks: a push nothing matches makes no Loader call (subrequests as without hooks)",
    async () => {
      const cd = await clone("control", writer, C);
      await git(wd, "pull", "-q", "--rebase", "origin", "main");
      const plain = await raw(cd, C, writer);
      const hooked = await raw(wd, R, writer);
      eq(
        hooked,
        plain,
        `an unmatched push's subrequests (without hooks: ${plain})`,
      );
      // One that matches and is refused: the Loader call, plus the code from the Repo DO when the
      // isolate is cold; a refused push deletes its pack where an accepted one tells search (±0).
      const matched = await raw(
        wd,
        R,
        writer,
        `notes/raw-${Date.now()}.md`,
        false,
      );
      expect(
        matched === plain + 1 || matched === plain + 2,
        `a matched, refused push's subrequests: ${matched} (without hooks: ${plain}; want +1, +2 on a cold isolate)`,
      );
    },
  );
  // The merge queue (pulls/consumer.ts build): a group whose move of the base a hook refuses leaves
  // the queue with GitHub's BRANCH_PROTECTIONS and the hook's lines. On a repository of its own,
  // since a queue's base takes no direct merges.
  await check(
    "push hooks judge the merge queue: a refused group leaves with BRANCH_PROTECTIONS and the hook's lines",
    async () => {
      const Q = `ph-queue-${base}`;
      await ok("POST", "/api/repos", {
        body: { name: Q, writers: [admin.name, writer.name], readers: [] },
      });
      await ok("PUT", `/api/repos/${Q}/grants/${admin.name}`, {
        body: { role: "admin" },
      });
      const qd = await clone("queue-admin", admin, Q);
      write(qd, "README.md", "queue\n");
      write(qd, ".githost/register.ts", REGISTER);
      write(qd, ".githost/config", CONFIG);
      await git(qd, "add", "-A");
      await git(qd, "commit", "-qm", "hooks");
      const first = await sh("git", ["push", "origin", "HEAD:main"], qd);
      expect(first.code === 0, first.stderr);
      await git(qd, "checkout", "-q", "-b", "undated");
      write(qd, "notes/queued.md", "undated\n");
      await git(qd, "add", "-A");
      await git(qd, "commit", "-qm", "an undated note");
      const up = await sh(
        "git",
        ["push", "-o", "githost.hooks=skip", "origin", "undated"],
        qd,
      );
      expect(up.code === 0, up.stderr);
      const QV3 = `/api/v3/repos/acceptance/${Q}`;
      const pr = await ok<{ number: number }>("POST", `${QV3}/pulls`, {
        auth: bearer(writer),
        body: { title: "queued, undated", head: "undated", base: "main" },
      });
      const prot = await call(
        "PUT",
        `/api/repos/${Q}/branches/main/protection`,
        {
          body: {
            required_status_checks: { strict: true, contexts: ["ci"] },
            required_pull_request_reviews: null,
            enforce_admins: true,
            restrictions: null,
            merge_queue: {
              check_response_timeout_minutes: 30,
              grouping_strategy: "ALLGREEN",
              max_entries_to_build: 5,
              max_entries_to_merge: 5,
              min_entries_to_merge: 1,
              min_entries_to_merge_wait_minutes: 0,
              merge_method: "MERGE",
            },
          },
        },
      );
      eq(prot.status, 200, prot.text);
      // The queue takes a pull request whose required check passed at its head.
      await ok(
        "POST",
        `${QV3}/statuses/${await git(qd, "rev-parse", "HEAD")}`,
        {
          auth: bearer(writer),
          body: { state: "success", context: "ci" },
        },
      );
      await ok("PUT", `${QV3}/pulls/${pr.number}/queue`, {
        auth: bearer(writer),
      });
      type Ev = {
        event: string;
        reason?: string | null;
        detail?: string | null;
      };
      let removed: Ev | undefined;
      for (let i = 0; i < 120 && removed === undefined; i++) {
        removed = (
          await ok<Ev[]>(
            "GET",
            `${QV3}/issues/${pr.number}/timeline?per_page=100`,
            {
              auth: bearer(writer),
            },
          )
        ).find((e) => e.event === "removed_from_merge_queue");
        if (removed === undefined) await new Promise((r) => setTimeout(r, 250));
      }
      if (removed === undefined) {
        const tl = await ok<Ev[]>(
          "GET",
          `${QV3}/issues/${pr.number}/timeline?per_page=100`,
          {
            auth: bearer(writer),
          },
        );
        const pull = await ok<{
          merge_queue_entry?: unknown;
          auto_merge?: unknown;
        }>("GET", `${QV3}/pulls/${pr.number}`, { auth: bearer(writer) });
        expect(
          false,
          `not removed: ${JSON.stringify(tl.map((e) => e.event))} entry ${JSON.stringify(pull.merge_queue_entry)} auto ${JSON.stringify(pull.auto_merge)}`,
        );
      }
      eq(removed.reason, "BRANCH_PROTECTIONS", JSON.stringify(removed));
      expect(
        /register\.ts's hook noteDated refused refs\/heads\/main:\n {2}notes\/queued\.md: start a note/.test(
          removed.detail ?? "",
        ),
        JSON.stringify(removed),
      );
    },
  );

  // `pushed` reactions (pushhooks/pushed.ts): after a push lands, a hook notifies and comments from
  // the queue; past a cap it fails, naming the cap; every reaction is on the runs as `pushed`; the
  // job stays within its 4 subrequests.
  await check(
    "pushed hooks react after a push: a notice named for the hook, a comment as register.ts[hook], caps as errors",
    async () => {
      const P = `ph-pushed-${base}`;
      await ok("POST", "/api/repos", {
        body: { name: P, writers: [admin.name, writer.name], readers: [] },
      });
      await ok("PUT", `/api/repos/${P}/grants/${admin.name}`, {
        body: { role: "admin" },
      });
      const PV3 = `/api/v3/repos/acceptance/${P}`;
      const pd = await clone("pushed-admin", admin, P);
      write(pd, "README.md", "pushed\n");
      await git(pd, "add", "-A");
      await git(pd, "commit", "-qm", "start");
      expect(
        (await sh("git", ["push", "-q", "origin", "HEAD:main"], pd)).code === 0,
        "start",
      );
      await git(pd, "checkout", "-q", "-b", "feature");
      write(pd, "feature.md", "a feature\n");
      await git(pd, "add", "-A");
      await git(pd, "commit", "-qm", "feature");
      expect(
        (await sh("git", ["push", "-q", "origin", "feature"], pd)).code === 0,
        "feature",
      );
      const pr = await ok<{ number: number }>("POST", `${PV3}/pulls`, {
        auth: bearer(admin),
        body: { title: "the feature", head: "feature", base: "main" },
      });
      await git(pd, "checkout", "-q", "main");
      write(
        pd,
        ".githost/register.ts",
        `export function register(on: Function): void {
  on("pushed", { ref: "refs/heads/main", paths: ["docs/**"], content: true }, function docsChanged($: any, e: any) {
    $.log("docs:", e.changes.map((c: any) => c.path).join(" "));
    $.notify("${admin.name}", e.pusher.name + " changed the docs", { key: "docs" });
    // The pull request from feature into main: found in e.pulls, not hardcoded.
    const pr = e.pulls.find((p: any) => p.head === "feature");
    $.comment({ pull: pr.number }, "The docs moved to " + e.new.slice(0, 7) + ": " + e.changes[0].new.trim());
  });
  on("pushed", { paths: ["docs/**"] }, function crowd($: any) {
    $.notify(Array.from({ length: 51 }, (_: unknown, i: number) => "u" + i), "too many");
  });
}
`,
      );
      await git(pd, "add", "-A");
      await git(pd, "commit", "-qm", "pushed hooks");
      const reg = await sh("git", ["push", "origin", "HEAD:main"], pd);
      expect(reg.code === 0, reg.stderr);
      // The writer changes the docs: the push lands at once; the reactions come from the queue.
      const wp = await clone("pushed-writer", writer, P);
      write(wp, "docs/guide.md", "how to use it\n");
      await git(wp, "add", "-A");
      await git(wp, "commit", "-qm", "docs");
      const pushed = await sh("git", ["push", "origin", "HEAD:main"], wp);
      expect(pushed.code === 0, pushed.stderr);
      const head = (await git(wp, "rev-parse", "HEAD")).trim();
      type Run = Runs["runs"][number] & { event: string; after: string };
      let runs: Run[] = [];
      for (let i = 0; i < 240; i++) {
        runs = (
          await ok<{ runs: Run[] }>("GET", `${PV3}/push-hooks?per_page=30`, {
            auth: bearer(admin),
          })
        ).runs.filter((r) => r.event === "pushed" && r.after === head);
        if (runs.length >= 2) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      const by = (h: string) => runs.find((r) => r.hook === h);
      eq(
        [by("docsChanged")?.outcome, by("docsChanged")?.message],
        ["pass", "docsChanged: docs: docs/guide.md"],
        JSON.stringify(
          (
            await ok<{ runs: Run[] }>("GET", `${PV3}/push-hooks?per_page=30`, {
              auth: bearer(admin),
            })
          ).runs,
        ),
      );
      eq(
        [by("crowd")?.outcome, by("crowd")?.message],
        ["threw", "threw: $.notify: at most 50 recipients a notice (51 given)"],
        JSON.stringify(runs),
      );
      eq(runs.length, 2, `each hook reacts once: ${JSON.stringify(runs)}`);
      // The comment, once, as the hooks' identity, naming the hook and the push.
      type Comment = { body: string; user: { login: string } };
      const comments = (
        await ok<Comment[]>("GET", `${PV3}/issues/${pr.number}/comments`, {
          auth: bearer(admin),
        })
      ).filter((c) => c.body.startsWith("The docs moved"));
      eq(comments.length, 1, JSON.stringify(comments));
      eq(comments[0]?.user.login, "register.ts[hook]", "the comment's author");
      eq(
        comments[0]?.body,
        `The docs moved to ${head.slice(0, 7)}: how to use it\n\n<sub>register.ts's hook docsChanged, on ${writer.name}'s push</sub>`,
        "the comment's body",
      );
      // The notice: the admin's inbox, reason hook, titled with what the hook said.
      type Thread = {
        reason: string;
        subject: { title: string; type: string; url: string };
      };
      let notice: Thread | undefined;
      for (let i = 0; i < 120 && notice === undefined; i++) {
        notice = (
          await ok<Thread[]>("GET", "/api/v3/notifications?all=true", {
            auth: bearer(admin),
          })
        ).find((x) => x.reason === "hook");
        if (notice === undefined) await new Promise((r) => setTimeout(r, 250));
      }
      expect(notice !== undefined, "no notice with reason hook");
      eq(
        notice.subject.title,
        `${writer.name} changed the docs`,
        JSON.stringify(notice),
      );
      expect(
        notice.subject.url.endsWith(`/acceptance/${P}/commit/${head}`),
        `the notice links the push's commit: ${notice.subject.url}`,
      );
      // The job's subrequests, from serve's log (a host this run started).
      const log = join(tmp, "serve.log");
      if (existsSync(log)) {
        const costs = [
          ...readFileSync(log, "utf8").matchAll(
            /audit queue githost-pushed(?:-\d+)?(?:-preview)? (\S+) (\d+)/g,
          ),
        ].map((m) => Number(m[2]));
        expect(
          costs.length > 0,
          "no githost-pushed invocations in serve's log",
        );
        expect(
          costs.every((n) => n <= 4),
          `a pushed job: ${Math.max(...costs)} subrequests, ceiling 4`,
        );
      }
    },
  );

  // A `pushed` hook's comment on an issue file is a commit as register.ts[hook], with the pusher's
  // authority; that commit sets off no `pushed` hook (by_hook), so a hook can't loop on itself.
  await check(
    "pushed hooks comment on an issue file, as a commit that sets off no reaction",
    async () => {
      const F = `ph-files-${base}`;
      await ok("POST", "/api/repos", {
        body: { name: F, writers: [admin.name, writer.name], readers: [] },
      });
      await ok("PUT", `/api/repos/${F}/grants/${admin.name}`, {
        body: { role: "admin" },
      });
      const FV3 = `/api/v3/repos/acceptance/${F}`;
      const fd = await clone("files-admin", admin, F);
      write(fd, ".githost/config", "status: STATUS.md\nissues: issues/\n");
      write(fd, "STATUS.md", "# Files\n");
      write(fd, "issues/watch.md", "# Watch the builds\n");
      await git(fd, "add", "-A");
      await git(fd, "commit", "-qm", "an issue file");
      expect(
        (await sh("git", ["push", "-q", "origin", "HEAD:main"], fd)).code === 0,
        "seed",
      );
      let n: number | null = null;
      for (let i = 0; i < 120 && n === null; i++) {
        const r = await call<{ subject: { number: number | null } }>(
          "GET",
          `/api/repos/${F}/conversations/${encodeURIComponent("file:issues/watch.md")}`,
          { auth: bearer(admin) },
        );
        n = r.status === 200 ? r.json.subject.number : null;
        if (n === null) await new Promise((r) => setTimeout(r, 250));
      }
      expect(n !== null, "the issue file has no number");
      write(
        fd,
        ".githost/register.ts",
        `export function register(on: Function): void {
  on("pushed", { paths: ["src/**"] }, function built($: any, e: any) {
    $.comment({ issue: ${n} }, "built " + e.new.slice(0, 7));
  });
  // Runs on every push it sees: it would see the hook's own commit, were there a loop.
  on("pushed", function every($: any, e: any) {
    $.log(e.pusher.name);
  });
}
`,
      );
      await git(fd, "add", "-A");
      await git(fd, "commit", "-qm", "pushed hooks");
      const reg = await sh("git", ["push", "origin", "HEAD:main"], fd);
      expect(reg.code === 0, reg.stderr);
      const wf = await clone("files-writer", writer, F);
      write(wf, "src/a.ts", "export const a = 1;\n");
      await git(wf, "add", "-A");
      await git(wf, "commit", "-qm", "code");
      const pushed = await sh("git", ["push", "origin", "HEAD:main"], wf);
      expect(pushed.code === 0, pushed.stderr);
      const head = (await git(wf, "rev-parse", "HEAD")).trim();
      type Comment = { body: string; user: { login: string } | null };
      let said: Comment | undefined;
      for (let i = 0; i < 240 && said === undefined; i++) {
        said = (
          await ok<Comment[]>("GET", `${FV3}/issues/${n}/comments`, {
            auth: bearer(admin),
          })
        ).find((c) => c.body.startsWith("built "));
        if (said === undefined) await new Promise((r) => setTimeout(r, 250));
      }
      expect(said !== undefined, "no comment file from the hook");
      eq(
        said.body,
        `built ${head.slice(0, 7)}\n\n<sub>register.ts's hook built, on ${writer.name}'s push</sub>`,
        "the comment file's text",
      );
      eq(said.user?.login, "register.ts[hook]", "the comment file's author");
      // The hook's commit is on main, by the hooks' identity.
      await git(wf, "fetch", "-q", "origin");
      const [author, mine] = (
        await git(wf, "log", "-1", "--format=%an %H", "origin/main")
      )
        .trim()
        .split(" ");
      eq(author, "register.ts[hook]", "the comment commit's author");
      // No loop: give the hook's own push time to reach the queue, then count the reactions.
      await new Promise((r) => setTimeout(r, 3000));
      type Run = {
        hook: string;
        event: string;
        after: string;
        outcome: string;
      };
      const runs = (
        await ok<{ runs: Run[] }>("GET", `${FV3}/push-hooks?per_page=30`, {
          auth: bearer(admin),
        })
      ).runs.filter((r) => r.event === "pushed");
      eq(
        [
          runs
            .filter((r) => r.after === head)
            .map((r) => [r.hook, r.outcome])
            .sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? "")),
          runs.filter((r) => r.after === mine).length,
        ],
        [
          [
            ["built", "pass"],
            ["every", "pass"],
          ],
          0,
        ],
        `one reaction each to the writer's push, none to the hook's own commit: ${JSON.stringify(runs)}`,
      );
      // A job with comments on issue files: ≤ 4 + the pusher's authority 3 + a commit a branch
      // (pushhooks/consumer.ts), from serve's log (a host this run started).
      const log = join(tmp, "serve.log");
      if (existsSync(log)) {
        const costs = [
          ...readFileSync(log, "utf8").matchAll(
            /audit queue githost-pushed(?:-\d+)?(?:-preview)? (\S+) (\d+)/g,
          ),
        ].map((m) => Number(m[2]));
        console.log(`  pushed jobs' subrequests, most: ${Math.max(...costs)}`);
        expect(
          costs.every((x) => x <= 13),
          `a pushed job: ${Math.max(...costs)} subrequests, ceiling 13`,
        );
      }
    },
  );
}
