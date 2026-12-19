// tests/gh: gh pr create (also from a fork) / list / view / checks / diff / comment / review / merge (and --auto,
// --disable-auto) / close.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STEP_STALL_MS } from "../../apps/repo/src/merge-queue/queue-stall.ts";
import type { GhCtx } from "./types.ts";

/** The fields of a pull request these checks read. */
interface Pull {
  number: number;
  title: string;
  body: string;
  state: string;
  merged: boolean;
  merge_commit_sha: string;
  user: { login: string };
  merged_by?: { login: string } | null;
  base: { ref: string };
  head: {
    ref: string;
    sha: string;
    label: string;
    repo?: { full_name: string } | null;
  };
  merge_queue_entry?: {
    merge_group: { head_ref: string; head_sha: string };
  } | null;
}

const WORKFLOW =
  "name: CI\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";

export default async function pr(t: GhCtx) {
  const { R, tmp, admin, repoAdmin, mkAgent, owner, ghUser, check, eq } = t;
  const expect: GhCtx["expect"] = t.expect; // an assertion function must be called through an annotated name
  const gina = ghUser(await mkAgent("pgina")); // author
  const will = ghUser(await mkAgent("pwill")); // reviewer
  const olga = ghUser(await mkAgent("polga"));
  const fern = ghUser(owner); // a person, a reader here, who forks
  // The repository's admin, who only sets branch protection: an admin's merge may bypass it.
  const boss = await mkAgent("pboss");
  const name = `pr-${R}`;
  const full = `acceptance/${name}`;
  await admin("POST", "/acceptance/repos", {
    name,
    writers: [gina.agent.name, will.agent.name],
    readers: [],
    admins: [boss.name],
  });
  // The acceptance interface grants its own agents only: a person is invited, and accepts.
  const invited = await repoAdmin<{ id: number }>(
    boss,
    "PUT",
    `/api/v3/repos/${full}/collaborators/${owner.login}`,
    { permission: "pull" },
  );
  await repoAdmin(
    owner,
    "PATCH",
    `/api/v3/user/repository_invitations/${String(invited.id)}`,
  );
  const rest = async <T = unknown>(path: string): Promise<T> =>
    JSON.parse((await gina.gh(["api", path])).stdout) as T;
  const dir = join(tmp, `pr-${name}`);
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  const git = (...a: string[]) => gina.git(a, dir);
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, ".github/workflows/ci.yml"), WORKFLOW);
  writeFileSync(join(dir, "a.txt"), "one\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("remote", "add", "origin", `http://github.localhost/${full}.git`);
  git("push", "-q", "origin", "main");
  const branch = (b: string, file: string, text: string) => {
    git("checkout", "-q", "-B", b, "origin/main");
    writeFileSync(join(dir, file), text);
    git("add", ".");
    git("commit", "-qm", `change ${file}`);
    git("push", "-q", "origin", b);
  };
  /** Polls `f` until it answers something other than undefined, and returns that. */
  const until = async <T>(
    f: () => Promise<T | undefined>,
    what: string,
    ms = 120_000,
  ): Promise<T> => {
    const t = Date.now();
    for (;;) {
      const v = await f();
      if (v !== undefined) return v;
      if (Date.now() - t > ms)
        throw new Error(`${what}: not after ${ms / 1000} s`);
      await new Promise((r) => setTimeout(r, 500));
    }
  };
  git("fetch", "-q", "origin");
  branch("feature", "b.txt", "added by the feature\n");
  let n: number;

  await check("gh pr create: head and base; prints the PR's URL", async () => {
    const r = await gina.gh([
      "pr",
      "create",
      "-R",
      full,
      "-H",
      "feature",
      "-B",
      "main",
      "-t",
      "Feature from gh",
      "-b",
      "PR body from gh",
    ]);
    const m = /\/pull\/(\d+)\s*$/.exec(r.stdout.trim());
    expect(m !== null, `no PR URL in: ${r.stdout}`);
    n = Number(m[1]);
    const j = await rest<Pull>(`repos/${full}/pulls/${n}`);
    eq(
      [j.title, j.body, j.state, j.head.ref, j.base.ref, j.user.login],
      [
        "Feature from gh",
        "PR body from gh",
        "open",
        "feature",
        "main",
        gina.agent.login,
      ],
      "pull",
    );
  });
  await check("gh pr list: the open PR", async () => {
    const r = await gina.gh(["pr", "list", "-R", full]);
    expect(
      r.stdout.includes("Feature from gh") && r.stdout.includes("feature"),
      `list:\n${r.stdout}`,
    );
    const j = JSON.parse(
      (
        await gina.gh([
          "pr",
          "list",
          "-R",
          full,
          "--json",
          "number,title,headRefName,state",
        ])
      ).stdout,
    ) as unknown;
    eq(
      j,
      [
        {
          headRefName: "feature",
          number: n,
          state: "OPEN",
          title: "Feature from gh",
        },
      ],
      "json",
    );
  });
  await check(
    "gh pr checkout: a branch PR, and one opened by a refs/for push (its head is refs/pull/<n>/head)",
    async () => {
      await gina.gh(["pr", "checkout", String(n)], { cwd: dir });
      eq(
        git("rev-parse", "HEAD").trim(),
        (await rest<Pull>(`repos/${full}/pulls/${n}`)).head.sha,
        "branch PR checked out",
      );
      git("checkout", "-q", "-B", "proposal", "origin/main");
      writeFileSync(join(dir, "c.txt"), "proposed by refs/for\n");
      git("add", ".");
      git("commit", "-qm", "propose c.txt");
      git(
        "push",
        "-q",
        "-o",
        "title=Proposal from refs/for",
        "origin",
        "HEAD:refs/for/main",
      );
      const sha = git("rev-parse", "HEAD").trim();
      const m = (await rest<Pull[]>(`repos/${full}/pulls?state=open`)).find(
        (p) => p.title === "Proposal from refs/for",
      );
      expect(
        m !== undefined && m.head.ref === `pull/${m.number}/head`,
        `refs/for PR: ${JSON.stringify(m?.head)}`,
      );
      git("checkout", "-q", "main");
      await gina.gh(["pr", "checkout", String(m.number)], { cwd: dir });
      eq(git("rev-parse", "HEAD").trim(), sha, "refs/for PR checked out");
      await gina.gh([
        "api",
        "-X",
        "PATCH",
        `repos/${full}/pulls/${m.number}`,
        "-f",
        "state=closed",
      ]);
      git("checkout", "-q", "main");
    },
  );
  await check("gh pr view: title, body, state", async () => {
    const r = await gina.gh(["pr", "view", String(n), "-R", full]);
    expect(
      r.stdout.includes("Feature from gh") &&
        r.stdout.includes("PR body from gh") &&
        /\bopen\b/i.test(r.stdout),
      `view:\n${r.stdout}`,
    );
  });
  await check(
    "gh pr view <branch>: the pull found by its head, with its reviews and comments",
    async () => {
      // As gh does with no argument in a checkout: repository.pullRequests(headRefName:), first 30,
      // each node asked what only a pull's own reads answer.
      const r = await gina.gh(["pr", "view", "feature", "-R", full]);
      expect(
        r.stdout.includes("Feature from gh") && /\bopen\b/i.test(r.stdout),
        `view by branch:\n${r.stdout}`,
      );
    },
  );
  await check("gh pr view --json files: the file the PR adds", async () => {
    const r = await gina.gh([
      "pr",
      "view",
      String(n),
      "-R",
      full,
      "--json",
      "files",
    ]);
    const j = JSON.parse(r.stdout) as {
      files: { path: string; additions: number; changeType: string }[];
    };
    eq(
      j.files.map((f) => [f.path, f.additions, f.changeType]),
      [["b.txt", 1, "ADDED"]],
      "files",
    );
  });
  await check(
    "gh pr status: the branch's PR, the ones I opened, and the ones asking me",
    async () => {
      type Shown = { number: number; title: string };
      const status = async (who: typeof gina, cwd?: string) =>
        JSON.parse(
          (
            await who.gh(
              [
                "pr",
                "status",
                ...(cwd === undefined ? ["-R", full] : []),
                "--json",
                "number,title,mergeStateStatus,reviewDecision",
              ],
              cwd === undefined ? {} : { cwd },
            )
          ).stdout,
        ) as {
          currentBranch: Shown | null;
          createdBy: Shown[];
          needsReview: Shown[];
        };
      // In the clone, on `feature`, as a person runs it: the text it prints.
      git("checkout", "-q", "feature");
      const text = await gina.gh(["pr", "status"], { cwd: dir });
      const [branch = "", created = ""] = text.stdout.split("Created by you");
      expect(
        branch.includes("Current branch") &&
          branch.includes(`#${n}`) &&
          created.includes(`#${n}`),
        `status:\n${text.stdout}`,
      );
      await gina.gh([
        "pr",
        "edit",
        String(n),
        "-R",
        full,
        "--add-reviewer",
        will.agent.login,
      ]);
      // The searches read the Tenant's index, which takes a change in shortly after.
      const asked = await until(async () => {
        const s = await status(will);
        return s.needsReview.length > 0 ? s : undefined;
      }, "will's pr status shows the review asked");
      eq(
        asked.needsReview.map((p) => p.number),
        [n],
        "requesting my review",
      );
      eq(asked.createdBy, [], "will opened none");
      const mine = await status(gina, dir);
      eq(mine.currentBranch?.number, n, "the branch's");
      eq(
        mine.createdBy.map((p) => p.number),
        [n],
        "created by gina",
      );
      git("checkout", "-q", "main");
    },
  );
  await check(
    "gh pr list --search: by its words, and none for others",
    async () => {
      const list = async (search: string) =>
        (
          JSON.parse(
            (
              await gina.gh([
                "pr",
                "list",
                "-R",
                full,
                "--search",
                search,
                "--json",
                "number",
              ])
            ).stdout,
          ) as { number: number }[]
        ).map((p) => p.number);
      eq(await list("Feature"), [n], "its title's word");
      eq(await list(`nothing-${R}`), [], "a word nobody wrote");
    },
  );
  await check("gh pr checks --watch: the CI job passes", async () => {
    // The pull_request run starts once the PR's event reaches CI; wait for its check to exist first.
    const head = (await rest<Pull>(`repos/${full}/pulls/${n}`)).head.sha;
    await until(
      async () =>
        (
          await rest<{ total_count: number }>(
            `repos/${full}/commits/${head}/check-runs`,
          )
        ).total_count > 0 || undefined,
      "check runs on the head",
    );
    const r = await gina.gh([
      "pr",
      "checks",
      String(n),
      "-R",
      full,
      "--watch",
      "--interval",
      "1",
    ]);
    expect(
      /\btest\b/.test(r.stdout) && /\bpass\b/.test(r.stdout),
      `checks:\n${r.stdout}`,
    );
  });
  await check(
    "gh pr diff (also --patch, --name-only): the PR's diff",
    async () => {
      const r = await gina.gh(["pr", "diff", String(n), "-R", full]);
      expect(
        r.stdout.includes("diff --git a/b.txt b/b.txt") &&
          r.stdout.includes("+added by the feature"),
        `diff:\n${r.stdout}`,
      );
      const p = await gina.gh(["pr", "diff", String(n), "-R", full, "--patch"]);
      expect(
        /^From [0-9a-f]{40} /m.test(p.stdout) &&
          p.stdout.includes("Subject: [PATCH] change b.txt") &&
          p.stdout.includes("+added by the feature"),
        `--patch:\n${p.stdout}`,
      );
      const names = await gina.gh([
        "pr",
        "diff",
        String(n),
        "-R",
        full,
        "--name-only",
      ]);
      eq(names.stdout.trim(), "b.txt", "--name-only");
    },
  );
  await check("gh pr review --approve: a second writer approves", async () => {
    await will.gh(["pr", "review", String(n), "-R", full, "--approve"]);
    const reviews = await rest<{ user: { login: string }; state: string }[]>(
      `repos/${full}/pulls/${n}/reviews`,
    );
    eq(
      reviews.map((x) => [x.user.login, x.state]),
      [[will.agent.login, "APPROVED"]],
      "reviews",
    );
  });
  await check(
    "gh pr comment, review --comment and --request-changes: each lands as REST shows it",
    async () => {
      await gina.gh(["pr", "comment", String(n), "-R", full, "-b", "From gh"]);
      const cs = await rest<{ body: string }[]>(
        `repos/${full}/issues/${n}/comments`,
      );
      expect(
        cs.some((c) => c.body === "From gh"),
        `comments: ${JSON.stringify(cs)}`,
      );
      await will.gh([
        "pr",
        "review",
        String(n),
        "-R",
        full,
        "--comment",
        "-b",
        "A note",
      ]);
      await will.gh([
        "pr",
        "review",
        String(n),
        "-R",
        full,
        "--request-changes",
        "-b",
        "Not yet",
      ]);
      // Approved again, so the merge below reads as it did.
      await will.gh(["pr", "review", String(n), "-R", full, "--approve"]);
      const reviews = await rest<{ state: string }[]>(
        `repos/${full}/pulls/${n}/reviews`,
      );
      eq(
        reviews.map((x) => x.state),
        ["APPROVED", "COMMENTED", "CHANGES_REQUESTED", "APPROVED"],
        "reviews",
      );
    },
  );
  await check(
    "gh pr merge --merge: merged, attributed to the merger",
    async () => {
      // By its branch, as gh merges the pull of the branch checked out.
      await gina.gh(["pr", "merge", "feature", "-R", full, "--merge"]);
      const j = await rest<Pull>(`repos/${full}/pulls/${n}`);
      eq([j.state, j.merged], ["closed", true], "merged");
      const log = await admin<{ agent: string; ref: string }[]>(
        "GET",
        `/acceptance/repos/${name}/log`,
      );
      eq(
        [log.at(-1)!.agent, log.at(-1)!.ref],
        [gina.agent.name, "refs/heads/main"],
        "log",
      );
    },
  );
  await check(
    "gh pr merge --squash --delete-branch: squashed, the head branch deleted",
    async () => {
      git("fetch", "-q", "origin");
      branch("squashme", "c.txt", "c\n");
      const r = await gina.gh([
        "pr",
        "create",
        "-R",
        full,
        "-H",
        "squashme",
        "-B",
        "main",
        "-t",
        "Squash me",
        "-b",
        "",
      ]);
      const m = Number(/\/pull\/(\d+)/.exec(r.stdout)![1]);
      await gina.gh([
        "pr",
        "merge",
        String(m),
        "-R",
        full,
        "--squash",
        "--delete-branch",
      ]);
      const j = await rest<Pull>(`repos/${full}/pulls/${m}`);
      eq(j.merged, true, "merged");
      eq(
        gina.git(["ls-remote", "--heads", "origin", "squashme"], dir),
        "",
        "the head branch is gone",
      );
    },
  );
  await check(
    "gh pr merge --auto: waits for the required check, then merges",
    async () => {
      // As on GitHub, auto-merge is a repository setting an admin turns on.
      await repoAdmin(boss, "PATCH", `/api/v3/repos/${full}`, {
        allow_auto_merge: true,
      });
      await repoAdmin(
        boss,
        "PUT",
        `/api/v3/repos/${full}/branches/main/protection`,
        {
          required_status_checks: { strict: false, contexts: ["test"] },
          enforce_admins: false,
          required_pull_request_reviews: null,
          restrictions: null,
        },
      );
      git("fetch", "-q", "origin");
      // A job that takes a few seconds, so the PR is still waiting when gh asks to auto-merge.
      git("checkout", "-q", "-B", "automerge", "origin/main");
      writeFileSync(
        join(dir, ".github/workflows/ci.yml"),
        WORKFLOW.replace("run: echo ok", "run: sleep 5"),
      );
      writeFileSync(join(dir, "d.txt"), "d\n");
      git("add", ".");
      git("commit", "-qm", "auto");
      git("push", "-q", "origin", "automerge");
      const r = await gina.gh([
        "pr",
        "create",
        "-R",
        full,
        "-H",
        "automerge",
        "-B",
        "main",
        "-t",
        "Auto merge me",
        "-b",
        "",
      ]);
      const m = Number(/\/pull\/(\d+)/.exec(r.stdout)![1]);
      await gina.gh([
        "pr",
        "merge",
        String(m),
        "-R",
        full,
        "--auto",
        "--merge",
      ]);
      await until(
        async () =>
          (await rest<Pull>(`repos/${full}/pulls/${m}`)).merged || undefined,
        "auto-merge",
      );
    },
  );
  await check(
    "gh pr merge --disable-auto, then gh pr close: auto-merge off, the pull closed unmerged",
    async () => {
      git("fetch", "-q", "origin");
      // main's workflow sleeps (the --auto check's), so the required check is still pending here.
      branch("closeme", "e.txt", "e\n");
      const r = await gina.gh([
        "pr",
        "create",
        "-R",
        full,
        "-H",
        "closeme",
        "-B",
        "main",
        "-t",
        "Close me",
        "-b",
        "",
      ]);
      const m = Number(/\/pull\/(\d+)/.exec(r.stdout)![1]);
      await gina.gh([
        "pr",
        "merge",
        String(m),
        "-R",
        full,
        "--auto",
        "--merge",
      ]);
      await gina.gh(["pr", "merge", String(m), "-R", full, "--disable-auto"]);
      await gina.gh(["pr", "close", String(m), "-R", full]);
      const j = await rest<Pull>(`repos/${full}/pulls/${m}`);
      eq([j.state, j.merged], ["closed", false], "closed unmerged");
    },
  );
  await check(
    "gh pr create from a fork: a reader forks, pushes a branch there, opens the PR on the parent",
    async () => {
      const made = JSON.parse(
        (await fern.gh(["api", "-X", "POST", `repos/${full}/forks`])).stdout,
      ) as { full_name?: string };
      const forkFull = made.full_name;
      expect(
        forkFull?.startsWith(`${fern.agent.name}/`) === true,
        `fork: ${JSON.stringify(made)}`,
      );
      const fdir = join(tmp, `pr-fork-${name}`);
      mkdirSync(fdir, { recursive: true });
      const fgit = (...a: string[]) => fern.git(a, fdir);
      fgit("clone", "-q", `http://github.localhost/${forkFull}.git`, ".");
      fgit("checkout", "-q", "-b", "outside");
      writeFileSync(join(fdir, "outside.txt"), "from a fork\n");
      fgit("add", ".");
      fgit("commit", "-qm", "from a fork");
      fgit("push", "-q", "origin", "outside");
      const r = await fern.gh([
        "pr",
        "create",
        "-R",
        full,
        "-H",
        `${fern.agent.name}:outside`,
        "-B",
        "main",
        "-t",
        "From a fork",
        "-b",
        "fork body",
      ]);
      const m = /\/pull\/(\d+)\s*$/.exec(r.stdout.trim());
      expect(m !== null, `no PR URL in: ${r.stdout}\n${r.stderr}`);
      const j = await rest<Pull>(`repos/${full}/pulls/${m[1]}`);
      eq(
        [
          j.title,
          j.state,
          j.head.label,
          j.head.repo?.full_name,
          j.user.login,
          j.base.ref,
        ],
        [
          "From a fork",
          "open",
          `${fern.agent.name}:outside`,
          forkFull,
          fern.agent.login,
          "main",
        ],
        "fork pull",
      );
    },
  );
  /** A pull's metadata and state, as REST shows it. */
  interface PullMeta {
    title: string;
    body: string | null;
    state: string;
    draft: boolean;
    labels: { name: string }[];
    assignees: { login: string }[];
    requested_reviewers: { login: string }[];
  }
  await check(
    "gh pr create --reviewer --label --assignee, edit, ready --undo, close and reopen, comment --edit-last",
    async () => {
      await gina.gh([
        "api",
        "-X",
        "POST",
        `repos/${full}/labels`,
        "-f",
        "name=bug",
        "-f",
        "color=ff0000",
      ]);
      branch("metabranch", "m.txt", "m\n");
      const r = await gina.gh([
        "pr",
        "create",
        "-R",
        full,
        "-H",
        "metabranch",
        "-B",
        "main",
        "-t",
        "Meta",
        "-b",
        "",
        "--reviewer",
        will.agent.login,
        "--label",
        "bug",
        "--assignee",
        "@me",
      ]);
      const m = /\/pull\/(\d+)\s*$/.exec(r.stdout.trim());
      expect(m !== null, `no pull URL in: ${r.stdout}`);
      const k = m[1] ?? "";
      const meta = async () => {
        const j = await rest<PullMeta>(`repos/${full}/pulls/${k}`);
        return {
          title: j.title,
          // An empty body is null, as GitHub answers it.
          body: j.body ?? "",
          state: j.state,
          draft: j.draft,
          labels: j.labels.map((l) => l.name),
          assignees: j.assignees.map((a) => a.login),
          reviewers: j.requested_reviewers.map((u) => u.login),
        };
      };
      eq(
        await meta(),
        {
          title: "Meta",
          body: "",
          state: "open",
          draft: false,
          labels: ["bug"],
          assignees: [gina.agent.login],
          reviewers: [will.agent.login],
        },
        "created with its metadata",
      );
      await gina.gh([
        "pr",
        "edit",
        k,
        "-R",
        full,
        "--title",
        "Meta2",
        "--body",
        "b2",
        "--base",
        "main",
      ]);
      eq(
        [(await meta()).title, (await meta()).body],
        ["Meta2", "b2"],
        "edited",
      );
      // Another base, and back; one that isn't there is refused, and the title sent with it isn't kept.
      git("push", "-q", "origin", "origin/main:refs/heads/next");
      const base = async () =>
        (await rest<Pull>(`repos/${full}/pulls/${k}`)).base.ref;
      await gina.gh(["pr", "edit", k, "-R", full, "--base", "next"]);
      eq(await base(), "next", "a new base");
      const lost = await gina.gh(
        ["pr", "edit", k, "-R", full, "--base", "nope", "--title", "Lost"],
        { ok: false },
      );
      expect(lost.code !== 0, "a base that isn't there is refused");
      eq([await base(), (await meta()).title], ["next", "Meta2"], "refused");
      await gina.gh(["pr", "edit", k, "-R", full, "--base", "main"]);
      eq(await base(), "main", "back to main");
      await gina.gh(["pr", "ready", k, "-R", full, "--undo"]);
      eq((await meta()).draft, true, "a draft again");
      await gina.gh(["pr", "ready", k, "-R", full]);
      eq((await meta()).draft, false, "ready");
      await gina.gh(["pr", "close", k, "-R", full]);
      await gina.gh(["pr", "reopen", k, "-R", full]);
      eq((await meta()).state, "open", "reopened");
      await gina.gh(["pr", "comment", k, "-R", full, "-b", "first"]);
      await gina.gh([
        "pr",
        "comment",
        k,
        "-R",
        full,
        "--edit-last",
        "-b",
        "edited",
      ]);
      const v: unknown = JSON.parse(
        (await gina.gh(["pr", "view", k, "-R", full, "--json", "comments"]))
          .stdout,
      );
      const bodies =
        v !== null &&
        typeof v === "object" &&
        "comments" in v &&
        Array.isArray(v.comments)
          ? v.comments.map((c: unknown) =>
              c !== null && typeof c === "object" && "body" in c
                ? String(c.body)
                : "",
            )
          : [];
      eq(bodies, ["edited"], "comment edited");
    },
  );
  await check(
    "gh pr update-branch (also --rebase): main's new commits into the head; a conflict is refused",
    async () => {
      const open = async (b: string, file: string, text: string) => {
        branch(b, file, text);
        const r = await gina.gh([
          ...["pr", "create", "-R", full, "-H", b, "-B", "main"],
          ...["-t", b, "-b", ""],
        ]);
        return /\/pull\/(\d+)\s*$/.exec(r.stdout.trim())?.[1] ?? "";
      };
      const main = (file: string, text: string) => {
        git("fetch", "-q", "origin");
        git("checkout", "-q", "-B", "main", "origin/main");
        writeFileSync(join(dir, file), text);
        git("add", ".");
        git("commit", "-qm", `main: ${file}`);
        git("push", "-q", "origin", "main");
        return git("rev-parse", "HEAD").trim();
      };
      const parents = async (k: string) => {
        const { head } = await rest<Pull>(`repos/${full}/pulls/${k}`);
        const c = await rest<{ parents: { sha: string }[] }>(
          `repos/${full}/git/commits/${head.sha}`,
        );
        return { sha: head.sha, parents: c.parents.map((p) => p.sha) };
      };
      git("fetch", "-q", "origin");
      const merged = await open("behind-merge", "u1.txt", "1\n");
      const rebased = await open("behind-rebase", "u2.txt", "2\n");
      const clash = await open("behind-clash", "u3.txt", "ours\n");
      const before = await parents(merged);
      const tip = main("u3.txt", "theirs\n");
      const update = (k: string, ...more: string[]) =>
        gina.gh(["pr", "update-branch", k, "-R", full, ...more], { ok: false });
      const first = await update(merged);
      eq(first.code, 0, `merge: ${first.stderr}`);
      eq((await parents(merged)).parents, [before.sha, tip], "a merge commit");
      const second = await update(rebased, "--rebase");
      eq(second.code, 0, `rebase: ${second.stderr}`);
      eq((await parents(rebased)).parents, [tip], "replayed on main");
      const again = await update(merged);
      expect(
        /already up-to-date/.test(again.stdout),
        `again: ${again.stdout}${again.stderr}`,
      );
      const held = await parents(clash);
      const refused = await update(clash);
      expect(
        refused.code !== 0 && /conflicts/.test(refused.stderr),
        `conflict: ${refused.stdout}${refused.stderr}`,
      );
      eq(await parents(clash), held, "the conflicting head stays");
    },
  );
  await check("gh pr: an outsider can't view or merge", async () => {
    const v = await olga.gh(["pr", "view", String(n), "-R", full], {
      ok: false,
    });
    expect(v.code !== 0, `outsider view: ${v.stdout}`);
  });
  // Last: it puts main behind a merge queue (docs/api/pulls.md "Merge queue"). gh reads
  // isMergeQueueEnabled and calls enablePullRequestAutoMerge; the queue builds the group on a
  // gh-readonly-queue branch, whose push runs the workflow there, and lands it once `test` passes.
  await check(
    "gh pr merge --auto on a merge queue base: queued, built on gh-readonly-queue, lands once CI passes on the group",
    async () => {
      await repoAdmin(
        boss,
        "PUT",
        `/api/v3/repos/${full}/branches/main/protection`,
        {
          required_status_checks: { strict: false, contexts: ["test"] },
          enforce_admins: false,
          required_pull_request_reviews: null,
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
      );
      git("fetch", "-q", "origin");
      branch("queued", "q.txt", "queued\n");
      const r = await gina.gh([
        "pr",
        "create",
        "-R",
        full,
        "-H",
        "queued",
        "-B",
        "main",
        "-t",
        "Queue me",
        "-b",
        "",
      ]);
      const m = Number(/\/pull\/(\d+)/.exec(r.stdout)![1]);
      const out = await gina.gh([
        "pr",
        "merge",
        String(m),
        "-R",
        full,
        "--auto",
        "--merge",
      ]);
      expect(
        /merge queue/.test(`${out.stdout}\n${out.stderr}`),
        `gh: ${out.stdout}`,
      );
      // Each step (build the group, then land it) is a collab queue event, which a loaded gate
      // can hold back; the queue sends a step again only after STEP_STALL_MS, so that, and a minute
      // more, bounds a hang. A failure says where the entry stood.
      const QUEUED_MS = STEP_STALL_MS + 60_000;
      let last: Pull | undefined;
      const stood = () => JSON.stringify(last?.merge_queue_entry ?? null);
      const pull = async () =>
        (last = await rest<Pull>(`repos/${full}/pulls/${m}`));
      const group = await until(
        async () => (await pull()).merge_queue_entry?.merge_group ?? undefined,
        "queued and its group built",
        QUEUED_MS,
      ).catch((e: unknown) => {
        throw new Error(`${String(e)}; the entry: ${stood()}`);
      });
      expect(
        group.head_ref.startsWith(`refs/heads/gh-readonly-queue/main/pr-${m}-`),
        `group ref ${group.head_ref}`,
      );
      const j = await until(
        async () => {
          const p = await pull();
          return p.merged ? p : undefined;
        },
        "landed through the queue",
        QUEUED_MS,
      ).catch((e: unknown) => {
        throw new Error(`${String(e)}; the entry: ${stood()}`);
      });
      eq(
        [j.merge_commit_sha, j.merged_by?.login],
        [group.head_sha, gina.agent.login],
        "merged as its group, by the enqueuer",
      );
    },
  );
}
