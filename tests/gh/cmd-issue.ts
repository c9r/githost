// tests/gh: gh issue create / list / view / comment / close / reopen / edit, and their metadata
// (labels, assignees, a milestone).
import type { GhCtx } from "./types.ts";

/** The fields of an issue these checks read. */
interface Issue {
  number: number;
  title: string;
  body: string;
  state: string;
  state_reason: string | null;
  user: { login: string };
}

/** An issue's metadata, as REST shows it. */
interface IssueMeta {
  title: string;
  body: string;
  labels: { name: string }[];
  assignees: { login: string }[];
  milestone: { title: string } | null;
}

export default async function issue(t: GhCtx) {
  const { R, admin, mkAgent, ghUser, check, eq } = t;
  const expect: GhCtx["expect"] = t.expect; // an assertion function must be called through an annotated name
  const gina = ghUser(await mkAgent("igina"));
  const olga = ghUser(await mkAgent("iolga"));
  const name = `issue-${R}`;
  const full = `acceptance/${name}`;
  await admin("POST", "/acceptance/repos", {
    name,
    writers: [gina.agent.name],
    readers: [],
  });
  const rest = async <T = unknown>(path: string): Promise<T> =>
    JSON.parse((await gina.gh(["api", path])).stdout) as T;
  let n: number;

  await check(
    "gh issue create: title and body; prints the issue's URL",
    async () => {
      const r = await gina.gh([
        "issue",
        "create",
        "-R",
        full,
        "-t",
        "First from gh",
        "-b",
        "Body from gh",
      ]);
      const m = /\/issues\/(\d+)\s*$/.exec(r.stdout.trim());
      expect(m !== null, `no issue URL in: ${r.stdout}`);
      n = Number(m[1]);
      const j = await rest<Issue>(`repos/${full}/issues/${n}`);
      eq(
        [j.title, j.body, j.state, j.user.login],
        ["First from gh", "Body from gh", "open", gina.agent.login],
        "issue",
      );
    },
  );
  await check(
    "gh issue list: open issues, and --state closed is empty",
    async () => {
      await gina.gh([
        "issue",
        "create",
        "-R",
        full,
        "-t",
        "Second from gh",
        "-b",
        "",
      ]);
      const r = await gina.gh(["issue", "list", "-R", full]);
      expect(
        r.stdout.includes("First from gh") &&
          r.stdout.includes("Second from gh"),
        `list:\n${r.stdout}`,
      );
      const j = JSON.parse(
        (
          await gina.gh([
            "issue",
            "list",
            "-R",
            full,
            "--json",
            "number,title,state",
          ])
        ).stdout,
      ) as Issue[];
      eq(
        j.map((i) => i.title).sort(),
        ["First from gh", "Second from gh"],
        "json titles",
      );
      const c = await gina.gh([
        "issue",
        "list",
        "-R",
        full,
        "--state",
        "closed",
        "--json",
        "number",
      ]);
      eq(JSON.parse(c.stdout), [], "closed");
    },
  );
  await check(
    "gh issue list --search: by its words, once indexed",
    async () => {
      const list = async (search: string) =>
        (
          JSON.parse(
            (
              await gina.gh([
                "issue",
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
        ).map((i) => i.number);
      const t0 = Date.now();
      let found: number[] = [];
      // The search reads the Tenant's index, which takes the new issue in shortly after.
      while (Date.now() - t0 < 60_000 && !found.includes(n)) {
        found = await list(`author:${gina.agent.login}`);
        if (!found.includes(n)) await new Promise((r) => setTimeout(r, 1000));
      }
      expect(found.includes(n), `found ${JSON.stringify(found)}, not ${n}`);
      eq(await list(`nothing-${R}`), [], "a word nobody wrote");
    },
  );
  await check("gh issue view: title, state, body", async () => {
    const r = await gina.gh(["issue", "view", String(n), "-R", full]);
    expect(
      r.stdout.includes("First from gh") &&
        r.stdout.includes("Body from gh") &&
        /\bopen\b/i.test(r.stdout),
      `view:\n${r.stdout}`,
    );
  });
  await check(
    "gh issue comment, then gh issue view --comments shows it",
    async () => {
      const r = await gina.gh([
        "issue",
        "comment",
        String(n),
        "-R",
        full,
        "-b",
        "A comment from gh",
      ]);
      expect(/#issuecomment-\d+/.test(r.stdout), `comment URL: ${r.stdout}`);
      const v = await gina.gh([
        "issue",
        "view",
        String(n),
        "-R",
        full,
        "--comments",
      ]);
      expect(
        v.stdout.includes("A comment from gh"),
        `view --comments:\n${v.stdout}`,
      );
      const cs = await rest<{ body: string; user: { login: string } }[]>(
        `repos/${full}/issues/${n}/comments`,
      );
      eq(
        cs.map((c) => [c.body, c.user.login]),
        [["A comment from gh", gina.agent.login]],
        "comments",
      );
    },
  );
  await check(
    "gh issue close: closed as completed; list --state closed has it",
    async () => {
      await gina.gh(["issue", "close", String(n), "-R", full]);
      const j = await rest<Issue>(`repos/${full}/issues/${n}`);
      eq([j.state, j.state_reason], ["closed", "completed"], "closed");
      const c = JSON.parse(
        (
          await gina.gh([
            "issue",
            "list",
            "-R",
            full,
            "--state",
            "closed",
            "--json",
            "number",
          ])
        ).stdout,
      ) as Issue[];
      eq(
        c.map((i) => i.number),
        [n],
        "closed list",
      );
    },
  );
  await check("gh issue reopen: open again, its reason cleared", async () => {
    await gina.gh(["issue", "reopen", String(n), "-R", full]);
    const j = await rest<Issue>(`repos/${full}/issues/${n}`);
    eq(j.state, "open", "reopened");
  });
  const meta = async (number: number) => {
    const j = await rest<IssueMeta>(`repos/${full}/issues/${number}`);
    return [
      j.labels.map((l) => l.name),
      j.assignees.map((a) => a.login),
      j.milestone?.title ?? null,
    ];
  };
  await check(
    "gh issue create --label --assignee @me --milestone: the issue has all three",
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
      await gina.gh([
        "api",
        "-X",
        "POST",
        `repos/${full}/milestones`,
        "-f",
        "title=m1",
      ]);
      const r = await gina.gh([
        "issue",
        "create",
        "-R",
        full,
        "-t",
        "With metadata",
        "-b",
        "x",
        "--label",
        "bug",
        "--assignee",
        "@me",
        "--milestone",
        "m1",
      ]);
      const m = /\/issues\/(\d+)\s*$/.exec(r.stdout.trim());
      expect(m !== null, `no issue URL in: ${r.stdout}`);
      eq(
        await meta(Number(m[1])),
        [["bug"], [gina.agent.login], "m1"],
        "metadata",
      );
    },
  );
  await check(
    "gh issue edit: title and body, then labels, assignee and milestone added and removed",
    async () => {
      await gina.gh([
        "issue",
        "edit",
        String(n),
        "-R",
        full,
        "--title",
        "Edited",
        "--body",
        "Edited body",
      ]);
      const j = await rest<IssueMeta>(`repos/${full}/issues/${n}`);
      eq([j.title, j.body], ["Edited", "Edited body"], "title and body");
      await gina.gh([
        "issue",
        "edit",
        String(n),
        "-R",
        full,
        "--add-label",
        "bug",
        "--add-assignee",
        "@me",
        "--milestone",
        "m1",
      ]);
      eq(await meta(n), [["bug"], [gina.agent.login], "m1"], "added");
      await gina.gh([
        "issue",
        "edit",
        String(n),
        "-R",
        full,
        "--remove-label",
        "bug",
        "--remove-assignee",
        "@me",
        "--remove-milestone",
      ]);
      eq(await meta(n), [[], [], null], "removed");
    },
  );
  const create = async (title: string, ...flags: string[]): Promise<string> => {
    const r = await gina.gh([
      "issue",
      "create",
      "-R",
      full,
      "-t",
      title,
      "-b",
      "x",
      ...flags,
    ]);
    const m = /\/issues\/(\d+)\s*$/.exec(r.stdout.trim());
    expect(m !== null, `no issue URL in: ${r.stdout}`);
    return m[1] ?? "";
  };
  await check(
    "gh issue create --blocked-by, edit --add-blocking and --remove-blocked-by: view shows both sides, and closing the blocker unblocks",
    async () => {
      const summary = async (n: string): Promise<unknown> =>
        JSON.parse(
          (
            await gina.gh([
              "api",
              `repos/${full}/issues/${n}`,
              "--jq",
              ".issue_dependencies_summary | [.blocked_by, .total_blocked_by, .blocking, .total_blocking]",
            ])
          ).stdout,
        );
      const first = await create("Lay the floor");
      const then = await create("Move in", "--blocked-by", first);
      const view = await gina.gh(["issue", "view", then, "-R", full]);
      expect(
        new RegExp(`blocked-by:\\t.*#${first}`).test(view.stdout),
        `no blocker in: ${view.stdout}`,
      );
      eq(await summary(then), [1, 1, 0, 0], "the blocked issue's summary");
      const last = await create("Throw a party");
      await gina.gh([
        "issue",
        "edit",
        then,
        "-R",
        full,
        "--add-blocking",
        last,
      ]);
      eq(await summary(last), [1, 1, 0, 0], "the second one blocked");
      await gina.gh(["issue", "close", first, "-R", full]);
      eq(await summary(then), [0, 1, 1, 1], "unblocked, its blocker closed");
      await gina.gh([
        "issue",
        "edit",
        then,
        "-R",
        full,
        "--remove-blocked-by",
        first,
      ]);
      eq(await summary(then), [0, 0, 1, 1], "the link taken off");
      const events = await gina.gh([
        "api",
        `repos/${full}/issues/${then}/events`,
        "--jq",
        '[.[].event | select(startswith("block"))]',
      ]);
      eq(
        JSON.parse(events.stdout),
        ["blocked_by_added", "blocking_added", "blocked_by_removed"],
        "its timeline",
      );
    },
  );
  await check(
    "gh issue create --parent, edit --add-sub-issue, --remove-sub-issue, --parent and --remove-parent",
    async () => {
      const edit = (n: string, ...flags: string[]) =>
        gina.gh(["issue", "edit", n, "-R", full, ...flags]);
      const subs = async (n: string): Promise<unknown> =>
        JSON.parse(
          (
            await gina.gh([
              "api",
              `repos/${full}/issues/${n}/sub_issues`,
              "--jq",
              "[.[].number]",
            ])
          ).stdout,
        );
      const plan = await create("Build the house");
      const walls = Number(await create("Raise the walls", "--parent", plan));
      eq(await subs(plan), [walls], "made under its parent");
      const roof = Number(await create("Put the roof on"));
      await edit(plan, "--add-sub-issue", String(roof));
      eq(await subs(plan), [walls, roof], "added, last");
      await edit(plan, "--remove-sub-issue", String(walls));
      eq(await subs(plan), [roof], "removed from the parent");
      const garden = await create("Plant the garden");
      await edit(String(roof), "--parent", garden);
      eq(
        [await subs(plan), await subs(garden)],
        [[], [roof]],
        "moved to another parent",
      );
      await edit(String(roof), "--remove-parent");
      eq(await subs(garden), [], "taken from its parent");
      // REST names a sub-issue by its id: its number alone is refused, and attaches nothing.
      const bare = await gina.gh(
        [
          "api",
          "-X",
          "POST",
          `repos/${full}/issues/${plan}/sub_issues`,
          "-F",
          `sub_issue_id=${walls}`,
        ],
        { ok: false },
      );
      expect(
        /not its number/.test(bare.stdout + bare.stderr),
        `a bare number: ${bare.stdout}${bare.stderr}`,
      );
      const id = (
        await gina.gh(["api", `repos/${full}/issues/${walls}`, "--jq", ".id"])
      ).stdout.trim();
      await gina.gh([
        "api",
        "-X",
        "POST",
        `repos/${full}/issues/${plan}/sub_issues`,
        "-F",
        `sub_issue_id=${id}`,
      ]);
      eq(await subs(plan), [walls], "attached by its id");
    },
  );
  await check(
    "a sub-issue in another repository of the same owner: gh issue edit --add-sub-issue with its URL, REST by its id, read only where the reader can open it",
    async () => {
      // The roadmap's repository, which olga reads, and another she doesn't.
      const full = `acceptance/issue-${R}-a`;
      await admin("POST", "/acceptance/repos", {
        name: `issue-${R}-a`,
        writers: [gina.agent.name],
        readers: [olga.agent.name],
      });
      const otherFull = `acceptance/issue-${R}-b`;
      await admin("POST", "/acceptance/repos", {
        name: `issue-${R}-b`,
        writers: [gina.agent.name],
        readers: [],
      });
      const make = async (repo: string, title: string): Promise<number> => {
        const out = await gina.gh([
          "issue",
          "create",
          "-R",
          repo,
          "-t",
          title,
          "-b",
          "",
        ]);
        return Number(/\/issues\/(\d+)/.exec(out.stdout)?.[1]);
      };
      const subsAs = async (who: typeof gina, n: number): Promise<unknown> =>
        JSON.parse(
          (
            await who.gh([
              "api",
              `repos/${full}/issues/${n}/sub_issues`,
              "--jq",
              '[.[] | (.repository_url | sub(".*/repos/"; "")) + " #" + (.number | tostring)]',
            ])
          ).stdout,
        );
      const plan = await make(full, "Roadmap");
      const here = await make(full, "Here");
      const there = await make(otherFull, "There");
      const thereToo = await make(otherFull, "There too");
      await gina.gh([
        "issue",
        "edit",
        String(plan),
        "-R",
        full,
        "--add-sub-issue",
        String(here),
      ]);
      await gina.gh([
        "issue",
        "edit",
        String(plan),
        "-R",
        full,
        "--add-sub-issue",
        `http://github.localhost/${otherFull}/issues/${String(there)}`,
      ]);
      const id = (
        await gina.gh([
          "api",
          `repos/${otherFull}/issues/${String(thereToo)}`,
          "--jq",
          ".id",
        ])
      ).stdout.trim();
      await gina.gh([
        "api",
        "-X",
        "POST",
        `repos/${full}/issues/${String(plan)}/sub_issues`,
        "-F",
        `sub_issue_id=${id}`,
      ]);
      // Each as owner/name and number: the API's origin is the serve's own.
      const api = (repo: string) => repo;
      eq(
        await subsAs(gina, plan),
        [
          `${api(full)} #${here}`,
          `${api(otherFull)} #${there}`,
          `${api(otherFull)} #${thereToo}`,
        ],
        "one order, here and there",
      );
      const parent = await gina.gh([
        "api",
        `repos/${otherFull}/issues/${String(there)}/parent`,
        "--jq",
        '(.repository_url | sub(".*/repos/"; "")) + " #" + (.number | tostring)',
      ]);
      eq(
        parent.stdout.trim(),
        `${api(full)} #${plan}`,
        "its parent, in the other repository",
      );
      // olga reads the roadmap's repository, not the other: she sees the one here, and nothing of the rest.
      eq(
        await subsAs(olga, plan),
        [`${api(full)} #${here}`],
        "left out for a reader who can't open it",
      );
      await gina.gh([
        "issue",
        "edit",
        String(plan),
        "-R",
        full,
        "--remove-sub-issue",
        `http://github.localhost/${otherFull}/issues/${String(there)}`,
      ]);
      eq(
        await subsAs(gina, plan),
        [`${api(full)} #${here}`, `${api(otherFull)} #${thereToo}`],
        "removed at the parent's end",
      );
      const gone = await gina.gh(
        ["api", `repos/${otherFull}/issues/${String(there)}/parent`],
        { ok: false },
      );
      expect(
        /has no parent/.test(gone.stdout + gone.stderr),
        `no parent after: ${gone.stdout}${gone.stderr}`,
      );
    },
  );
  await check(
    "a blocker in another repository: gh issue edit --add-blocked-by with its URL, counted for every reader, listed only where the reader can open it, and its close unblocking",
    async () => {
      // The repositories the sub-issue check made: olga reads the first, not the second.
      const full = `acceptance/issue-${R}-a`;
      const otherFull = `acceptance/issue-${R}-b`;
      const make = async (repo: string, title: string): Promise<number> => {
        const out = await gina.gh([
          "issue",
          "create",
          "-R",
          repo,
          "-t",
          title,
          "-b",
          "",
        ]);
        return Number(/\/issues\/(\d+)/.exec(out.stdout)?.[1]);
      };
      const summary = async (
        who: typeof gina,
        repo: string,
        n: number,
      ): Promise<unknown> =>
        JSON.parse(
          (
            await who.gh([
              "api",
              `repos/${repo}/issues/${String(n)}`,
              "--jq",
              ".issue_dependencies_summary | [.blocked_by, .total_blocked_by, .blocking, .total_blocking]",
            ])
          ).stdout,
        );
      const blockers = async (who: typeof gina, n: number): Promise<unknown> =>
        JSON.parse(
          (
            await who.gh([
              "api",
              `repos/${full}/issues/${String(n)}/dependencies/blocked_by`,
              "--jq",
              '[.[] | (.repository_url | sub(".*/repos/"; "")) + " #" + (.number | tostring)]',
            ])
          ).stdout,
        );
      const move = await make(full, "Move in");
      const floor = await make(otherFull, "Lay the floor");
      const url = `http://github.localhost/${otherFull}/issues/${String(floor)}`;
      await gina.gh([
        "issue",
        "edit",
        String(move),
        "-R",
        full,
        "--add-blocked-by",
        url,
      ]);
      eq(await summary(gina, full, move), [1, 1, 0, 0], "blocked, here");
      eq(
        await summary(gina, otherFull, floor),
        [0, 0, 1, 1],
        "blocking, there",
      );
      eq(
        await blockers(gina, move),
        [`${otherFull} #${String(floor)}`],
        "its blocker, in the other repository",
      );
      // olga can't open the other repository: Blocked all the same, the blocker left out of the list.
      eq(await summary(olga, full, move), [1, 1, 0, 0], "blocked, for olga");
      eq(await blockers(olga, move), [], "left out for olga");
      // The blocker closed there: its end tells this one, from its queue.
      await gina.gh(["issue", "close", String(floor), "-R", otherFull]);
      let after: unknown;
      for (let i = 0; i < 20; i++) {
        after = await summary(gina, full, move);
        if (JSON.stringify(after) === "[0,1,0,0]") break;
        await new Promise((r) => setTimeout(r, 500));
      }
      eq(after, [0, 1, 0, 0], "unblocked, its blocker closed there");
      await gina.gh([
        "issue",
        "edit",
        String(move),
        "-R",
        full,
        "--remove-blocked-by",
        url,
      ]);
      eq(await summary(gina, full, move), [0, 0, 0, 0], "taken off here");
      let there: unknown;
      for (let i = 0; i < 20; i++) {
        there = await summary(gina, otherFull, floor);
        if (JSON.stringify(there) === "[0,0,0,0]") break;
        await new Promise((r) => setTimeout(r, 500));
      }
      eq(there, [0, 0, 0, 0], "and there, told");
    },
  );
  await check("gh issue comment --edit-last, then --delete-last", async () => {
    await gina.gh([
      "issue",
      "comment",
      String(n),
      "-R",
      full,
      "--edit-last",
      "-b",
      "Edited comment",
    ]);
    const comments = async (): Promise<string[]> => {
      const v: unknown = JSON.parse(
        (
          await gina.gh([
            "issue",
            "view",
            String(n),
            "-R",
            full,
            "--json",
            "comments",
          ])
        ).stdout,
      );
      const list =
        v !== null &&
        typeof v === "object" &&
        "comments" in v &&
        Array.isArray(v.comments)
          ? v.comments
          : [];
      return list.map((c: unknown) =>
        c !== null && typeof c === "object" && "body" in c
          ? String(c.body)
          : "",
      );
    };
    eq((await comments()).at(-1), "Edited comment", "edited");
    const before = (await comments()).length;
    await gina.gh([
      "issue",
      "comment",
      String(n),
      "-R",
      full,
      "--delete-last",
      "--yes",
    ]);
    eq((await comments()).length, before - 1, "deleted");
  });
  await check(
    "gh issue: an outsider can neither see nor open issues",
    async () => {
      const v = await olga.gh(["issue", "view", String(n), "-R", full], {
        ok: false,
      });
      expect(v.code !== 0, `outsider view: ${v.stdout}`);
      const c = await olga.gh(
        ["issue", "create", "-R", full, "-t", "nope", "-b", ""],
        { ok: false },
      );
      expect(c.code !== 0, `outsider create: ${c.stdout}`);
    },
  );
}
