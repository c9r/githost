// The record summary (docs/api/record.md "Record"; apps/gateway/src/repo/record.ts, crates/engine/src/
// record.rs), end to end through real git pushes on a real serve. One agent (the sync identity,
// as on a mirror) pushes commits other people wrote to several branches, and the summary,
// computed after the pushes and read in one Repo DO call, says who wrote what: the status
// document, projects with their branch's ahead/behind, notes, every branch, activity across
// branches (the merge queue's left out), and "for you" lines filtered for each viewer. A later
// push shows within seconds. Every repository answers, its parts read by convention (a folder
// holding a STATUS.md or PLAN.md is a project, nested, the root included) and .githost/config
// overriding; `?project=` (and …/projects?path=) reads one project's page.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { must, type Helpers } from "./types.ts";
import { mcpTool } from "./mcp-tool.ts";

/** A commit as the record names it, and who wrote it (an agent mapped to the person it works for). */
interface Author {
  login: string | null;
  name: string;
}
interface Last {
  sha: string;
  author: Author;
}
interface ProjectBranch {
  name: string;
  sha: string;
  ahead: number;
  behind: number;
  capped: boolean;
  ahead_capped: boolean;
  behind_capped: boolean;
  last: Last;
  status_line: string;
}
interface Project {
  name: string;
  path: string;
  parent: string | null;
  below: number;
  status_path: string | null;
  plan: string | null;
  status_line: string;
  last: Last;
  authors: Author[];
  branch: ProjectBranch | null;
}
/**
 * A board's card as MCP's `board` tool brings it (docs/api/issues.md "The board": the API serves no
 * board, MCP's tool and the web page do): number, title, rank, assignees, labels, due, and a
 * branch where it isn't the default's. `project`, `column` and `state` are what the column and the
 * path say. The rest is what docs/api/issues.md says a card carries and the brief card leaves out,
 * so a check that wants it fails where the system doesn't say it.
 */
interface Card {
  path: string;
  number: number | null;
  project: string;
  title: string;
  due: string | null;
  column: string | null;
  state: string | null;
  rank: string | null;
  assignees: string[];
  labels: string[];
  branch: string | null;
  parent?: string | undefined;
  past_due?: boolean | undefined;
  children?: { total: number; closed: number; late: number } | null | undefined;
  diverged?: boolean | undefined;
  assignees_active?: Record<string, string | null> | undefined;
}
/** The record page's card (GET …/record: `issues.for_you`). */
interface PageCard {
  path: string;
  column: string | null;
}
/** GET …/issues/counts (docs/api/issues.md "Value counts"). */
interface Counts {
  project: string;
  issues: number;
  keys: {
    key: string;
    count: number;
    types: Record<string, number>;
    values: { value: string; count: number }[];
    values_complete: boolean;
  }[];
  keys_complete: boolean;
}
/** MCP's `board` read whole: every column's cards, paged out. */
interface Board {
  column: string;
  order: string;
  pending: boolean;
  columns: {
    value: string | null;
    count: number;
    cards: Card[];
    unlisted: boolean;
  }[];
  schema: { source: string; warnings: string[] };
  closed: string | null;
  states: string[];
  outside: { value: string; count: number }[];
}
/** What MCP's `board` tool answers without a column (apps/mcp/src/tools/board-tools.ts). */
interface McpCard {
  path?: string;
  number: number | null;
  title: string;
  rank: string | null;
  assignees: string[];
  labels: string[];
  due: string | null;
  parent?: string;
  branch?: string;
}
interface McpBoard {
  schema: {
    source: string;
    warnings: string[];
    column: string;
    order: string;
    states: string[];
    closed: string | null;
  } | null;
  columns: {
    value: string | null;
    count: number;
    unlisted: boolean;
    top: McpCard[];
  }[];
  outside: { value: string; count: number }[];
  updating: boolean;
}
interface McpColumn {
  cards: McpCard[];
  next: number | null;
}
/** One comment of an issue file's conversation, as MCP's `issue` tool lists it. */
interface Said {
  kind: string;
  file?: string;
  author: string | null;
  body: string;
}
interface Conversation {
  title: string;
  /** The issue file's own text. */
  opening: string;
  count: number;
  comments: Said[];
  /** Where the next page of the timeline starts, null at the end. */
  next: number | null;
}
/** Decisions (docs/API.md "Decisions"): on the record's pages, and one by path. */
interface Decision {
  path: string;
  title: string;
  options: string[];
  recommend: string | null;
  for: string[];
  decided: string | null;
  reported: boolean;
  known: boolean;
  decided_by: {
    sha: string;
    author: Author;
    pusher: { login: string } | null;
  } | null;
  asked_by: Asker | null;
  feedback: Asker | null;
}
interface Asker {
  login: string | null;
  name: string;
  at: string;
  pushed_by: string | null;
}
interface Decisions {
  open: Decision[];
  open_total: number;
  for_you: Decision[];
  decided: Decision[];
}
/** MCP's `decision` tool: one decision file, its asker and decider flattened (the REST page nests them). */
interface DecisionPage {
  path: string;
  title: string;
  options: string[];
  recommend: string | null;
  for: string[];
  decided: string | null;
  reported: boolean;
  known: boolean;
  decided_by: {
    sha: string;
    login: string | null;
    name: string;
    pusher: string | null;
  } | null;
  asked_by: { login: string | null; name: string } | null;
  feedback: { login: string | null; name: string } | null;
  oid: string;
  body: string;
  viewer: { can_decide: boolean; reason: string | null };
}
interface ForYou {
  path: string;
  branch: string;
  project: string | null;
  line: number;
  text: string;
  last: Last;
}
/** GET /api/repos/:repo/record (docs/api/record.md "Record"). */
interface Record_ {
  pending: boolean;
  issues: { for_you: PageCard[] } | null;
  built_from: string;
  branches_total: number;
  ref: string;
  config: {
    status: string[];
    plan: string[];
    include: string[];
    exclude: string[];
    branch: string | null;
    issues: string | null;
    decisions: string | null;
  };
  config_error: string | null;
  config_warnings: string[];
  project: Project;
  projects_total: number;
  projects_truncated: boolean;
  plan: string | null;
  computed_at: string | null;
  status: { path: string; branch: string; markdown: string; last: Last };
  projects: Project[];
  notes: {
    path: string;
    project: string | null;
    heading: string;
    last: Last;
  }[];
  branches: { name: string; sha: string; ahead: number; behind: number }[];
  branches_truncated: boolean;
  activity: {
    sha: string;
    branch: string;
    project: string;
    author: Author;
    date: string;
  }[];
  for_you: ForYou[];
  decisions: Decisions | null;
}

export async function run(t: Helpers) {
  const { check, eq, git, tmp, mk, mkRepo, bearer, remote, R: base } = t;
  const expect: Helpers["expect"] = t.expect;
  const R = `rec-${base}`;
  const poll = async <T>(
    f: () => Promise<T>,
    okf: (v: T) => boolean,
    what: string,
    ms = 20_000,
  ): Promise<T> => {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (okf(v)) return v;
      if (Date.now() - t0 > ms)
        throw new Error(
          `${what}: not after ${ms / 1000} s: ${JSON.stringify(v).slice(0, 400)}`,
        );
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  // The pusher (a mirror's sync identity), a person and the agent working for it (the commits'
  // authors), a second agent named in a line, and an outsider. The repository's administrator is
  // who the old suite's default token was: it reads the "for you" lines and sets columns.
  const sync = await mk("rec-sync");
  const adm = await mk("rec-adm");
  const ana = await mk("rec-ana", "user");
  const { login: botLogin } = await t.ok<{ login: string }>(
    "POST",
    "/api/v3/user/agents",
    { auth: bearer(ana), body: { name: `rec-bot-${base}` } },
  );
  const kim = await mk("rec-kim");
  const out = await mk("rec-out");
  const full = await mkRepo(R, {
    admins: [adm],
    writers: [sync],
    readers: [kim, ana.name],
  });
  // Without an `auth`, a call here is the repository's administrator's.
  const call: Helpers["call"] = (m, p, o = {}) =>
    t.call(m, p, o.auth === undefined ? { ...o, auth: bearer(adm) } : o);
  const ok: Helpers["ok"] = async (m, p, o) => {
    const r = await call(m, p, o);
    if (r.status >= 300) throw new Error(`${m} ${p} → ${r.status} ${r.text}`);
    return r.json as never;
  };
  const API = `/api/repos/${full}`;
  const path = `${API}/record`;
  const rec = (auth?: string) =>
    ok<Record_>("GET", path, auth !== undefined ? { auth } : undefined);

  // The reads the API leaves to MCP (docs/api/issues.md "The board"): a board, an issue file's
  // conversation, and one decision file. Each answers as `call` does: a status and a body.
  const tokenOf = (auth?: string) => ({
    token: (auth ?? bearer(adm)).replace(/^Bearer /, ""),
  });
  /** A project's inherited-from issue folder is the one `issues/` directory the path sits in. */
  const projectOfPath = (p: string) =>
    /^(?:(.*)\/)?issues\/[^/]*$/.exec(p)?.[1] ?? "";
  const readBoard = async (
    repo: string,
    project?: string,
    auth?: string,
  ): Promise<{ status: number; json: Board }> => {
    const who = tokenOf(auth);
    const args = { repo, ...(project === undefined ? {} : { path: project }) };
    const top = await mcpTool<McpBoard>(t, who, "board", args);
    if (top.isError || top.structured === undefined)
      return { status: 404, json: null as never };
    const card = (c: McpCard, value: string | null): Card => ({
      path: c.path ?? `#${c.number}`,
      number: c.number,
      project: projectOfPath(c.path ?? ""),
      title: c.title,
      due: c.due,
      column: value,
      state: value,
      rank: c.rank,
      assignees: c.assignees,
      labels: c.labels,
      branch: c.branch ?? null,
      parent: c.parent,
    });
    const columns: Board["columns"] = [];
    for (const c of top.structured.columns) {
      let cards = c.top;
      if (c.count > cards.length) {
        cards = [];
        for (let offset: number | null = 0; offset !== null;) {
          const page: { structured: McpColumn } = await mcpTool<McpColumn>(
            t,
            who,
            "board",
            { ...args, column: c.value ?? "", offset },
          );
          cards.push(...page.structured.cards);
          offset = page.structured.next;
        }
      }
      columns.push({
        value: c.value,
        count: c.count,
        unlisted: c.unlisted,
        cards: cards.map((k) => card(k, c.value)),
      });
    }
    const sc = top.structured.schema;
    return {
      status: 200,
      json: {
        column: sc?.column ?? "",
        order: sc?.order ?? "",
        pending: top.structured.updating,
        columns,
        schema: { source: sc?.source ?? "", warnings: sc?.warnings ?? [] },
        closed: sc?.closed ?? null,
        states: sc?.states ?? [],
        outside: top.structured.outside,
      },
    };
  };
  /** An issue file's conversation, by its path: the board names its number, `issue` reads it. */
  const conversation = async (
    p: string,
    from?: number,
    auth?: string,
  ): Promise<{ status: number; json: Conversation }> => {
    const found = (await readBoard(full, undefined, auth)).json?.columns
      .flatMap((c) => c.cards)
      .find((k) => k.path === p);
    if (found?.number == null) return { status: 404, json: null as never };
    const r = await mcpTool<{
      issue: { title: string; body: string; comments: number };
      timeline: {
        items: {
          kind: string;
          file?: string;
          author: string | null;
          body: string;
        }[];
      };
    }>(t, tokenOf(auth), "issue", {
      repo: full,
      number: found.number,
      from: from ?? 0,
    });
    if (r.isError) return { status: 404, json: null as never };
    const items = r.structured.timeline.items.filter(
      (i) => i.kind === "comment",
    );
    return {
      status: 200,
      json: {
        title: r.structured.issue.title,
        opening: r.structured.issue.body,
        count: r.structured.issue.comments,
        comments: items,
        next:
          (from ?? 0) + r.structured.timeline.items.length <
          r.structured.issue.comments
            ? (from ?? 0) + r.structured.timeline.items.length
            : null,
      },
    };
  };
  /** One decision file by MCP's `decision` tool (the REST route for it isn't served). */
  const decision = async (p: string, auth?: string) => {
    const r = await mcpTool<DecisionPage>(t, tokenOf(auth), "decision", {
      repo: full,
      path: p,
    });
    return r.isError
      ? { status: 404, json: null as never }
      : { status: 200, json: r.structured };
  };
  /** Wait until the record has read the default branch at `sha` (a board is built from the same pass). */
  const indexed = (sha: string, what: string) =>
    poll(
      rec,
      (v) => !v.pending && v.built_from === sha,
      `${what}: the push indexed`,
    );

  /** A column write while the record is behind main answers 409; wait for it to catch up. */
  const settled = <T extends { status: number }>(f: () => Promise<T>) =>
    poll(f, (r) => r.status !== 409, "the record caught up with main");

  const boardAt = async (sha: string, what: string, project?: string) => {
    await indexed(sha, what);
    return readBoard(full, project);
  };

  const work = join(tmp, "record");
  await git(tmp, "init", "-q", "-b", "main", work);
  const put = (p: string, s: string) => {
    mkdirSync(join(work, p, ".."), { recursive: true });
    writeFileSync(join(work, p), s);
  };
  const bot = `Bot <${botLogin}@agents.invalid>`;
  const stranger = "Pat Doe <pat@example.com>";
  const commit = async (msg: string, author: string) => {
    await git(work, "add", ".");
    await git(work, "commit", "-qm", msg, `--author=${author}`);
    return git(work, "rev-parse", "HEAD");
  };
  // Before any status file: a repository like any other, whose parts are empty.
  put("README.md", "hello\n");
  const p0 = await commit("plain", stranger);
  await git(work, "push", "-q", remote(R, sync), "main");
  await check(
    "record: a repository without the files answers, every part empty",
    async () => {
      const r = await poll(
        () =>
          call<Record_ | null>("GET", path).then(
            (x) => x.json ?? ({} as Record_),
          ),
        (v) => !v.pending && v.built_from === p0,
        "an empty summary",
      );
      eq(
        [r.status, r.plan, r.project, r.projects, r.notes, r.branches],
        [null, null, null, [], [], []],
        "nothing to read",
      );
      const root = await call<{ project: unknown; status: unknown }>(
        "GET",
        `${API}/projects?path=`,
      );
      eq(
        [root.status, root.json.project, root.json.status],
        [200, null, null],
        "the root's page answers, empty",
      );
      const list = await ok<{ projects: unknown[]; next: string | null }>(
        "GET",
        `${API}/projects`,
      );
      eq([list.projects, list.next], [[], null], "no projects");
      eq(
        (await call("GET", `${API}/projects/nope`)).status,
        404,
        "no such project",
      );
    },
  );
  // Status files make projects; project/<name> is a project's branch.
  put(".githost/config", "status: STATUS.md\nbranch: project/{name}\n");
  put(
    "STATUS.md",
    "# The program\n\nEverything is green.\n\n## For you\n\n- Name the host.\n",
  );
  put("projects/alpha/STATUS.md", "# Alpha\n\nAlpha builds the page.\n");
  put("projects/beta/STATUS.md", "# Beta\n\nBeta measures.\n");
  put("projects/beta/parts/gauge/STATUS.md", "# Gauge\n\nThe gauge reads.\n");
  const c1 = await commit("start the record", bot);
  put("projects/beta/notebooks/plan.md", "# Beta's plan\n\nMeasure first.\n");
  const c2 = await commit("beta: a plan", stranger);
  await git(work, "push", "-q", remote(R, sync), "main");
  // project/alpha: a commit the default branch hasn't got, naming kim and asking the owner.
  await git(work, "checkout", "-q", "-b", "project/alpha");
  put(
    "projects/alpha/STATUS.md",
    "# Alpha\n\nAlpha is waiting on review.\n\n## For you\n\n- Approve alpha's spend.\n\n## Notes\n\nNot for the owner.\n",
  );
  const a1 = await commit("alpha: status", bot);
  await git(work, "push", "-q", remote(R, sync), "project/alpha");
  await git(work, "checkout", "-q", "-b", "fix/typo", c2);
  put("README.md", "typo fixed\n");
  const f1 = await commit("fix a typo", stranger);
  await git(
    work,
    "push",
    "-q",
    remote(R, sync),
    "fix/typo",
    `${f1}:refs/heads/gh-readonly-queue/main/pr-1`,
  );

  await check(
    "record: the summary is computed after pushes to several branches, by commit author",
    async () => {
      // Until the compute after the push, the last one's answer stands (empty: no files yet).
      const r = await poll(
        () =>
          call<Record_ | null>("GET", path).then(
            (x) => x.json ?? ({} as Record_),
          ),
        (v) => !v.pending && v.built_from === c2 && v.branches_total === 3,
        "summary",
      );
      eq(r.ref, "refs/heads/main", "ref");
      eq(
        [r.config, r.config_error, r.config_warnings],
        [
          {
            status: ["STATUS.md"],
            plan: ["PLAN.md"],
            include: [],
            exclude: [],
            branch: "project/{name}",
            issues: "issues",
            decisions: "decisions",
          },
          null,
          [],
        ],
        "the config as githost read it",
      );
      eq(
        [r.plan, must(r.projects[0], "the first project").plan],
        [null, null],
        "no PLAN.md, no plans",
      );
      // The root holds a status file, so it is a project; its sub-projects are the top ones.
      eq(
        [
          r.project.path,
          r.project.parent,
          r.project.status_path,
          r.project.below,
          r.project.branch,
        ],
        ["", null, "STATUS.md", 3, null],
        "the root's project",
      );
      eq(
        [r.projects_total, r.projects_truncated],
        [2, false],
        "two top projects (the nested one is beta's)",
      );
      // `GET /api/repos/:repo`'s `record: true` flag is retired: the system has no such route (the
      // record is read at …/record, above).
      expect(
        typeof r.computed_at === "string" && Date.parse(r.computed_at) > 0,
        `computed_at ${r.computed_at}`,
      );
      eq(r.status.path, "STATUS.md", "status path");
      eq(
        r.status.markdown,
        "# The program\n\nEverything is green.\n\n## For you\n\n- Name the host.\n",
        "status markdown",
      );
      eq(r.status.last.sha, c1, "status last");
      // Attributed to the author, mapped to the agent and the person it works for; never the pusher.
      eq(
        r.status.last.author,
        { login: botLogin, name: "Bot" },
        "status author (docs/api/projects.md: an author is {login, name}; the old record's email, kind and owner are gone)",
      );
      // Active first: alpha's own work on project/alpha is the newest.
      eq(
        r.projects.map((p) => [p.name, p.path, p.parent, p.below]),
        [
          ["alpha", "projects/alpha", "", 0],
          ["beta", "projects/beta", "", 1],
        ],
        "projects, most recently active first",
      );
      const alpha = must(r.projects[0], "project alpha");
      const beta = must(r.projects[1], "project beta");
      eq(
        [alpha.last.sha, alpha.authors.map((a) => a.login)],
        [a1, [botLogin]],
        "alpha's last is its branch's work",
      );
      eq(beta.status_line, "Beta measures.", "beta status line");
      eq(beta.last.sha, c2, "beta last");
      eq(
        beta.authors.map((a) => [a.login, a.name]),
        [
          [null, "Pat Doe"],
          [botLogin, "Bot"],
        ],
        "beta authors",
      );
      eq(
        alpha.status_line,
        "Alpha builds the page.",
        "alpha status line (default branch)",
      );
      eq(
        alpha.branch === null
          ? null
          : { ...alpha.branch, last: alpha.branch.last.sha },
        {
          name: "project/alpha",
          sha: a1,
          ahead: 1,
          behind: 0,
          capped: false,
          ahead_capped: false,
          behind_capped: false,
          last: a1,
          status_line: "Alpha is waiting on review.",
        },
        "alpha's project branch",
      );
      eq(
        r.notes.map((n) => [n.path, n.project, n.heading, n.last.sha]),
        [
          [
            "projects/beta/notebooks/plan.md",
            "projects/beta",
            "Beta's plan",
            c2,
          ],
          ["README.md", null, "hello", p0],
        ],
        "notes (status files left out)",
      );
      eq(
        r.branches.map((b) => [b.name, b.sha, b.ahead, b.behind]),
        [
          ["main", c2, 0, 0],
          ["fix/typo", f1, 1, 0],
          ["project/alpha", a1, 1, 0],
        ],
        "branches: the default first, then the newest",
      );
      expect(r.branches_truncated === false, "not truncated");
      const act = new Map(r.activity.map((a) => [a.sha, a.branch]));
      eq(
        [act.get(a1), act.get(f1), act.get(c2), act.get(c1)],
        ["project/alpha", "fix/typo", "main", "main"],
        "activity across branches",
      );
      eq(
        [r.activity.length, act.get(p0)],
        [5, "main"],
        "activity: the merge queue's branch adds nothing",
      );
      const where = new Map(r.activity.map((a) => [a.sha, a.project]));
      eq(
        [a1, f1, c2, c1, p0].map((s) => where.get(s)),
        ["projects/alpha", "", "projects/beta", "", ""],
        "each row's project: the deepest holding all its work, the root's \"\"",
      );
      for (const a of r.activity)
        expect(
          a.author.login !== sync.name && typeof a.date === "string",
          `activity row ${JSON.stringify(a)}`,
        );
    },
  );

  await check(
    "record: a project's page: its sub-projects, and its work and theirs",
    async () => {
      const page = (p: string, auth?: string) =>
        call<Record_>(
          "GET",
          `${path}?project=${encodeURIComponent(p)}`,
          auth !== undefined ? { auth } : undefined,
        );
      const beta = (await page("projects/beta")).json;
      eq(
        [beta.project.path, beta.project.status_line, beta.project.below],
        ["projects/beta", "Beta measures.", 1],
        "beta",
      );
      eq(
        beta.projects.map((p) => [p.path, p.parent, p.name, p.status_line]),
        [
          [
            "projects/beta/parts/gauge",
            "projects/beta",
            "gauge",
            "The gauge reads.",
          ],
        ],
        "the nearest project below, past a plain directory",
      );
      eq(
        beta.activity.map((a) => [a.sha, a.branch, a.project]),
        [
          [c2, "main", "projects/beta"],
          [c1, "main", ""],
        ],
        "beta's work and the gauge's, newest first, once each",
      );
      eq(
        [beta.notes.map((n) => n.path), beta.branches],
        [["projects/beta/notebooks/plan.md"], []],
        "its notes; branches are the root's",
      );
      eq(
        [beta.status.path, beta.status.branch, beta.status.markdown, beta.plan],
        ["projects/beta/STATUS.md", "main", "# Beta\n\nBeta measures.\n", null],
        "its own status document",
      );
      const alpha = (await page("projects/alpha")).json;
      eq(
        [alpha.status.branch, alpha.status.markdown.split("\n")[2]],
        ["project/alpha", "Alpha is waiting on review."],
        "a project's status from its branch",
      );
      eq(
        alpha.activity.map((a) => [a.sha, a.branch]),
        [
          [a1, "project/alpha"],
          [c1, "main"],
        ],
        "its work on any branch",
      );
      const gauge = (await page("projects/beta/parts/gauge/")).json;
      eq(
        [
          gauge.project.parent,
          gauge.projects,
          gauge.activity.map((a) => a.sha),
        ],
        ["projects/beta", [], [c1]],
        "a leaf (a trailing slash is the same project)",
      );
      eq(
        (await page("projects/beta/parts")).status,
        404,
        "a plain directory is no project",
      );
      eq(
        (await page("projects/alpha", bearer(kim))).json.for_you,
        [],
        "a reader sees no for_you on a page",
      );
      eq(
        (await page("projects/alpha")).json.for_you.map((f) => f.text),
        ["Approve alpha's spend."],
        "an admin sees the page's",
      );
    },
  );

  await check(
    'record: for_you is the lines under "For you", for the repository\'s administrators',
    async () => {
      const asAdmin = await rec();
      eq(
        asAdmin.for_you.map((f) => [
          f.path,
          f.branch,
          f.project,
          f.line,
          f.text,
        ]),
        [
          ["STATUS.md", "main", null, 7, "Name the host."],
          [
            "projects/alpha/STATUS.md",
            "project/alpha",
            "projects/alpha",
            7,
            "Approve alpha's spend.",
          ],
        ],
        "the root's, then each project's from its branch",
      );
      eq(
        [
          must(asAdmin.for_you[0], "the root's line").last.sha,
          must(asAdmin.for_you[1], "alpha's line").last.sha,
        ],
        [c1, a1],
        "each line's last change",
      );
      eq((await rec(bearer(kim))).for_you, [], "a reader sees none");
    },
  );

  await check(
    "projects: the list and a project's page, the old route's answer without branches",
    async () => {
      const list = await ok<{
        projects: { path: string; below: number }[];
        next: string | null;
        truncated: boolean;
      }>("GET", `${API}/projects`);
      eq(
        list.projects.map((p) => [p.path, p.below]),
        [
          ["", 3],
          ["projects/alpha", 0],
          ["projects/beta", 1],
          ["projects/beta/parts/gauge", 0],
        ],
        "every project, in path order, the root first",
      );
      eq([list.next, list.truncated], [null, false], "one page");
      const under = await ok<{ projects: { path: string }[] }>(
        "GET",
        `${API}/projects?under=projects/beta`,
      );
      eq(
        under.projects.map((p) => p.path),
        ["projects/beta", "projects/beta/parts/gauge"],
        "under a project",
      );
      const paged = await ok<{ projects: { path: string }[] }>(
        "GET",
        `${API}/projects?after=projects/alpha`,
      );
      eq(
        paged.projects[0]?.path,
        "projects/beta",
        "after a path: the next page",
      );
      const old = await ok<Record<string, unknown>>(
        "GET",
        `${path}?project=projects/beta`,
      );
      const now = await ok<Record<string, unknown>>(
        "GET",
        `${API}/projects?path=projects/beta`,
      );
      const {
        branches: _b,
        branches_total: _t,
        branches_truncated: _x,
        ...rest
      } = old;
      eq(now, rest, "projects?path= is the old page, less branches");
      const root = await ok<{
        project: { path: string } | null;
        status: { path: string; html?: string } | null;
      }>("GET", `${API}/projects?path=`);
      eq(
        [root.project?.path, root.status?.path],
        ["", "STATUS.md"],
        "`path=` is the root",
      );
      expect(
        root.status?.html?.includes("<h2") === true &&
          root.status.html.includes("Name the host."),
        `the status comes rendered: ${root.status?.html ?? "none"}`,
      );
    },
  );

  await check("record: an outsider is refused, a reader allowed", async () => {
    eq(
      (await call("GET", path, { auth: bearer(out) })).status,
      404,
      "outsider",
    );
    eq((await call("GET", path, { auth: null })).status, 401, "anonymous");
    eq((await call("GET", path, { auth: bearer(kim) })).status, 200, "reader");
  });

  await check("record: a later push shows within seconds", async () => {
    await git(work, "checkout", "-q", "main");
    put("STATUS.md", "# The program\n\nAlpha landed.\n");
    const c3 = await commit("status: alpha landed", stranger);
    await git(
      work,
      "push",
      "-q",
      remote(R, sync),
      "main",
      ":refs/heads/fix/typo",
    );
    const t0 = Date.now();
    const r = await poll(
      () => rec(),
      (v) => v.built_from === c3,
      "after the push",
      10_000,
    );
    console.log(
      `INFO record current ${Date.now() - t0} ms after the push returned`,
    );
    eq(r.status.markdown, "# The program\n\nAlpha landed.\n", "new status");
    eq(r.status.last.author.name, "Pat Doe", "its author");
    eq(
      r.branches.map((b) => b.name).sort(),
      ["main", "project/alpha"],
      "the deleted branch is gone",
    );
    eq(
      r.projects.find((p) => p.name === "alpha")!.branch!.behind,
      1,
      "alpha's branch is behind now",
    );
  });

  await check("record: an answered ask leaves for_you", async () => {
    await git(work, "checkout", "-q", "project/alpha");
    put(
      "projects/alpha/STATUS.md",
      "# Alpha\n\nAlpha is reviewed.\n\n## For you\n\nNothing.\n",
    );
    const a2 = await commit("alpha: reviewed", bot);
    await git(work, "push", "-q", remote(R, sync), "project/alpha");
    await poll(
      () => rec(),
      (v) => v.projects.find((p) => p.name === "alpha")?.branch?.sha === a2,
      "after the answer",
    );
    eq(
      (await rec()).for_you.map((f) => f.text),
      ["Nothing."],
      "the answered ask is gone (and the root's, rewritten without the section)",
    );
  });

  await check(
    "record: a board reads the issue index: its schema's states as columns, ranked by number, rolled up from the projects below",
    async () => {
      const board = (p?: string, auth?: string) => readBoard(full, p, auth);
      const empty = await board();
      eq(
        [empty.status, empty.json.columns.flatMap((c) => c.cards)],
        [200, []],
        "a board without issue files: empty",
      );
      await git(work, "checkout", "-q", "main");
      put(
        ".githost/config",
        "status: STATUS.md\nbranch: project/{name}\nissues: issues/\n",
      );
      // The root's schema, which the projects below inherit: its states are the columns.
      put(
        "issues/schema.yaml",
        "$schema: https://json-schema.org/draft/2020-12/schema\nproperties:\n  state:\n    enum: [todo, doing, review, done]\n  rank:\n    type: number\n",
      );
      const issue = (p: string, front: string, body = "") =>
        put(p, `---\n${front}\n---\n${body}`);
      issue(
        "issues/root-1.md",
        "title: Name the host\nstate: todo\nrank: 10",
        "# ignored: the title wins\n",
      );
      issue(
        "issues/root-2.md",
        "state: todo\nrank: 9.5\nassignees: [ana]\nlabels: ui",
        "# Pick the palette\n",
      );
      issue(
        "projects/beta/issues/b-1.md",
        `state: doing\nrank: 1\nassignees: ["@${kim.name.toUpperCase()}"]`,
        "# Measure the gauge\n",
      );
      issue(
        "projects/beta/parts/gauge/issues/g-1.md",
        "state: blocked",
        "# Calibrate\n",
      );
      issue("projects/beta/issues/b-2.md", "rank: a0", "# No state yet\n");
      // A README describes its folder: it's never a card (it has no state, so it would be one).
      put("issues/README.md", "# Filing\n\nOne file per issue.\n");
      const i1 = await commit("issues", stranger);
      await git(work, "push", "-q", remote(R, sync), "main");
      const b = (await boardAt(i1, "the board")).json;
      eq(
        [b.column, b.order, b.pending, b.schema, b.closed],
        [
          "state",
          "rank",
          false,
          { source: "issues/schema.yaml", warnings: [] },
          "done",
        ],
        "its keys, from the root's schema; the last state is closed",
      );
      // The folder README as the board's description is the web page's: neither the API nor MCP's
      // board carries it, so that assertion is retired (docs/api/issues.md "The board").
      const assigned = async (auth?: string, p?: string) =>
        (
          await ok<Record_>(
            "GET",
            `${path}${p === undefined ? "" : `?project=${encodeURIComponent(p)}`}`,
            auth === undefined ? undefined : { auth },
          )
        ).issues;
      eq(
        (await assigned(bearer(kim)))?.for_you.map((c) => [c.path, c.column]),
        [["projects/beta/issues/b-1.md", "doing"]],
        "kim's open issue is in kim's For you (the @ and the case aside)",
      );
      eq(
        (await assigned(bearer(kim), "projects/beta"))?.for_you.length,
        1,
        "and on beta's page",
      );
      eq((await assigned())?.for_you, [], "not in the administrator's");
      eq(
        (await rec()).config.issues,
        "issues",
        "the config names the issue folder",
      );
      const cols = (x: Board): [string | null, number, string[]][] =>
        x.columns.map((c) => [c.value, c.count, c.cards.map((k) => k.title)]);
      eq(
        cols(b),
        [
          [null, 1, ["No state yet"]],
          ["todo", 2, ["Pick the palette", "Name the host"]],
          ["doing", 1, ["Measure the gauge"]],
          ["review", 0, []],
          ["blocked", 1, ["Calibrate"]],
          ["done", 0, []],
        ],
        "No state first (none set), then the schema's states in order, even empty, with a state it doesn't list before the closed one; cards by rank as numbers (9.5 < 10), then by path",
      );
      eq(
        b.columns.filter((c) => c.unlisted).map((c) => [c.value, true]),
        [["blocked", true]],
        "the unlisted state's column says so",
      );
      eq(
        b.outside,
        [{ value: "blocked", count: 1 }],
        "the unlisted state, as a suggestion",
      );
      eq(
        b.columns
          .flatMap((c) => c.cards)
          .filter((k) => k.title === "No state yet" || k.title === "Calibrate")
          .map((k) => [k.column, k.state]),
        [
          [null, null],
          ["blocked", "blocked"],
        ],
        "a card keeps its state as written; one unlisted is in its own column",
      );
      const card = must(must(b.columns[1], "column 1").cards[0], "a card");
      eq(
        [
          card.path,
          card.project,
          card.rank,
          card.state,
          card.assignees,
          card.labels,
        ],
        ["issues/root-2.md", "", "9.5", "todo", ["ana"], ["ui"]],
        "a card",
      );
      const beta = (await board("projects/beta")).json;
      eq(
        cols(beta)
          .filter((c) => c[1] > 0)
          .map((c) => c[2]),
        [["No state yet"], ["Measure the gauge"], ["Calibrate"]],
        "beta's board rolls up the gauge's issues, not the root's, in the root's columns (inherited), the unlisted state before done",
      );
      eq((await board("projects/nope")).status, 404, "no such project");
      eq(
        (await board(undefined, bearer(kim))).status,
        200,
        "a reader reads it",
      );
      eq(
        (await board(undefined, bearer(out))).status,
        404,
        "an outsider doesn't",
      );
      // A drag: one issue's rank and column change; the next push's diff moves it. Kim's is done.
      issue(
        "issues/root-1.md",
        "title: Name the host\nstate: doing\nrank: 0.5",
      );
      issue(
        "projects/beta/issues/b-1.md",
        `state: done\nrank: 1\nassignees: ["@${kim.name.toUpperCase()}"]`,
        "# Measure the gauge\n",
      );
      const i2 = await commit("move: name the host", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      const b2 = (await boardAt(i2, "after the drag")).json;
      eq(
        (await assigned(bearer(kim)))?.for_you,
        [],
        "done, it leaves kim's For you",
      );
      eq(
        b2.columns.find((c) => c.value === "doing")!.cards.map((k) => k.title),
        ["Name the host"],
        "moved, and ranked first (0.5 < 1)",
      );
      eq(
        b2.columns.find((c) => c.value === "todo")!.cards.map((k) => k.title),
        ["Pick the palette"],
        "gone from todo",
      );
      expect(
        !(await rec()).notes.some(
          (n) => n.path.includes("/issues/") || n.path.startsWith("issues/"),
        ),
        "issues aren't notes",
      );
      // An issue filed on a project's branch is on the board as soon as it's pushed, read from there.
      await git(work, "checkout", "-q", "project/alpha");
      issue(
        "projects/alpha/issues/a-1.md",
        "state: todo\nrank: 1",
        "# Filed on the branch\n",
      );
      await commit("file a-1", bot);
      await git(work, "push", "-q", remote(R, sync), "project/alpha");
      await git(work, "checkout", "-q", "main");
      const alphaCards = (
        await poll(
          () => board("projects/alpha"),
          (x) =>
            x.status === 200 && x.json.columns.some((c) => c.cards.length > 0),
          "the branch's issue",
        )
      ).json.columns.flatMap((c) => c.cards);
      eq(
        alphaCards.map((k) => [k.path, k.column, k.branch]),
        [["projects/alpha/issues/a-1.md", "todo", "project/alpha"]],
        "read from project/alpha, without a merge",
      );
      eq(
        (await board()).json.columns
          .flatMap((c) => c.cards)
          .filter((k) => k.project === "projects/alpha")
          .map((k) => k.branch),
        ["project/alpha"],
        "and rolled up into the root's board",
      );
      // Past 20 unlisted states: 20 get columns, and the board says the rest are in "No state".
      for (let i = 0; i < 21; i++)
        issue(
          `issues/many-${String(i).padStart(2, "0")}.md`,
          `state: s${String(i).padStart(2, "0")}`,
          `# Many ${i}\n`,
        );
      const m1 = await commit("many states", stranger);
      await git(work, "push", "-q", remote(R, sync), "main");
      const many = (await boardAt(m1, "the many-states board")).json;
      // That more were left out (`outside_more`) is the web page's: MCP's board doesn't say it.
      eq(many.outside.length, 20, "20 unlisted states as columns");
      // With "blocked", 22 unlisted, each on one card: by count, then name, s19 and s20 are left
      // out, so their cards join "No state yet" there.
      eq(
        many.columns.find((c) => c.value === null)?.count,
        3,
        "the states past 20 are in No state",
      );
      for (let i = 0; i < 21; i++)
        await git(
          work,
          "rm",
          "-q",
          `issues/many-${String(i).padStart(2, "0")}.md`,
        );
      const m2 = await commit("fewer states", stranger);
      await git(work, "push", "-q", remote(R, sync), "main");
      await boardAt(m2, "the board without them");
    },
  );

  await check(
    "record: an issue folder's schema: its file, inherited down the project tree, else the default the docs show",
    async () => {
      type Schema_ = {
        source: string;
        text: string;
        writeTo: string;
        state: { key: string; values: string[]; closed: string | null };
        rank: string;
        warnings: string[];
      };
      const schema = (p?: string) =>
        call<Schema_>(
          "GET",
          `${API}/issues/schema${p === undefined ? "" : `?project=${encodeURIComponent(p)}`}`,
        );
      const root = (await schema()).json;
      eq(
        [root.source, root.state, root.rank],
        [
          "issues/schema.yaml",
          {
            key: "state",
            values: ["todo", "doing", "review", "done"],
            closed: "done",
          },
          "rank",
        ],
        "the root's file",
      );
      const beta = (await schema("projects/beta")).json;
      eq(
        beta.source,
        "issues/schema.yaml",
        "beta has none of its own: the root's",
      );
      // Without a file: the default, byte for byte as the docs show it.
      await git(work, "checkout", "-q", "main");
      await git(work, "rm", "-q", "issues/schema.yaml");
      const s1 = await commit("back to the default schema", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      await indexed(s1, "the default schema");
      const d = (await schema()).json;
      eq(
        [d.source, d.state.values, d.state.closed, d.warnings],
        ["default", ["todo", "doing", "done"], "done", []],
        "the default",
      );
      const docs = readFileSync(
        new URL("../../docs/api/issues.md", import.meta.url),
        "utf8",
      );
      eq(
        docs.includes("```yaml\n" + d.text + "```"),
        true,
        "the default's text is the docs' bytes",
      );
      eq((await schema("projects/nope")).status, 404, "no such project");
      // docs/api/issues.md names the field `writeTo`; the route answers `write_to`
      // (packages/rest/src/record.ts:347), so this stays failing. Last, so the rest is checked.
      eq(
        [root.writeTo, beta.writeTo],
        ["issues/schema.yaml", "projects/beta/issues/schema.yaml"],
        "where to write each project's own file (writeTo)",
      );
    },
  );

  await check(
    "record: due dates: a card says due and past due, and a parent its open children due after it",
    async () => {
      await git(work, "checkout", "-q", "main");
      put(
        "issues/launch.md",
        "---\nstate: doing\ndue: 2026-01-10\n---\n# Launch\n",
      );
      put(
        "issues/launch-copy.md",
        "---\nstate: todo\nparent: launch.md\ndue: 2026-02-01\n---\n# Launch copy\n",
      );
      put(
        "issues/launch-date.md",
        "---\nstate: done\nparent: launch.md\ndue: 2026-03-01\n---\n# Launch date\n",
      );
      put(
        "issues/launch-site.md",
        "---\nstate: todo\nparent: launch.md\ndue: someday\n---\n# Launch site\n",
      );
      const s1 = await commit("a milestone and its children", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      try {
        const b = (await boardAt(s1, "the push indexed")).json;
        const card = (p: string) =>
          b.columns.flatMap((c) => c.cards).find((k) => k.path === p);
        eq(
          [
            "issues/launch.md",
            "issues/launch-copy.md",
            "issues/launch-date.md",
            "issues/launch-site.md",
          ].map((p) => card(p)?.due),
          ["2026-01-10", "2026-02-01", "2026-03-01", null],
          "dates as written, and not a date is none",
        );
        // docs/api/issues.md "Due dates": a card carries past_due (open, and its date has passed) and a
        // parent's `children.late`; MCP's brief card leaves both out, and `issue` has no due at all.
        const dated = (p: string) => {
          const k = card(p);
          return [k?.due, k?.past_due, k?.children?.late ?? null];
        };
        eq(
          [
            dated("issues/launch.md"),
            dated("issues/launch-copy.md"),
            dated("issues/launch-date.md"),
            dated("issues/launch-site.md"),
          ],
          [
            ["2026-01-10", true, 1],
            ["2026-02-01", true, null],
            ["2026-03-01", false, null],
            [null, false, null],
          ],
          "past due only while open, a parent's open children due after it (docs/api/issues.md: a card's past_due and children.late)",
        );
      } finally {
        await git(
          work,
          "rm",
          "-q",
          "issues/launch.md",
          "issues/launch-copy.md",
          "issues/launch-date.md",
          "issues/launch-site.md",
        );
        const s2 = await commit("the milestone goes", bot);
        await git(work, "push", "-q", remote(R, sync), "main");
        await boardAt(s2, "the push indexed");
      }
    },
  );

  await check(
    "record: a board's columns: one added and one renamed, each a commit of the schema file as the writer, the rename moving its issues",
    async () => {
      const board = () => readBoard(full);
      const columns = `${API}/board/columns`;
      await git(work, "checkout", "-q", "main");
      put("issues/col-a.md", "---\nstate: doing\n---\n# Column A\n");
      put("issues/col-b.md", "---\nstate: doing\nrank: 2\n---\n# Column B\n");
      const s1 = await commit("two issues in doing", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      await boardAt(s1, "the push indexed");
      type Changed = {
        schema: string;
        columns: string[];
        moved: number;
        commit: string;
      };
      try {
        // `columns_editable` (the page's hint that columns can change) isn't in MCP's board: a
        // reader's refusal below is what says it.
        eq(
          (
            await call("POST", columns, {
              auth: bearer(kim),
              body: { value: "review" },
            })
          ).status,
          403,
          "a reader may not add a column",
        );
        const added = await call<Changed>("POST", columns, {
          auth: bearer(sync),
          body: { value: "review" },
        });
        eq(
          [
            added.status,
            added.json.schema,
            added.json.columns,
            added.json.moved,
          ],
          [201, "issues/schema.yaml", ["todo", "doing", "review", "done"], 0],
          `added before the closed one, in a schema file written out: ${added.text}`,
        );
        // The board and a rename read the index, which follows the commit (a rename before it has
        // caught up is a 409, apps/repo/src/record/record-writes.ts:898), so wait for it.
        eq(
          (await boardAt(added.json.commit, "the column's commit indexed")).json
            .states,
          ["todo", "doing", "review", "done"],
          "the board's states once the commit is indexed",
        );
        const again = await settled(() =>
          call("POST", columns, {
            auth: bearer(sync),
            body: { value: "review" },
          }),
        );
        eq(again.status, 422, `a column that's there: ${again.text}`);
        const renamed = await settled(() =>
          call<Changed>("PATCH", `${columns}/${encodeURIComponent("doing")}`, {
            auth: bearer(sync),
            body: { value: "in progress" },
          }),
        );
        eq(
          [renamed.status, renamed.json.columns],
          [200, ["todo", "in progress", "review", "done"]],
          `renamed: ${renamed.text}`,
        );
        await git(work, "pull", "-q", remote(R, sync), "main");
        const files = (
          await git(work, "show", "--name-only", "--format=", "HEAD")
        ).split("\n");
        eq(
          [
            await git(work, "log", "-1", "--format=%an|%s|%H"),
            files.includes("issues/col-a.md") &&
              files.includes("issues/col-b.md") &&
              files.includes("issues/schema.yaml"),
            renamed.json.moved,
            readFileSync(join(work, "issues/col-b.md"), "utf8"),
          ],
          [
            `${sync.name}|Rename the doing column to in progress on the root's board|${renamed.json.commit}`,
            true,
            files.length - 1,
            "---\nstate: in progress\nrank: 2\n---\n# Column B\n",
          ],
          "one commit as the writer: the schema and every issue in the column, other lines as they were",
        );
        eq(
          (
            await settled(() =>
              call("PATCH", `${columns}/nope`, {
                auth: bearer(sync),
                body: { value: "yes" },
              }),
            )
          ).status,
          404,
          "no such column",
        );
        // An issue in the column on a project's branch: a rename here would leave it behind there,
        // so it's refused, naming the branch.
        await git(work, "fetch", "-q", remote(R, sync), "project/alpha");
        await git(work, "checkout", "-q", "-B", "project/alpha", "FETCH_HEAD");
        try {
          put(
            "projects/alpha/issues/col-c.md",
            "---\nstate: todo\n---\n# Column C\n",
          );
          await commit("an issue on alpha's branch", bot);
          await git(work, "push", "-q", remote(R, sync), "project/alpha");
          await poll(
            () => readBoard(full, "projects/alpha"),
            (x) =>
              x.json.columns.some((c) =>
                c.cards.some(
                  (k) => k.path === "projects/alpha/issues/col-c.md",
                ),
              ),
            "alpha's issue indexed",
          );
          const split = await settled(() =>
            call("PATCH", `${columns}/todo`, {
              auth: bearer(sync),
              body: { value: "queued" },
            }),
          );
          eq(
            [
              split.status,
              /\d+ issues? in todo (is|are) on project\/alpha/.test(split.text),
            ],
            [422, true],
            `a column with issues on another branch isn't renamed: ${split.text}`,
          );
        } finally {
          await git(
            work,
            "rm",
            "-q",
            "--ignore-unmatch",
            "projects/alpha/issues/col-c.md",
          );
          await commit("alpha's issue goes", bot);
          await git(work, "push", "-q", remote(R, sync), "project/alpha");
          await git(work, "checkout", "-q", "-f", "main");
        }
      } finally {
        // As it was for the checks after: the column's old name back on every issue, then no file.
        await settled(() =>
          call("PATCH", `${columns}/${encodeURIComponent("in progress")}`, {
            auth: bearer(sync),
            body: { value: "doing" },
          }),
        );
        await git(work, "pull", "-q", remote(R, sync), "main");
        await git(
          work,
          "rm",
          "-q",
          "--ignore-unmatch",
          "issues/col-a.md",
          "issues/col-b.md",
          "issues/schema.yaml",
        );
        const s2 = await commit("the columns go back", bot);
        await git(work, "push", "-q", remote(R, sync), "main");
        // The checks after read the default's columns: wait for the root to be back on it (a schema
        // left behind fails here, by name).
        await indexed(s2, "the columns back");
        await poll(
          () => board(),
          (x) =>
            x.status === 200 &&
            x.json.schema.source === "default" &&
            x.json.states.join() === "todo,doing,done",
          "the root's board back on the default schema",
        );
      }
    },
  );

  await check(
    "record: a roll-up board places each card by its own project's schema: a state the page lacks is its own column before the closed one, and isn't outside",
    async () => {
      const board = (p?: string) => readBoard(full, p);
      await git(work, "checkout", "-q", "main");
      // Beta decides its own states: blocked, which the root (the default) doesn't have.
      put(
        "projects/beta/issues/schema.yaml",
        "properties:\n  state:\n    enum: [todo, blocked, done]\n",
      );
      put(
        "projects/beta/issues/cutover.md",
        "---\nstate: blocked\nrank: 1\n---\n# Cutover runbook\n",
      );
      // Gauge, below beta, has no file of its own: beta's, not the root's.
      put(
        "projects/beta/parts/gauge/issues/dial.md",
        "---\nstate: blocked\n---\n# Calibrate the dial\n",
      );
      const s1 = await commit("beta's own states", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      try {
        const root = (await boardAt(s1, "the push indexed")).json;
        const at = (b: Board, path: string) =>
          b.columns.find((c) => c.cards.some((k) => k.path === path))?.value;
        eq(
          [
            root.columns.map((c) => c.value).filter((v) => v !== null),
            root.states,
            at(root, "projects/beta/issues/cutover.md"),
            at(root, "projects/beta/parts/gauge/issues/dial.md"),
            root.outside.some((o) => o.value === "blocked"),
          ],
          [
            ["todo", "doing", "blocked", "done"],
            ["todo", "doing", "done"],
            "blocked",
            "blocked",
            false,
          ],
          "the root's board: Blocked before Done, the card in it, not outside",
        );
        // That a card names the schema it moves by (`card.schema`) is the page's drag-and-drop detail,
        // left out of MCP's board: the card sits in the right column, which is what the schema decides.
        const beta = (await board("projects/beta")).json;
        eq(
          [beta.states, at(beta, "projects/beta/issues/cutover.md")],
          [["todo", "blocked", "done"], "blocked"],
          "beta's own board",
        );
      } finally {
        // Back as it was for the checks after.
        await git(
          work,
          "rm",
          "-q",
          "projects/beta/issues/schema.yaml",
          "projects/beta/issues/cutover.md",
          "projects/beta/parts/gauge/issues/dial.md",
        );
        const s2 = await commit("beta back to the root's states", bot);
        await git(work, "push", "-q", remote(R, sync), "main");
        await boardAt(s2, "the push indexed");
      }
    },
  );

  await check(
    "record: conversations: an issue's comments beside it (shape C), in order, with who added each",
    async () => {
      const conv = (p: string, from?: number, auth?: string) =>
        conversation(p, from, auth);
      await git(work, "checkout", "-q", "main");
      put("issues/root-2/2026-12-01-pat.md", "Which palette?\n");
      await commit("ask about the palette", stranger);
      put("issues/root-2/2026-12-02-bot.md", "The warm one.\n");
      await commit("reply", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      const v = (
        await poll(
          () => conv("issues/root-2.md"),
          (x) => x.status === 200 && x.json.count === 2,
          "the conversation",
        )
      ).json;
      eq(
        [v.title, v.count, v.next],
        ["Pick the palette", 2, null],
        "the issue",
      );
      eq(
        v.comments.map((c) => [c.file, c.body, c.author]),
        [
          ["issues/root-2/2026-12-01-pat.md", "Which palette?", "Pat Doe"],
          ["issues/root-2/2026-12-02-bot.md", "The warm one.", botLogin],
        ],
        "comments in file-name order; each by the commit's author, an agent's commit mapped to its login",
      );
      // The issue's history (each commit, its comment, who pushed it, the front matter's old and new
      // values) and a card's last_comment and `activity` are the web page's: MCP's `issue` carries the
      // timeline only, and no route should serve a commit history of an issue file (docs/api/issues.md
      // "The board" and "Conversations": reads are MCP's). Retired.
      const after2 = (await readBoard(full)).json.columns
        .flatMap((c) => c.cards)
        .find((k) => k.path === "issues/root-2.md");
      eq(
        (
          await mcpTool<{ issue: { comments: number } }>(
            t,
            tokenOf(),
            "issue",
            { repo: full, number: must(after2?.number, "its number") },
          )
        ).structured.issue.comments,
        2,
        "the issue counts its comments",
      );
      eq(
        (await readBoard(full)).json.columns
          .flatMap((c) => c.cards)
          .some((k) => k.path.startsWith("issues/root-2/")),
        false,
        "comments are never cards",
      );
      // A page holds 50: `from` is where the timeline's next page starts.
      for (let n = 0; n < 50; n++)
        put(
          `issues/root-2/2026-12-03-${String(n).padStart(2, "0")}.md`,
          `Comment ${n}.\n`,
        );
      await commit("many comments", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      await poll(
        () => conv("issues/root-2.md"),
        (x) => x.status === 200 && x.json.count === 52,
        "52 comments",
      );
      // `from` pages the timeline (a slice of at most 50 items, up to the last 20, which come with
      // the issue); walking `next` reads every comment once, in order.
      const seen: string[] = [];
      let pages = 0;
      for (let from: number | null = 0; from !== null && pages < 10; pages++) {
        const pg: Awaited<ReturnType<typeof conv>>["json"] = (
          await conv("issues/root-2.md", from)
        ).json;
        expect(pg.comments.length <= 50, `a page of ${pg.comments.length}`);
        seen.push(...pg.comments.map((c) => c.file ?? ""));
        from = pg.next;
      }
      eq(
        [
          seen.length,
          seen[0],
          seen.at(-1),
          [...seen].sort().join() === seen.join(),
          pages > 1,
        ],
        [
          52,
          "issues/root-2/2026-12-01-pat.md",
          "issues/root-2/2026-12-03-49.md",
          true,
          true,
        ],
        "every comment once, in order, over more than one page",
      );
      // Two comments of one date come in the order they were added, not by name; an undated name
      // sits where its commit's time puts it.
      // Commit times have one-second resolution, so each commit names its own.
      const at = async (msg: string, author: string, date: string) => {
        await git(work, "add", ".");
        await git(
          work,
          "commit",
          "-qm",
          msg,
          `--author=${author}`,
          `--date=${date}`,
        );
      };
      put("issues/root-1/2026-12-05-zed.md", "First, from zed.\n");
      await at("zed comments", stranger, "2026-12-05T10:00:00Z");
      put("issues/root-1/2026-12-05-amy.md", "Then amy.\n");
      await at("amy comments", bot, "2026-12-05T11:00:00Z");
      put("issues/root-1/note.md", "Undated, added last.\n");
      await at("an undated comment", bot, "2026-12-06T09:00:00Z");
      await git(work, "push", "-q", remote(R, sync), "main");
      const same = (
        await poll(
          () => conv("issues/root-1.md"),
          (x) => x.status === 200 && x.json.count === 3,
          "root-1's comments",
        )
      ).json;
      eq(
        same.comments.map((c) => c.file),
        [
          "issues/root-1/2026-12-05-zed.md",
          "issues/root-1/2026-12-05-amy.md",
          "issues/root-1/note.md",
        ],
        "by date, then when each was added",
      );
      eq((await conv("issues/nope.md")).status, 404, "no such issue");
      eq(
        (await conv("issues/root-2/2026-12-01-pat.md")).status,
        404,
        "a comment isn't an issue",
      );
      eq(
        (await conv("issues/root-2.md", undefined, bearer(out))).status,
        404,
        "an outsider doesn't read it",
      );
      eq(
        v.opening,
        "# Pick the palette\n",
        "its body as the opening entry (MCP's issue: `body`)",
      );
    },
  );

  await check(
    "record: value counts: the keys a folder's issues use, as what, and their values",
    async () => {
      const counts = (p?: string) =>
        call<Counts>(
          "GET",
          `${API}/issues/counts${p === undefined ? "" : `?project=${encodeURIComponent(p)}`}`,
        );
      const root = (await counts()).json;
      const key = (x: Counts, k: string) => x.keys.find((y) => y.key === k);
      eq(root.issues, 2, "the root's own issues");
      eq(
        [key(root, "state")?.count, key(root, "state")?.types],
        [2, { string: 2 }],
        "state: both issues, as a string",
      );
      eq(
        key(root, "state")
          ?.values.map((v) => [v.value, v.count])
          .sort(),
        [
          ["doing", 1],
          ["todo", 1],
        ],
        "its values, after the drag moved root-1 to doing",
      );
      eq(
        [key(root, "assignees")?.types, key(root, "assignees")?.values],
        [{ list: 1 }, [{ value: "ana", count: 1 }]],
        "a list, its items counted",
      );
      // A push changes it by its diff: a new key, and a value leaving.
      await git(work, "checkout", "-q", "main");
      put(
        "issues/root-2.md",
        "---\nstate: done\nrank: a0\nassignees: [ana]\nlabels: ui\ndue: 2026-12-20\n---\n# Pick the palette\n",
      );
      const s1 = await commit("root-2 done, with a due date", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      await indexed(s1, "the counts");
      // A card's `updated` (dated by its own last change) and an issue's history (the push's commit
      // with the state's old and new value) are the web page's: MCP's board and `issue` carry
      // neither, and no route serves them (docs/api/issues.md "The board"). Retired.
      const after = (await counts()).json;
      eq(
        key(after, "state")
          ?.values.map((v) => [v.value, v.count])
          .sort(),
        [
          ["doing", 1],
          ["done", 1],
        ],
        "todo is gone, done arrived",
      );
      eq(key(after, "due")?.types, { date: 1 }, "a date");
      eq(
        (await counts("projects/beta")).json.keys.map((k) => k.key).sort(),
        ["assignees", "rank", "state"],
        "beta's own issues' keys",
      );
      eq((await counts("projects/nope")).status, 404, "no such project");
    },
  );

  await check(
    "record: decisions: open ones, whom they ask, and who decided (the commit, and its witnessed pusher)",
    async () => {
      const one = (p: string, auth?: string) => decision(p, auth);
      eq(
        [(await rec()).decisions?.open, (await rec()).decisions?.decided],
        [[], []],
        "no decision files, no decisions",
      );
      await git(work, "checkout", "-q", "main");
      put(
        ".githost/config",
        "status: STATUS.md\nbranch: project/{name}\nissues: issues/\ndecisions: decisions/\nboard:\n  column: state\n  order: rank\n",
      );
      put(
        "decisions/ship.md",
        `---\noptions: [friday, monday]\nrecommend: friday\nfor: ${ana.name}\n---\n# Ship on Friday?\n\n## friday\nSooner.\n`,
      );
      put(
        "projects/beta/decisions/name.md",
        `---\noptions: [gauge, meter]\nfor: [${sync.name}]\n---\n# Name the part\n`,
      );
      put(
        "projects/beta/decisions/owner.md",
        "---\noptions: [yes, no]\n---\n# Anyone's call\n",
      );
      const d1 = await commit("decisions", stranger);
      await git(work, "push", "-q", remote(R, sync), "main");
      const r1 = await poll(
        rec,
        (x) => x.decisions?.open_total === 3 && x.built_from === d1,
        "three open decisions",
      );
      eq(r1.decisions!.decided, [], "none decided");
      eq(
        r1.decisions!.for_you.map((d) => d.path),
        ["projects/beta/decisions/owner.md"],
        "an administrator is asked what names nobody",
      );
      eq(
        (await rec(bearer(ana))).decisions!.for_you.map((d) => d.title),
        ["Ship on Friday?"],
        "a reader is asked what names them",
      );
      eq(
        (await ok<Record_>("GET", `${path}?project=projects/beta`))
          .decisions!.open.map((d) => d.path)
          .sort(),
        ["projects/beta/decisions/name.md", "projects/beta/decisions/owner.md"],
        "a project's page: its own",
      );
      expect(
        !r1.notes.some((n) => n.path.includes("decisions/")),
        "decisions aren't notes",
      );
      eq(
        (await readBoard(full)).json.columns
          .flatMap((c) => c.cards)
          .some((k) => k.path.includes("decisions/")),
        false,
        "nor cards",
      );
      const page = (await one("projects/beta/decisions/name.md", bearer(sync)))
        .json;
      eq(
        [
          page.title,
          page.options,
          page.recommend,
          page.for,
          page.decided,
          page.viewer,
        ],
        [
          "Name the part",
          ["gauge", "meter"],
          null,
          [sync.name],
          null,
          { can_decide: true, reason: null },
        ],
        "its page, for whom it asks",
      );
      eq(
        [page.oid.length, page.body],
        [40, "# Name the part\n"],
        "its blob and body",
      );
      eq(
        (await one("projects/beta/decisions/name.md", bearer(ana))).json.viewer,
        { can_decide: false, reason: "not_asked" },
        "a reader can't decide it",
      );
      eq(
        (await one("decisions/ship.md", bearer(ana))).json.viewer,
        { can_decide: false, reason: "no_write" },
        "nor one asking them: they can't write",
      );
      eq((await one("decisions/nope.md")).status, 404, "no such decision");
      eq(
        (await one("decisions/ship.md", bearer(out))).status,
        404,
        "an outsider sees none",
      );
      // The tap: a /files commit by the one asked, setting `decided`, on the page's blob.
      const r = await call<{ commit: { sha: string } }>(
        "POST",
        `/api/v3/repos/acceptance/${R}/files`,
        {
          auth: bearer(sync),
          body: {
            expect: d1,
            message: "Decide: gauge",
            edits: [
              {
                path: "projects/beta/decisions/name.md",
                content: `---\noptions: [gauge, meter]\nfor: [${sync.name}]\ndecided: gauge\n---\n# Name the part\n\n## Decision\nShort.\n`,
              },
            ],
          },
        },
      );
      eq(r.status, 201, `the tap (${r.text})`);
      const tap = r.json.commit.sha;
      const done = (
        await poll(
          () => one("projects/beta/decisions/name.md", bearer(sync)),
          (x) => x.json.decided === "gauge",
          "decided",
        )
      ).json;
      eq(
        [
          done.decided_by?.sha,
          done.decided_by?.login,
          done.decided_by?.pusher,
          done.known,
          done.reported,
        ],
        [tap, sync.name, sync.name, true, false],
        "who decided: the commit, its author and its witnessed pusher",
      );
      // A reported answer, pushed with other work: the setter is the commit that set it.
      await git(work, "pull", "-q", remote(R, sync), "main");
      put(
        "decisions/ship.md",
        `---\noptions: [friday, monday]\nrecommend: friday\nfor: ${ana.name}\ndecided: friday\nreported: true\n---\n# Ship on Friday?\n`,
      );
      const set = await commit("Record the owner's answer: friday", bot);
      put("STATUS.md", "# The program\n\nShipping Friday.\n");
      const after = await commit("status", stranger);
      await git(work, "push", "-q", remote(R, sync), "main");
      const r2 = await poll(
        rec,
        (x) => x.built_from === after && x.decisions?.decided.length === 2,
        "two decided",
      );
      eq(
        r2.decisions!.decided.map((d) => [
          d.path,
          d.decided,
          d.reported,
          d.decided_by?.sha,
          d.decided_by?.pusher?.login,
        ]),
        [
          ["decisions/ship.md", "friday", true, set, sync.name],
          ["projects/beta/decisions/name.md", "gauge", false, tap, sync.name],
        ],
        "most recently decided first",
      );
      eq(
        [r2.decisions!.open_total, r2.decisions!.for_you.length],
        [1, 1],
        "one still open",
      );
      // Feedback: sync asks (a push after the index is built, so it's a diff that brings the file
      // in); someone else adds text under "## Feedback"; it waits on sync until they change the file.
      const owner = "projects/beta/decisions/budget.md";
      const mine = async () =>
        (await rec(bearer(sync))).decisions!.for_you.map((d) => d.path);
      const files = async (
        auth: string | undefined,
        expect: string,
        content: string,
      ) => {
        const w = await call<{ commit: { sha: string } }>(
          "POST",
          `/api/v3/repos/acceptance/${R}/files`,
          {
            ...(auth === undefined ? {} : { auth }),
            body: {
              expect,
              message: "Feedback",
              edits: [{ path: owner, content }],
            },
          },
        );
        eq(w.status, 201, `a /files commit (${w.text})`);
        return w.json.commit.sha;
      };
      const asked = await files(
        bearer(sync),
        after,
        "---\noptions: [yes, no]\n---\n# Spend it?\n",
      );
      await poll(
        () => one(owner, bearer(sync)),
        (x) => x.status === 200,
        "asked",
      );
      eq(await mine(), [], "nothing waits on the asker yet");
      const fb = await files(
        undefined,
        asked,
        "---\noptions: [yes, no]\n---\n# Spend it?\n\n## Feedback\nWhat would no cost?\n",
      );
      const withFeedback = (
        await poll(
          () => one(owner, bearer(sync)),
          (x) => x.status === 200 && x.json.feedback !== null,
          "feedback",
        )
      ).json;
      eq(
        [
          withFeedback.asked_by?.login,
          withFeedback.feedback?.login === sync.name,
        ],
        [sync.name, false],
        "asked by sync; the feedback is someone else's",
      );
      eq(await mine(), [owner], "it waits on the asker");
      await files(
        bearer(sync),
        fb,
        "---\noptions: [yes, no, later]\n---\n# Spend it?\n\n## Feedback\nWhat would no cost?\n\n## later\nAfter the launch.\n",
      );
      await poll(
        () => one(owner, bearer(sync)),
        (x) => x.json.options.length === 3,
        "revised",
      );
      eq(
        [(await one(owner, bearer(sync))).json.feedback, await mine()],
        [null, []],
        "the asker's revision answers it",
      );
      // A mirror: sync pushes every commit, but the authors are who asked and who answered.
      await git(work, "pull", "-q", remote(R, sync), "main");
      const mirrored = "projects/beta/decisions/mirror.md";
      const anaLogin = ana.name;
      const anaAuthor = `Ana <${anaLogin}@agents.invalid>`;
      put(
        mirrored,
        `---\noptions: [x, y]\nfor: [${anaLogin}]\n---\n# Which?\n`,
      );
      await commit("Ask which", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      const askedM = (
        await poll(
          () => one(mirrored, bearer(sync)),
          (x) => x.status === 200,
          "mirrored ask",
        )
      ).json;
      eq(
        // The REST page's `pushed_by` on an asker is always null for now (docs/api/decisions.md), and
        // MCP's `decision` leaves it out: the pusher is checked on who decided, above.
        [askedM.asked_by?.login, askedM.asked_by?.name, askedM.feedback],
        [botLogin, "Bot", null],
        "asked by the commit's author, pushed by the mirror",
      );
      put(
        mirrored,
        `---\noptions: [x, y]\nfor: [${anaLogin}]\n---\n# Which?\n\n## Feedback\nWhat is y?\n`,
      );
      await commit("Feedback on which", anaAuthor);
      await git(work, "push", "-q", remote(R, sync), "main");
      const fedM = (
        await poll(
          () => one(mirrored, bearer(sync)),
          (x) => x.status === 200 && x.json.feedback !== null,
          "mirrored feedback",
        )
      ).json;
      eq(
        [fedM.asked_by?.login, fedM.feedback?.login],
        [botLogin, anaLogin],
        "the feedback is the other author's, though sync pushed both",
      );
      put(
        mirrored,
        `---\noptions: [x, y, z]\nfor: [${anaLogin}]\n---\n# Which?\n\n## Feedback\nWhat is y?\n\n## z\nNeither.\n`,
      );
      await commit("Add z", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      const revisedM = (
        await poll(
          () => one(mirrored, bearer(sync)),
          (x) => x.json.options.length === 3,
          "mirrored revision",
        )
      ).json;
      eq(
        [revisedM.asked_by?.login, revisedM.feedback],
        [botLogin, null],
        "the asking author's revision answers it",
      );
    },
  );

  await check(
    "record: a branched project's issues are its branch and the default branch, unioned by path against where they last met",
    async () => {
      const dir = "projects/alpha/issues";
      const issue = (name: string, state: string) =>
        put(`${dir}/${name}`, `---\nstate: ${state}\n---\n# ${name}\n`);
      const cards = async () =>
        (await readBoard(full, "projects/alpha")).json.columns
          .flatMap((c) => c.cards)
          .filter((k) => k.path.startsWith(`${dir}/u-`))
          .map((k) => [k.path.slice(dir.length + 1), k.state, k.branch])
          .sort((x, y) => String(x[0]).localeCompare(String(y[0])));
      // Filed on main: on the branched project's board without a merge.
      await git(work, "checkout", "-q", "main");
      issue("u-edit.md", "todo");
      issue("u-main-gone.md", "todo");
      issue("u-branch-gone.md", "todo");
      await commit("file three of alpha's issues on main", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      const filed = [
        ["u-branch-gone.md", "todo", null],
        ["u-edit.md", "todo", null],
        ["u-main-gone.md", "todo", null],
      ];
      await poll(cards, (x) => x.length === 3, "main's issues");
      eq(await cards(), filed, "read from main");
      // The branch merges main; then each side edits one file and deletes another, and main files one more.
      await git(work, "fetch", "-q", remote(R, sync), "project/alpha");
      await git(work, "checkout", "-q", "-B", "project/alpha", "FETCH_HEAD");
      await git(work, "merge", "-q", "--no-edit", "-X", "ours", "main");
      issue("u-edit.md", "doing");
      await git(work, "rm", "-q", `${dir}/u-branch-gone.md`);
      await commit("alpha: start u-edit, drop u-branch-gone", bot);
      await git(work, "push", "-q", remote(R, sync), "project/alpha");
      await git(work, "checkout", "-q", "main");
      issue("u-edit.md", "done");
      await git(work, "rm", "-q", `${dir}/u-main-gone.md`);
      issue("u-main-new.md", "todo");
      await commit("close u-edit, drop u-main-gone, file u-main-new", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      const after = [
        ["u-edit.md", "doing", "project/alpha"],
        ["u-main-new.md", "todo", null],
      ];
      await poll(
        cards,
        (x) => JSON.stringify(x) === JSON.stringify(after),
        "both sides' changes",
      );
      eq(
        await cards(),
        after,
        "both changed u-edit: the branch's; each side's deletion since they met wins; main's new file shows",
      );
      // "marked diverged: true" (docs/api/issues.md "The board"): MCP's brief card has no `diverged`
      // (apps/mcp/src/tools/board-tools.ts `brief`), so the mark stays failing.
      const marks = (await readBoard(full, "projects/alpha")).json.columns
        .flatMap((c) => c.cards)
        .filter((k) => k.path.startsWith(`${dir}/u-`))
        .map((k) => [k.path.slice(dir.length + 1), k.diverged])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0])));
      eq(
        marks,
        [
          ["u-edit.md", true],
          ["u-main-new.md", false],
        ],
        "the card both sides changed is marked diverged",
      );
    },
  );

  await check(
    "record: a card says when each assignee last updated a ref here, and null for one who never has",
    async () => {
      await git(work, "checkout", "-q", "main");
      await git(work, "pull", "-q", remote(R, sync), "main");
      const p = "issues/active.md";
      put(
        p,
        `---\nstate: todo\nassignees: ["@${sync.name.toUpperCase()}", nobody-here]\n---\n# Who's around\n`,
      );
      await commit("file active", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      const card = async () =>
        (await readBoard(full)).json.columns
          .flatMap((c) => c.cards)
          .find((k) => k.path === p);
      const k = (await poll(card, (x) => x !== undefined, "the card"))!;
      // docs/api/issues.md names no `assignees_active`, and nothing on the system makes it (only the
      // old gateway's record.ts did): MCP's card has no such field, so this stays failing.
      const active = must(k.assignees_active, "the card's assignees_active");
      const mine = active[`@${sync.name.toUpperCase()}`];
      expect(
        typeof mine === "string" && Date.now() - Date.parse(mine) < 10 * 60_000,
        `sync pushed just now, matched case aside and with "@": ${JSON.stringify(active)}`,
      );
      eq(active["nobody-here"], null, "never updated a ref here");
    },
  );

  await check(
    "projects: any repository makes a project or an issue with no setup, one commit as the caller",
    async () => {
      const P = `${R}-plain`;
      await mkRepo(P, { writers: [sync], readers: [kim] });
      const plain = join(tmp, "record-plain");
      await git(tmp, "init", "-q", "-b", "main", plain);
      writeFileSync(join(plain, "README.md"), "code\n");
      await git(plain, "add", ".");
      await git(plain, "commit", "-qm", "code", `--author=${stranger}`);
      await git(plain, "push", "-q", remote(P, sync), "main");
      // The record reads a repository's first push before it has an issue folder to write to.
      await poll(
        () =>
          ok<Record_>("GET", `/api/repos/acceptance/${P}/record`, {
            auth: bearer(sync),
          }),
        (v) => !v.pending && v.built_from !== null,
        "the plain repository's record",
      );
      const made = await call<{ path: string; commit: string }>(
        "POST",
        `/api/repos/acceptance/${P}/projects`,
        { auth: bearer(sync), body: { name: "Web UI", parent: "projects" } },
      );
      eq(
        [made.status, made.json.path],
        [201, "projects/web-ui/STATUS.md"],
        "a project: its folder and status file",
      );
      eq(
        (
          await call("POST", `/api/repos/acceptance/${P}/projects`, {
            auth: bearer(sync),
            body: { name: "web ui", parent: "projects" },
          })
        ).status,
        409,
        "the folder holds one already",
      );
      eq(
        (
          await call("POST", `/api/repos/acceptance/${P}/projects`, {
            auth: bearer(kim),
            body: { name: "Mine" },
          })
        ).status,
        403,
        "a reader can't",
      );
      eq(
        (
          await call("POST", `/api/repos/acceptance/${P}/projects`, {
            auth: bearer(sync),
            body: { name: "x", parent: "../up" },
          })
        ).status,
        422,
        "a parent with .. is refused",
      );
      const issue = await call<{ subject: string; commit: string | null }>(
        "POST",
        `/api/repos/acceptance/${P}/conversations`,
        { auth: bearer(sync), body: { title: "First bug" } },
      );
      eq(
        [issue.status, issue.json.subject, typeof issue.json.commit],
        [201, "file:issues/first-bug.md", "string"],
        `an issue file, its folder made by the same commit: ${issue.text}`,
      );
      const page = await poll(
        () =>
          ok<{
            projects: { path: string; status_line: string | null }[];
          }>("GET", `/api/repos/acceptance/${P}/projects?path=`, {
            auth: bearer(sync),
          }),
        (v) => v.projects.length === 1,
        "the new project on the root's page",
      );
      eq(
        page.projects.map((p) => [p.path, p.status_line]),
        [["projects/web-ui", "Just started."]],
        "the project, after the pass",
      );
      const board = await poll(
        () => readBoard(`acceptance/${P}`, undefined, bearer(sync)),
        (b) => b.json?.columns.some((c) => c.cards.length > 0) === true,
        "the issue on the board",
      );
      eq(
        board.json.columns.flatMap((c) => c.cards.map((k) => k.path)),
        ["issues/first-bug.md"],
        "the issue on the root's board",
      );
    },
  );
}
