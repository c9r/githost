// Kept tips (docs/api/archived-refs.md): every tip a deletion or a non-fast-forward update replaces
// stays restorable for RESTORE_WINDOW_DAYS, whatever the branch's protection says, so work a writer
// (an agent) pushes away comes back with one call. Kept tips are never advertised, listed or
// pushed to; restoring one is a ref update like any push, and keeps the tip it replaces in turn.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Helpers } from "./types.ts";

interface Kept {
  name: string;
  ref: string;
  sha: string;
  archived_at: string;
  expires_at: string;
  reason: string | null;
  archived_by: { login: string; type: string } | null;
}
interface Restored {
  ref: string;
  sha: string;
}
/** GitHub's repository activity: one ref update from the ref log. */
interface LogRow {
  ref: string;
  before: string | null;
  after: string | null;
  activity_type: string;
}

export async function run(t: Helpers) {
  const expect: Helpers["expect"] = t.expect;
  const { check, eq, ok, call, git, mk, bearer, remote, tmp, R } = t;
  const wri = await mk("ar-wri");
  const rdr = await mk("ar-rdr");
  const repo = `ar-${R}`;
  await t.mkRepo(repo, { writers: [wri.name], readers: [rdr.name] });
  const v3 = (p: string) => `/api/v3/repos/acceptance/${repo}${p}`;
  const work = join(tmp, "ar-work");
  mkdirSync(work, { recursive: true });
  await git(work, "init", "-q", "-b", "main");
  await git(work, "config", "user.email", "w@example.com");
  await git(work, "config", "user.name", "w");
  await git(work, "remote", "add", "origin", remote(repo, wri));
  const commit = async (file: string, text: string): Promise<string> => {
    writeFileSync(join(work, file), text);
    await git(work, "add", file);
    await git(work, "commit", "-q", "-m", file);
    return (await git(work, "rev-parse", "HEAD")).trim();
  };
  const kept = async (ref: string, as = wri) =>
    ok<Kept[]>("GET", v3(`/archived-refs?ref=${encodeURIComponent(ref)}`), {
      auth: bearer(as),
    });

  const first = await commit("a.txt", "first\n");
  const second = await commit("b.txt", "second\n");
  await git(work, "push", "-q", "origin", "main");

  await check("archive: a fast-forward keeps nothing", async () => {
    await commit("c.txt", "third\n");
    await git(work, "push", "-q", "origin", "main");
    eq(await kept("refs/heads/main"), [], "kept after a fast-forward");
    await git(work, "reset", "-q", "--hard", second);
  });

  let lost = "";
  await check(
    "archive: a force push keeps the tip it replaced, hidden from clients",
    async () => {
      lost = (await git(work, "ls-remote", "origin", "refs/heads/main")).split(
        "\t",
      )[0]!;
      await git(work, "reset", "-q", "--hard", first);
      await commit("d.txt", "rewritten\n");
      await git(work, "push", "-q", "--force", "origin", "main");
      const k = await kept("refs/heads/main");
      eq(
        k.map((x) => [x.ref, x.sha]),
        [["refs/heads/main", lost]],
        "kept tips",
      );
      const tip = k[0]!;
      eq(
        [tip.reason, tip.archived_by?.login, tip.archived_by?.type],
        ["force_push", wri.name, "Bot"],
        "what replaced it, and who",
      );
      // The update's activity row names the tip it replaced; the branch's own activity reads it.
      const log = await ok<LogRow[]>(
        "GET",
        v3(`/activity?ref=refs/heads/main&per_page=5`),
        { auth: bearer(wri) },
      );
      expect(
        log.every((r) => r.ref === "refs/heads/main"),
        "one ref's log",
      );
      eq(
        [log[0]?.before, log[0]?.activity_type],
        [lost, "force_push"],
        "the force push's row",
      );
      eq(
        log.at(-1)?.activity_type,
        "branch_creation",
        "a creation kept nothing",
      );
      expect(
        /^refs\/archive\/heads\/main\/\d{8}T\d{6}Z-\d+$/.test(tip.name),
        `name ${tip.name}`,
      );
      eq(
        Date.parse(tip.expires_at) - Date.parse(tip.archived_at),
        90 * 86_400_000,
        "kept 90 days",
      );
      // Never advertised, never in the REST lists.
      const adv = await git(work, "ls-remote", "origin");
      expect(!adv.includes("refs/archive/"), `advertised: ${adv}`);
      const refs = await ok<{ ref: string }[]>("GET", v3("/git/refs"), {
        auth: bearer(wri),
      });
      expect(
        !refs.some((r) => r.ref.startsWith("refs/archive/")),
        "listed in /refs",
      );
      const branches = await ok<{ name: string }[]>("GET", v3("/branches"), {
        auth: bearer(wri),
      });
      eq(
        branches.map((b) => b.name),
        ["main"],
        "branches",
      );
    },
  );

  await check("archive: nobody pushes to refs/archive/", async () => {
    const r = await git(
      work,
      "push",
      "origin",
      `${first}:refs/archive/heads/x/20260101T000000Z`,
    ).then(
      () => "pushed",
      (e: unknown) => String(e),
    );
    expect(
      r !== "pushed" && r.includes("kept by the server"),
      `push to refs/archive: ${r}`,
    );
  });

  await check(
    "archive: a deleted branch is kept; a reader neither sees nor restores it",
    async () => {
      await git(work, "push", "-q", "origin", `${second}:refs/heads/topic`);
      await git(work, "push", "-q", "origin", "--delete", "topic");
      // Only someone who can write there sees the list (docs/api/archived-refs.md), so a reader
      // is refused where the old gateway let them look.
      const seen = await call(
        "GET",
        v3("/archived-refs?ref=refs%2Fheads%2Ftopic"),
        {
          auth: bearer(rdr),
        },
      );
      eq(seen.status, 403, `reader lists: ${seen.text}`);
      const k = await kept("refs/heads/topic");
      eq(
        k.map((x) => x.sha),
        [second],
        "kept after deletion",
      );
      eq(k[0]?.reason, "deletion", "reason");
      // The branches page's "deleted branches": one call, the ref's latest kept tip.
      const gone = await ok<Kept[]>("GET", v3("/archived-refs?deleted=1"), {
        auth: bearer(wri),
      });
      eq(
        gone.map((x) => [x.ref, x.sha, x.reason, x.archived_by?.login]),
        [["refs/heads/topic", second, "deletion", wri.name]],
        "deleted refs",
      );
      const r = await call("POST", v3("/archived-refs/restore"), {
        auth: bearer(rdr),
        body: { archive: k[0]!.name },
      });
      eq(r.status, 403, `reader restores: ${r.text}`);
    },
  );

  await check(
    "archive: a writer restores a deleted branch, and the log says so",
    async () => {
      const [k] = await kept("refs/heads/topic");
      const r = await ok<Restored>("POST", v3("/archived-refs/restore"), {
        auth: bearer(wri),
        body: { archive: k!.name },
      });
      eq(r, { ref: "refs/heads/topic", sha: second }, "restored");
      const adv = await git(work, "ls-remote", "origin", "refs/heads/topic");
      eq(adv.split("\t")[0], second, "topic is back");
      eq(
        await ok<Kept[]>("GET", v3("/archived-refs?deleted=1"), {
          auth: bearer(wri),
        }),
        [],
        "no longer deleted",
      );
      const log = await ok<LogRow[]>("GET", v3("/activity?per_page=1"), {
        auth: bearer(wri),
      });
      eq([log[0]?.ref, log[0]?.after], ["refs/heads/topic", second], "logged");
    },
  );

  await check(
    "archive: restoring over a tip keeps that tip too, so a restore can be undone",
    async () => {
      const before = (
        await git(work, "ls-remote", "origin", "refs/heads/main")
      ).split("\t")[0]!;
      const [k] = await kept("refs/heads/main");
      await ok<Restored>("POST", v3("/archived-refs/restore"), {
        auth: bearer(wri),
        body: { archive: k!.name },
      });
      const after = (
        await git(work, "ls-remote", "origin", "refs/heads/main")
      ).split("\t")[0];
      eq(after, lost, "main restored");
      const now = await kept("refs/heads/main");
      expect(
        now.some((x) => x.sha === before),
        "the replaced tip is kept",
      );
      // A restore to a new branch, from the same kept tip.
      const r = await ok<Restored>("POST", v3("/archived-refs/restore"), {
        auth: bearer(wri),
        body: { archive: k!.name, ref: "refs/heads/rescued" },
      });
      eq(r, { ref: "refs/heads/rescued", sha: lost }, "restored elsewhere");
      const taken = await call("POST", v3("/archived-refs/restore"), {
        auth: bearer(wri),
        body: {
          archive: (await kept("refs/heads/main"))[0]!.name,
          ref: "refs/heads/topic",
        },
      });
      eq(taken.status, 422, `over another existing branch: ${taken.text}`);
      const missing = await call("POST", v3("/archived-refs/restore"), {
        auth: bearer(wri),
        body: { archive: "refs/archive/heads/none/20260101T000000Z" },
      });
      eq(missing.status, 404, "an unknown kept tip");
    },
  );
}
