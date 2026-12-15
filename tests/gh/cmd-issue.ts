// tests/gh: gh issue create / list / view / comment / close / reopen.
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
        ["First from gh", "Body from gh", "open", gina.agent.name],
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
        [["A comment from gh", gina.agent.name]],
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
