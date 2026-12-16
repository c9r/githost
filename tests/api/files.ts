// Server-side commits (Repo.commitFiles): POST /files and GitHub's
// PUT/DELETE contents, checked with git itself. What a person or agent relies on:
// - the commit is git's (fetch, fsck --strict), its author and the log's agent are the caller;
// - a commit on a tip that moved lands when its files are unchanged, and is refused with what's
//   there now when they aren't; nothing is half-written;
// - after a git push the commit still works, and a commit on top of it too (the old tree mirror's
//   catching up is retired: the system has no such mirror, parity A-116);
// - readers and outsiders are refused; concurrent commits to different files all land;
// - the record summary (GET /api/repos/:owner/:repo/record) shows such a commit with its agent as author.
import { writeFileSync } from "node:fs";

import { defaultOrder } from "./order.ts";
import type { Helpers, Principal } from "./types.ts";

/** One edit as POST /files takes it. */
type Edit = {
  path: string;
  content?: string;
  content_base64?: string;
  delete?: true;
  mode?: string;
  base?: string | null;
};
/** POST /files: the commit made (201), or the tip and what changed under the caller (409). */
interface FilesAnswer {
  commit: { sha: string };
  old: string;
  files: Record<string, string>;
  tip?: string;
  conflicts?: { path: string; sha: string }[];
}
/** PUT and DELETE /contents/{path}, as GitHub answers them. */
interface ContentsAnswer {
  content: { path: string; sha: string };
  commit: { sha: string };
}
/** GET /acceptance/repos/:name/log. */
interface LogEntry {
  agent: string;
  ref: string;
  old: string;
  new: string;
}
/** GET /api/repos/:owner/:repo/record, the fields read here. */
interface RecordView {
  pending: boolean;
  built_from: string | null;
  activity: {
    sha: string;
    subject: string;
    author: { login: string | null; kind: string };
  }[];
  status?: { last?: { author?: { login: string | null } } };
}

export async function run(t: Helpers): Promise<void> {
  const { check, eq, ok, git, sh, tmp, mk, bearer, remote, R: base } = t;
  const expect: Helpers["expect"] = t.expect;
  const { call } = t;
  const R = `files-${base}`;
  const w = await mk("fw");
  const w2 = await mk("fw2");
  const rd = await mk("fr");
  const out = await mk("fo");
  await t.mkRepo(R, { writers: [w.name, w2.name], readers: [rd.name] });
  const V = `/api/v3/repos/acceptance/${R}`;
  const as = (a: Principal) => ({ auth: bearer(a) });
  const dir = `${tmp}/files-${base}`;
  await sh("git", ["init", "-q", "-b", "main", dir]);
  const sha = async (rev: string) => git(dir, "rev-parse", rev);
  const fetchMain = async () => {
    await git(
      dir,
      "fetch",
      "-q",
      remote(R, w),
      "+refs/heads/main:refs/remotes/o/main",
    );
    return sha("refs/remotes/o/main");
  };
  const blobAt = async (rev: string, path: string): Promise<string | null> => {
    const r = await sh(
      "git",
      ["rev-parse", "--verify", "-q", `${rev}:${path}`],
      dir,
    );
    return r.code !== 0 ? null : r.stdout.trim();
  };

  // A first commit by git: a README, a script, an issues/ directory.
  await sh("mkdir", ["-p", `${dir}/issues`, `${dir}/docs/deep`]);
  writeFileSync(`${dir}/README.md`, "hello\n");
  writeFileSync(`${dir}/docs/deep/notes.md`, "notes\n");
  for (let i = 0; i < 30; i++)
    writeFileSync(
      `${dir}/issues/${i}.md`,
      `---\nstate: todo\nrank: ${i}\n---\nIssue ${i}\n`,
    );
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "seed");
  await git(dir, "push", "-q", remote(R, w), "main");
  let tip = await sha("HEAD");

  await check(
    "files: a commit of three edits is git's, by the caller",
    async () => {
      const r = await call<FilesAnswer>("POST", `${V}/files`, {
        ...as(w),
        body: {
          expect: tip,
          message: "Reprioritize 2 issues",
          edits: [
            {
              path: "issues/3.md",
              content: "---\nstate: doing\nrank: 0\n---\nIssue 3\n",
              base: await blobAt(tip, "issues/3.md"),
            },
            {
              path: "issues/4.md",
              content: "---\nstate: doing\nrank: 1\n---\nIssue 4\n",
              base: await blobAt(tip, "issues/4.md"),
            },
            {
              path: "new/dir/run.sh",
              content_base64: btoa("#!/bin/sh\necho hi\n"),
              mode: "100755",
              base: null,
            },
          ],
        },
      });
      eq(r.status, 201, `status (${r.text})`);
      const got = await fetchMain();
      eq(got, r.json.commit.sha, "fetched tip");
      eq(r.json.old, tip, "old");
      const f = await sh("git", ["fsck", "--strict", "--no-dangling"], dir);
      eq(f.code, 0, `fsck: ${f.stderr}`);
      // The commit carries the account's git identity, as GET /api/me says it.
      const me = await ok<{ git: { name: string; email: string } }>(
        "GET",
        "/api/me",
        as(w),
      );
      eq(
        me.git,
        {
          name: w.name,
          // A scoped agent's `/` is `.` in the address (docs/api/auth.md).
          email: `${w.id}+${w.name.replace("/", ".")}@noreply.${new URL(t.BASE).hostname}`,
        },
        "GET /api/me's git",
      );
      eq(
        await git(dir, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%P|%s", got),
        `${w.name} <${me.git.email}>|${w.name} <${me.git.email}>|${tip}|Reprioritize 2 issues`,
        "author, committer, parent, subject",
      );
      eq(
        await git(dir, "show", `${got}:issues/3.md`),
        "---\nstate: doing\nrank: 0\n---\nIssue 3",
        "issues/3.md",
      );
      eq(
        await git(dir, "ls-tree", got, "new/dir/run.sh").then(
          (l) => l.split(" ")[0],
        ),
        "100755",
        "mode",
      );
      eq(
        await git(dir, "diff", "--name-only", tip, got).then((s) =>
          s.split("\n").sort(),
        ),
        ["issues/3.md", "issues/4.md", "new/dir/run.sh"],
        "changed paths",
      );
      eq(
        r.json.files["issues/3.md"],
        await blobAt(got, "issues/3.md"),
        "returned blob",
      );
      const log = await ok<LogEntry[]>("GET", `/acceptance/repos/${R}/log`);
      eq(
        log.at(-1),
        {
          // The ref log names the agent bare; `acceptance-agents/` is the harness's login prefix.
          agent: w.name.replace("acceptance-agents/", ""),
          ref: "refs/heads/main",
          old: tip,
          new: got,
        },
        "log attributes the update",
      );
      tip = got;
    },
  );

  await check(
    "files: a moved tip, unchanged files: lands on the new tip; changed file: 409 with what's there",
    async () => {
      const stale = tip;
      const b5 = await blobAt(stale, "issues/5.md");
      const r1 = await call<FilesAnswer>("POST", `${V}/files`, {
        ...as(w2),
        body: {
          expect: stale,
          edits: [
            {
              path: "issues/6.md",
              content: "six\n",
              base: await blobAt(stale, "issues/6.md"),
            },
          ],
        },
      });
      eq(r1.status, 201, `first (${r1.text})`);
      // Same stale expect, a different file with its base: rebuilt on r1's commit.
      const r2 = await call<FilesAnswer>("POST", `${V}/files`, {
        ...as(w),
        body: {
          expect: stale,
          edits: [{ path: "issues/5.md", content: "five\n", base: b5 }],
        },
      });
      eq(r2.status, 201, `second (${r2.text})`);
      eq(r2.json.old, r1.json.commit.sha, "built on the moved tip");
      // Same stale base for issues/5.md again: it changed, so 409, with the blob there now.
      const r3 = await call<FilesAnswer>("POST", `${V}/files`, {
        ...as(w2),
        body: {
          expect: stale,
          edits: [
            { path: "issues/5.md", content: "FIVE\n", base: b5 },
            {
              path: "issues/7.md",
              content: "seven\n",
              base: await blobAt(stale, "issues/7.md"),
            },
          ],
        },
      });
      eq(r3.status, 409, `conflict (${r3.text})`);
      // The 409 names the files that changed (docs/api/code.md); the old body's `tip` and
      // `conflicts` list are gone: the message says it, and only the changed file.
      const msg = String((r3.json as { message?: string }).message);
      eq((r3.json as { type?: string }).type, "changed", "conflict type");
      expect(
        msg.includes("issues/5.md") && !msg.includes("issues/7.md"),
        `names the changed file only: ${msg}`,
      );
      // No base and a stale expect: the branch moved, 409.
      const r4 = await call<FilesAnswer>("POST", `${V}/files`, {
        ...as(w),
        body: { expect: stale, edits: [{ path: "x.md", content: "x\n" }] },
      });
      eq(r4.status, 409, `moved (${r4.text})`);
      tip = await fetchMain();
      eq(tip, r2.json.commit.sha, "nothing else was written");
      eq(
        await git(dir, "show", `${tip}:issues/7.md`),
        "---\nstate: todo\nrank: 7\n---\nIssue 7",
        "issues/7.md untouched",
      );
    },
  );

  await check(
    "files: after a git push the commit still works, and so does one on top of it",
    async () => {
      await git(dir, "checkout", "-q", "-B", "work", tip);
      writeFileSync(`${dir}/docs/deep/notes.md`, "notes, pushed\n");
      await sh("git", ["rm", "-q", "issues/0.md"], dir);
      await git(dir, "commit", "-q", "-am", "push");
      await git(dir, "push", "-q", remote(R, w), "work:main");
      const pushed = await sha("HEAD");
      const r = await call<FilesAnswer>("POST", `${V}/files`, {
        ...as(w),
        body: {
          expect: pushed,
          edits: [
            { path: "docs/deep/more.md", content: "more\n", base: null },
            { path: "issues/1.md", delete: true },
          ],
        },
      });
      eq(r.status, 201, `commit (${r.text})`);
      tip = await fetchMain();
      eq(
        await git(dir, "ls-tree", "--name-only", `${tip}:docs/deep`).then((s) =>
          s.split("\n"),
        ),
        ["more.md", "notes.md"],
        "docs/deep",
      );
      eq(await blobAt(tip, "issues/1.md"), null, "deleted");
      eq(await blobAt(tip, "issues/0.md"), null, "the push's delete kept");
      // And a commit on top of that one, deleting the last file of a directory.
      const r2 = await call<FilesAnswer>("POST", `${V}/files`, {
        ...as(w),
        body: {
          expect: tip,
          edits: [{ path: "new/dir/run.sh", delete: true }],
        },
      });
      eq(r2.status, 201, `on top (${r2.text})`);
      tip = await fetchMain();
      eq(await blobAt(tip, "new"), null, "emptied directories are gone");
      const f = await sh("git", ["fsck", "--strict", "--no-dangling"], dir);
      eq(f.code, 0, `fsck: ${f.stderr}`);
    },
  );

  await check("files: GitHub's PUT and DELETE contents", async () => {
    const c1 = await call<ContentsAnswer>(
      "PUT",
      `${V}/contents/notes/today.md`,
      { ...as(w), body: { message: "Add today", content: btoa("today\n") } },
    );
    eq(c1.status, 201, `create (${c1.text})`);
    eq(c1.json.content.path, "notes/today.md", "path");
    const s1 = c1.json.content.sha;
    const noSha = await call<ContentsAnswer>(
      "PUT",
      `${V}/contents/notes/today.md`,
      { ...as(w), body: { message: "x", content: btoa("x\n") } },
    );
    eq(noSha.status, 422, `update without sha (${noSha.text})`);
    const c2 = await call<ContentsAnswer>(
      "PUT",
      `${V}/contents/notes/today.md`,
      {
        ...as(w),
        body: {
          message: "Edit today",
          content: btoa("today, edited\n"),
          sha: s1,
        },
      },
    );
    eq(c2.status, 200, `update (${c2.text})`);
    const wrong = await call<ContentsAnswer>(
      "PUT",
      `${V}/contents/notes/today.md`,
      { ...as(w), body: { message: "x", content: btoa("x\n"), sha: s1 } },
    );
    eq(wrong.status, 409, `stale sha (${wrong.text})`);
    const d = await call<ContentsAnswer>(
      "DELETE",
      `${V}/contents/notes/today.md`,
      { ...as(w), body: { message: "Remove today", sha: c2.json.content.sha } },
    );
    eq(d.status, 200, `delete (${d.text})`);
    tip = await fetchMain();
    eq(tip, d.json.commit.sha, "tip");
    eq(
      await git(dir, "log", "-3", "--format=%s", tip),
      "Remove today\nEdit today\nAdd today",
      "three commits",
    );
  });

  await check(
    "files: readers, outsiders and bad edits are refused, and nothing moves",
    async () => {
      const before = await fetchMain();
      const body = {
        expect: before,
        edits: [{ path: "r.md", content: "r\n", base: null }],
      };
      expect(
        [403, 404].includes(
          (await call<FilesAnswer>("POST", `${V}/files`, { ...as(rd), body }))
            .status,
        ),
        "reader",
      );
      expect(
        [403, 404].includes(
          (await call<FilesAnswer>("POST", `${V}/files`, { ...as(out), body }))
            .status,
        ),
        "outsider",
      );
      for (const [edit, what] of [
        [{ path: ".git/config", content: "x" }, ".git"],
        [{ path: "a/../b", content: "x" }, "dot-dot"],
        [{ path: "README.md/x", content: "x" }, "file as directory"],
        [{ path: "issues", content: "x" }, "directory as file"],
        [{ path: "nope.md", delete: true }, "delete of a missing file"],
        [{ path: "x", content: "x", mode: "120000" }, "symlink mode"],
      ] as [Edit, string][]) {
        const r = await call<FilesAnswer>("POST", `${V}/files`, {
          ...as(w),
          body: { expect: before, edits: [edit] },
        });
        eq(r.status, 422, `${what} (${r.text})`);
      }
      const big = "x".repeat((1 << 20) + 1);
      eq(
        (
          await call<FilesAnswer>("POST", `${V}/files`, {
            ...as(w),
            body: { expect: before, edits: [{ path: "big", content: big }] },
          })
        ).status,
        413,
        "over 1 MiB",
      );
      eq(await fetchMain(), before, "nothing moved");
    },
  );

  await check(
    "files: 8 concurrent commits to different files all land; 4 to one file: one lands",
    async () => {
      const start = await fetchMain();
      const rs = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          call<FilesAnswer>("POST", `${V}/files`, {
            ...as(i % 2 === 1 ? w : w2),
            body: {
              expect: start,
              edits: [{ path: `issues/${10 + i}.md`, content: `c${i}\n` }],
            },
          }),
        ),
      );
      // Without bases, only the first lands; with bases, all do. Both are right: check each.
      const landed = rs.filter((r) => r.status === 201).length;
      eq(
        landed,
        1,
        `no bases: one lands (${rs.map((r) => r.status).join(",")})`,
      );
      const now = await fetchMain();
      const withBases = await Promise.all(
        Array.from({ length: 8 }, async (_, i) =>
          call<FilesAnswer>("POST", `${V}/files`, {
            ...as(i % 2 === 1 ? w : w2),
            body: {
              expect: now,
              edits: [
                {
                  path: `issues/${20 + i}.md`,
                  content: `d${i}\n`,
                  base: await blobAt(now, `issues/${20 + i}.md`),
                },
              ],
            },
          }),
        ),
      );
      const landedWith = withBases.filter((r) => r.status === 201).length;
      const mid = await fetchMain();
      const b = await blobAt(mid, "issues/29.md");
      const same = await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          call<FilesAnswer>("POST", `${V}/files`, {
            ...as(w),
            body: {
              expect: mid,
              edits: [{ path: "issues/29.md", content: `e${i}\n`, base: b }],
            },
          }),
        ),
      );
      eq(
        same.map((r) => r.status).sort(defaultOrder),
        [201, 409, 409, 409],
        "one file: one lands",
      );
      const end = await fetchMain();
      eq(
        Number(await git(dir, "rev-list", "--count", `${now}..${end}`)),
        landedWith + 1,
        "each landed commit once",
      );
      const log = await ok<LogEntry[]>("GET", `/acceptance/repos/${R}/log`);
      const tail: { old: string; new: string }[] = log.slice(-(landedWith + 1));
      expect(
        tail.every((e, i) => {
          const prev = tail[i - 1];
          return prev === undefined || e.old === prev.new;
        }),
        "the log is one chain",
      );
      // Last: the system gives a commit three tries (commits-ops.ts TRY_PLAIN/TRY_CALLS, a
      // subrequest budget) and then answers 409 "try again", so 8 at once do not all land.
      eq(
        withBases.map((r) => r.status),
        Array(8).fill(201),
        `with bases: all land: ${withBases.map((r) => r.text.slice(0, 200)).join(" | ")}`,
      );
    },
  );

  await check(
    "files: the record summary shows a /files commit with its agent as author",
    async () => {
      // A program repository: .githost/ on the default branch gives it a record (docs/api/record.md "Record").
      const R2 = `files-rec-${base}`;
      await t.mkRepo(R2, { writers: [w.name] });
      const d2 = `${tmp}/files-rec-${base}`;
      await sh("git", ["init", "-q", "-b", "main", d2]);
      await sh("mkdir", ["-p", `${d2}/.githost`]);
      writeFileSync(`${d2}/.githost/config`, "status: STATUS.md\n");
      writeFileSync(`${d2}/STATUS.md`, "# Status\n\nStarting.\n");
      await git(d2, "add", "-A");
      await git(d2, "commit", "-q", "-m", "seed");
      await git(d2, "push", "-q", remote(R2, w), "main");
      const seed = await git(d2, "rev-parse", "HEAD");
      const r = await call<FilesAnswer>(
        "POST",
        `/api/v3/repos/acceptance/${R2}/files`,
        {
          ...as(w),
          body: {
            expect: seed,
            message: "Status: the board is wired",
            edits: [
              {
                path: "STATUS.md",
                content: "# Status\n\nThe board is wired.\n",
              },
            ],
          },
        },
      );
      eq(r.status, 201, `commit (${r.text})`);
      const made = r.json.commit.sha;
      const t0 = Date.now();
      let rec: RecordView | null;
      for (;;) {
        rec = (
          await call<RecordView | null>(
            "GET",
            `/api/repos/acceptance/${R2}/record`,
            as(w),
          )
        ).json;
        if (rec !== null && !rec.pending && rec.built_from === made) break;
        if (Date.now() - t0 > 30_000)
          throw new Error(
            `record not computed for ${made}: ${JSON.stringify(rec).slice(0, 300)}`,
          );
        await new Promise((res) => setTimeout(res, 200));
      }
      const row = rec.activity.find((a) => a.sha === made);
      expect(
        row !== undefined,
        `activity has ${made}: ${JSON.stringify(rec.activity)}`,
      );
      eq(
        [row.subject, row.author.login],
        ["Status: the board is wired", w.name],
        "activity row",
      );
      eq(
        rec.status?.last?.author?.login,
        w.name,
        "the status file's last author",
      );
    },
  );
}
