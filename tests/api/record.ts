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
import { must, type Helpers, type Principal } from "./types.ts";

/** A commit as the record names it, and who wrote it (an agent mapped to the person it works for). */
interface Author {
  login: string | null;
  name: string;
  email: string;
  kind: string;
  owner?: string;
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
/** GET /api/repos/:repo/record/board (docs/API.md "The board"). */
interface Card {
  path: string;
  project: string;
  title: string;
  schema: {
    project: string;
    column: string;
    order: string;
    due: string;
    states: string[];
  } | null;
  due: string | null;
  past_due: boolean;
  children: { total: number; closed: number; late: number } | null;
  column: string | null;
  state: string | null;
  rank: string | null;
  assignees: string[];
  labels: string[];
  branch: string | null;
  diverged: boolean;
  assignees_active: Record<string, string | null>;
  comments: number;
  last_comment: Asker | null;
  updated: string | null;
  activity: string | null;
}
/** GET …/record/counts (docs/api/record.md "Value counts"). */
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
/** GET …/record/conversation (docs/api/record.md "Conversations"). */
interface Entry {
  path: string;
  author: Asker | null;
  markdown: string;
  truncated: boolean;
}
interface Conversation {
  path: string;
  title: string;
  front: Record<string, unknown>;
  opening: Entry;
  count: number;
  comments: Entry[];
  next: string | null;
  history: {
    entries: {
      sha: string;
      author: { login: string | null; name: string };
      pushed_by: string | null;
      changed: Record<string, { old: unknown; new: unknown }>;
      body: boolean;
      comments: string[];
    }[];
    earlier: "dropped" | "not_indexed" | null;
    path: string;
  };
}
interface Description {
  path: string;
  markdown: string;
  truncated: boolean;
  branch: string | null;
}
interface Board {
  column: string;
  order: string;
  pending: boolean;
  built_from: string | null;
  columns: {
    value: string | null;
    count: number;
    cards: Card[];
    unlisted: boolean;
    color: string | null;
    description: string | null;
    limit: number | null;
  }[];
  schema: { source: string; warnings: string[] };
  closed: string | null;
  states: string[];
  due: string | null;
  outside: { value: string; count: number }[];
  outside_more: boolean;
  description: Description | null;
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
interface DecisionPage extends Decision {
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
  issues: { for_you: Card[] } | null;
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
  computed_at: number;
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
  const { check, eq, ok, call, git, tmp, mk, bearer, remote, R: base } = t;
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
  // authors), a second agent named in a line, and an outsider.
  const sync = await mk("rec-sync");
  const ana = await ok<Principal & { login?: string }>("POST", "/api/users", {
    body: { login: `rec-ana-${base}` },
  });
  const { login: botLogin } = await ok<{ login: string }>(
    "POST",
    "/api/v3/user/agents",
    { auth: bearer(ana), body: { login: `rec-bot-${base}` } },
  );
  const kim = await mk("rec-kim");
  const out = await mk("rec-out");
  await ok("POST", "/api/repos", {
    body: { name: R, writers: [sync.name], readers: [kim.name, ana.name] },
  });
  const path = `/api/repos/${R}/record`;
  const rec = (auth?: string) =>
    ok<Record_>("GET", path, auth !== undefined ? { auth } : undefined);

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
        `/api/repos/${R}/projects?path=`,
      );
      eq(
        [root.status, root.json.project, root.json.status],
        [200, null, null],
        "the root's page answers, empty",
      );
      const list = await ok<{ projects: unknown[]; next: string | null }>(
        "GET",
        `/api/repos/${R}/projects`,
      );
      eq([list.projects, list.next], [[], null], "no projects");
      eq(
        (await call("GET", `/api/repos/${R}/projects/nope`)).status,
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
      eq(
        (await ok<{ record: boolean }>("GET", `/api/repos/${R}`)).record,
        true,
        "GET repo: record",
      );
      expect(
        typeof r.computed_at === "number" && r.computed_at > 0,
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
        {
          login: botLogin,
          name: "Bot",
          email: `${botLogin}@agents.invalid`,
          kind: "agent",
          owner: ana.login ?? ana.name,
        },
        "status author",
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
        beta.authors.map((a) => [a.login, a.kind, a.name]),
        [
          [null, "unknown", "Pat Doe"],
          [botLogin, "agent", "Bot"],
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
          a.author.email !== `${sync.name}@agents.invalid` &&
            typeof a.date === "string",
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
      }>("GET", `/api/repos/${R}/projects`);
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
        `/api/repos/${R}/projects?under=projects/beta`,
      );
      eq(
        under.projects.map((p) => p.path),
        ["projects/beta", "projects/beta/parts/gauge"],
        "under a project",
      );
      const paged = await ok<{ projects: { path: string }[] }>(
        "GET",
        `/api/repos/${R}/projects?after=projects/alpha`,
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
        `/api/repos/${R}/projects?path=projects/beta`,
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
      }>("GET", `/api/repos/${R}/projects?path=`);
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
      const board = (p?: string, auth?: string) =>
        call<Board>(
          "GET",
          `${path}/board${p === undefined ? "" : `?project=${encodeURIComponent(p)}`}`,
          auth !== undefined ? { auth } : undefined,
        );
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
      const b = (
        await poll(
          () => board(),
          (x) => x.status === 200 && x.json.built_from === i1,
          "the board",
        )
      ).json;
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
      eq(
        [b.description?.path, b.description?.markdown, b.description?.branch],
        ["issues/README.md", "# Filing\n\nOne file per issue.\n", null],
        "the root folder's README is the board's description",
      );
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
        [b.outside, b.outside_more],
        [[{ value: "blocked", count: 1 }], false],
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
      const b2 = (
        await poll(
          () => board(),
          (x) => x.status === 200 && x.json.built_from === i2,
          "after the drag",
        )
      ).json;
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
      const many = (
        await poll(
          () => board(),
          (x) => x.status === 200 && x.json.built_from === m1,
          "the many-states board",
        )
      ).json;
      eq(
        [many.outside.length, many.outside_more],
        [20, true],
        "20 unlisted states as columns, and more said",
      );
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
      await poll(
        () => board(),
        (x) => x.status === 200 && x.json.built_from === m2,
        "the board without them",
      );
    },
  );

  await check(
    "record: an issue folder's schema: its file, inherited down the project tree, else the default the docs show",
    async () => {
      type Schema_ = {
        source: string;
        text: string;
        write_to: string;
        state: { key: string; values: string[]; closed: string | null };
        rank: string;
        warnings: string[];
      };
      const schema = (p?: string) =>
        call<Schema_>(
          "GET",
          `${path}/schema${p === undefined ? "" : `?project=${encodeURIComponent(p)}`}`,
        );
      const root = (await schema()).json;
      eq(
        [root.source, root.state, root.rank, root.write_to],
        [
          "issues/schema.yaml",
          {
            key: "state",
            values: ["todo", "doing", "review", "done"],
            closed: "done",
          },
          "rank",
          "issues/schema.yaml",
        ],
        "the root's file",
      );
      const beta = (await schema("projects/beta")).json;
      eq(
        [beta.source, beta.write_to],
        ["issues/schema.yaml", "projects/beta/issues/schema.yaml"],
        "beta has none of its own: the root's, and where to write its own",
      );
      // Without a file: the default, byte for byte as the docs show it.
      await git(work, "checkout", "-q", "main");
      await git(work, "rm", "-q", "issues/schema.yaml");
      const s1 = await commit("back to the default schema", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      await poll(
        () => call<Board>("GET", `${path}/board`),
        (x) => x.status === 200 && x.json.built_from === s1,
        "the push indexed",
      );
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
    },
  );

  await check(
    "record: due dates: a card and a conversation say due and past due, a parent its open children due after it, and the board filters by date",
    async () => {
      const board = (q = "") => call<Board>("GET", `${path}/board${q}`);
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
      const b = (
        await poll(
          () => board(),
          (x) => x.status === 200 && x.json.built_from === s1,
          "the push indexed",
        )
      ).json;
      const card = (p: string) =>
        b.columns.flatMap((c) => c.cards).find((k) => k.path === p);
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
        "dates as written, past due only while open, a parent's open children due after it, and not a date is none",
      );
      const by = (await board("?due=2026-01-31")).json;
      eq(
        [
          by.due,
          by.columns
            .flatMap((c) => c.cards)
            .map((k) => k.path)
            .filter((p) => p.startsWith("issues/launch")),
        ],
        ["2026-01-31", ["issues/launch.md"]],
        "?due= keeps the cards due by then",
      );
      eq((await board("?due=soon")).status, 422, "?due= must be a date");
      const conv = (
        await call<{
          subject: { due: string | null; past_due: boolean };
          children: { late: { id: string; due: string }[] };
        }>(
          "GET",
          `/api/repos/${R}/conversations/${encodeURIComponent("file:issues/launch.md")}`,
        )
      ).json;
      eq(
        [conv.subject.due, conv.subject.past_due, conv.children.late],
        [
          "2026-01-10",
          true,
          [
            {
              id: "file:issues/launch-copy.md",
              title: "Launch copy",
              due: "2026-02-01",
            },
          ],
        ],
        "the parent's conversation names its open child due after it",
      );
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
      await poll(
        () => board(),
        (x) => x.status === 200 && x.json.built_from === s2,
        "the push indexed",
      );
    },
  );

  await check(
    "record: a board's columns: one added and one renamed, each a commit of the schema file as the writer, the rename moving its issues",
    async () => {
      const board = () => call<Board>("GET", `${path}/board`);
      const columns = `${path}/board/columns`;
      await git(work, "checkout", "-q", "main");
      put("issues/col-a.md", "---\nstate: doing\n---\n# Column A\n");
      put("issues/col-b.md", "---\nstate: doing\nrank: 2\n---\n# Column B\n");
      const s1 = await commit("two issues in doing", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      await poll(
        () => board(),
        (x) => x.status === 200 && x.json.built_from === s1,
        "the push indexed",
      );
      type Changed = {
        schema: string;
        columns: string[];
        moved: number;
        commit: string;
      };
      try {
        const editable = async (who: { token: string }) =>
          (
            await call<{ columns_editable: boolean }>("GET", `${path}/board`, {
              auth: bearer(who),
            })
          ).json.columns_editable;
        eq(
          [await editable(kim), await editable(sync)],
          [false, true],
          "columns_editable: a reader may not change the columns, a writer may",
        );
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
        eq(
          (
            await call("POST", columns, {
              auth: bearer(sync),
              body: { value: "review" },
            })
          ).status,
          422,
          "a column that's there",
        );
        // Read-your-writes: the next board has it.
        eq(
          (await board()).json.states,
          ["todo", "doing", "review", "done"],
          "the board's states at once",
        );
        const renamed = await call<Changed>(
          "PATCH",
          `${columns}/${encodeURIComponent("doing")}`,
          { auth: bearer(sync), body: { value: "in progress" } },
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
            await call("PATCH", `${columns}/nope`, {
              auth: bearer(sync),
              body: { value: "yes" },
            })
          ).status,
          404,
          "no such column",
        );
        // A column's details: color, description and limit, each a commit of the schema file.
        const review = `${columns}/review`;
        const detailed = await call<Changed>("PATCH", review, {
          auth: bearer(sync),
          body: {
            color: "blue",
            description: "Waiting on a  second pair of eyes ",
            limit: 2,
          },
        });
        const reviewCol = async () =>
          (await board()).json.columns.find((c) => c.value === "review");
        const shown = await reviewCol();
        eq(
          [
            detailed.status,
            detailed.json.moved,
            shown?.color,
            shown?.description,
            shown?.limit,
            (await board()).json.columns.find((c) => c.value === "todo")?.color,
          ],
          [200, 0, "blue", "Waiting on a second pair of eyes", 2, null],
          `a column's details on the board at once: ${detailed.text}`,
        );
        await git(work, "pull", "-q", remote(R, sync), "main");
        eq(
          [
            await git(work, "log", "-1", "--format=%an|%s"),
            /\n {4}x-columns:\n {6}review: \{color: blue, description: Waiting on a second pair of eyes, limit: 2\}\n/.test(
              readFileSync(join(work, "issues/schema.yaml"), "utf8"),
            ),
          ],
          [
            `${sync.name}|Edit the review column's details on the root's board`,
            true,
          ],
          "written beside the enum, on one line, as the writer",
        );
        const unlimited = await call<Changed>("PATCH", review, {
          auth: bearer(sync),
          body: { limit: null },
        });
        await git(work, "pull", "-q", remote(R, sync), "main");
        eq(
          [
            unlimited.status,
            (await reviewCol())?.limit,
            (await reviewCol())?.color,
            await git(work, "log", "-1", "--format=%s"),
          ],
          [
            200,
            null,
            "blue",
            "Remove the review column's limit on the root's board",
          ],
          "null clears one detail, the others kept",
        );
        eq(
          [
            (
              await call("PATCH", review, {
                auth: bearer(sync),
                body: { color: "teal" },
              })
            ).status,
            (await call("PATCH", review, { auth: bearer(sync), body: {} }))
              .status,
            (
              await call("PATCH", review, {
                auth: bearer(kim),
                body: { limit: 3 },
              })
            ).status,
          ],
          [422, 422, 403],
          "a color not on the list, nothing to change, and a reader, refused",
        );
        // Deleting: never the closed column, nor one with issues in it.
        const del = (v: string, who = sync) =>
          call<Changed>("DELETE", `${columns}/${encodeURIComponent(v)}`, {
            auth: bearer(who),
          });
        const closed = await del("done");
        const full = await del("in progress");
        eq(
          [
            closed.status,
            /closed column/.test(closed.text),
            full.status,
            /\d+ issues are in in progress: move them to another column first/.test(
              full.text,
            ),
            (await del("review", kim)).status,
          ],
          [422, true, 422, true, 403],
          `refused: the closed column, a column with issues, a reader: ${full.text}`,
        );
        const gone = await del("review");
        await git(work, "pull", "-q", remote(R, sync), "main");
        eq(
          [
            gone.status,
            gone.json.columns,
            (await board()).json.states,
            await git(work, "log", "-1", "--format=%an|%s"),
            readFileSync(join(work, "issues/schema.yaml"), "utf8").includes(
              "x-columns",
            ),
          ],
          [
            200,
            ["todo", "in progress", "done"],
            ["todo", "in progress", "done"],
            `${sync.name}|Delete the review column from the root's board`,
            false,
          ],
          "an empty column deleted, its details with it, in one commit as the writer",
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
            () =>
              call(
                "GET",
                `/api/repos/${R}/conversations/${encodeURIComponent("file:projects/alpha/issues/col-c.md")}`,
              ),
            (x) => x.status === 200,
            "alpha's issue indexed",
          );
          const split = await call("PATCH", `${columns}/todo`, {
            auth: bearer(sync),
            body: { value: "queued" },
          });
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
        await call("PATCH", `${columns}/${encodeURIComponent("in progress")}`, {
          auth: bearer(sync),
          body: { value: "doing" },
        });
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
        await poll(
          () => board(),
          (x) =>
            x.status === 200 &&
            x.json.built_from === s2 &&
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
      const board = (p?: string) =>
        call<Board>(
          "GET",
          `${path}/board${p === undefined ? "" : `?project=${encodeURIComponent(p)}`}`,
        );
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
      const root = (
        await poll(
          () => board(),
          (x) => x.status === 200 && x.json.built_from === s1,
          "the push indexed",
        )
      ).json;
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
      eq(
        root.columns
          .flatMap((c) => c.cards)
          .find((k) => k.path === "projects/beta/issues/cutover.md")?.schema,
        {
          project: "projects/beta",
          column: "state",
          order: "rank",
          due: "due",
          states: ["todo", "blocked", "done"],
        },
        "the card says the schema it moves by",
      );
      const beta = (await board("projects/beta")).json;
      eq(
        [beta.states, at(beta, "projects/beta/issues/cutover.md")],
        [["todo", "blocked", "done"], "blocked"],
        "beta's own board",
      );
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
      await poll(
        () => board(),
        (x) => x.status === 200 && x.json.built_from === s2,
        "the push indexed",
      );
    },
  );

  await check(
    "record: conversations: an issue's comments beside it (shape C), in order, with who added each",
    async () => {
      const conv = (p: string, cursor?: string, auth?: string) =>
        call<Conversation>(
          "GET",
          `${path}/conversation?path=${encodeURIComponent(p)}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`,
          auth !== undefined ? { auth } : undefined,
        );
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
        [v.title, v.opening.markdown, v.opening.truncated, v.count, v.next],
        ["Pick the palette", "# Pick the palette\n", false, 2, null],
        "the issue, its body as the opening entry",
      );
      eq(
        v.comments.map((c) => [c.path, c.markdown, c.author?.name]),
        [
          ["issues/root-2/2026-12-01-pat.md", "Which palette?\n", "Pat Doe"],
          ["issues/root-2/2026-12-02-bot.md", "The warm one.\n", "Bot"],
        ],
        "comments in file-name order, each with the author of the commit that added it",
      );
      eq(
        v.comments[1]?.author?.login,
        botLogin,
        "an agent's commit maps to its login",
      );
      // Its history: the push's two commits, newest first, each naming its comment and who pushed
      // it. Issue folders are read from the repository's first push (by convention, before any
      // config named one), so the push that added it was indexed: nothing earlier is missing.
      eq(
        [
          v.history.entries
            .slice(0, 2)
            .map((e) => [e.comments, e.author.name, e.pushed_by, e.changed]),
          v.history.earlier,
          v.history.path,
        ],
        [
          [
            [["issues/root-2/2026-12-02-bot.md"], "Bot", sync.name, {}],
            [["issues/root-2/2026-12-01-pat.md"], "Pat Doe", sync.name, {}],
          ],
          null,
          "issues/root-2.md",
        ],
        "the issue's history: each commit, its comment, who pushed it, from its first",
      );
      const card = (await call<Board>("GET", `${path}/board`)).json.columns
        .flatMap((c) => c.cards)
        .find((k) => k.path === "issues/root-2.md");
      eq(
        [
          card?.comments,
          card?.last_comment?.name,
          card?.activity !== undefined,
        ],
        [2, "Bot", true],
        "the card counts them and names the newest",
      );
      eq(
        (await call<Board>("GET", `${path}/board`)).json.columns
          .flatMap((c) => c.cards)
          .some((k) => k.path.startsWith("issues/root-2/")),
        false,
        "comments are never cards",
      );
      // A page holds 50; the cursor is the last comment's path.
      for (let n = 0; n < 50; n++)
        put(
          `issues/root-2/2026-12-03-${String(n).padStart(2, "0")}.md`,
          `Comment ${n}.\n`,
        );
      await commit("many comments", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      const p1 = (
        await poll(
          () => conv("issues/root-2.md"),
          (x) => x.status === 200 && x.json.count === 52,
          "52 comments",
        )
      ).json;
      eq(
        [p1.comments.length, p1.comments.at(-1)?.path, p1.next !== null],
        [50, "issues/root-2/2026-12-03-47.md", true],
        "a page of 50, and a cursor",
      );
      const p2 = (await conv("issues/root-2.md", p1.next ?? "")).json;
      eq(
        [p2.comments.map((c) => c.path), p2.next],
        [
          ["issues/root-2/2026-12-03-48.md", "issues/root-2/2026-12-03-49.md"],
          null,
        ],
        "and the rest",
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
        same.comments.map((c) => c.path),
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
      eq((await conv("")).status, 400, "a path is required");
      eq(
        (await conv("issues/root-2.md", undefined, bearer(out))).status,
        404,
        "an outsider doesn't read it",
      );
    },
  );

  await check(
    "record: value counts: the keys a folder's issues use, as what, and their values",
    async () => {
      const counts = (p?: string) =>
        call<Counts>(
          "GET",
          `${path}/counts${p === undefined ? "" : `?project=${encodeURIComponent(p)}`}`,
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
      await poll(
        () => call<Board>("GET", `${path}/board`),
        (x) => x.status === 200 && x.json.built_from === s1,
        "the push indexed",
      );
      // Each card is dated by its own last change, not the push's tip: root-2 by this commit,
      // root-1 by its own earlier one.
      const dated = (await call<Board>("GET", `${path}/board`)).json.columns
        .flatMap((c) => c.cards)
        .filter(
          (k) => k.path === "issues/root-1.md" || k.path === "issues/root-2.md",
        )
        .map((k) => [k.path, k.updated]);
      const s1At = new Date(
        Number(await git(work, "log", "-1", "--format=%at", s1)) * 1000,
      ).toISOString();
      eq(
        [
          dated.find((d) => d[0] === "issues/root-2.md")?.[1],
          new Set(dated.map((d) => d[1])).size,
        ],
        [s1At, 2],
        "root-2 is dated by its commit, and root-1 keeps its own time",
      );
      const h = (
        await call<Conversation>(
          "GET",
          `${path}/conversation?path=${encodeURIComponent("issues/root-2.md")}`,
        )
      ).json.history.entries[0];
      eq(
        [h?.sha, h?.changed["state"], h?.changed["due"], h?.body],
        [s1, { old: "todo", new: "done" }, undefined, false],
        "the push's commit leads its history, with the state's old and new value (due isn't tracked)",
      );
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
      const one = (p: string, auth?: string) =>
        call<DecisionPage>(
          "GET",
          `/api/repos/${R}/decisions/${p}`,
          auth !== undefined ? { auth } : undefined,
        );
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
        `---\noptions: [friday, monday]\nrecommend: friday\nfor: ${ana.login ?? ana.name}\n---\n# Ship on Friday?\n\n## friday\nSooner.\n`,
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
        (await ok<Board>("GET", `${path}/board`)).columns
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
          done.decided_by?.author.login,
          done.decided_by?.pusher?.login,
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
        `---\noptions: [friday, monday]\nrecommend: friday\nfor: ${ana.login ?? ana.name}\ndecided: friday\nreported: true\n---\n# Ship on Friday?\n`,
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
          withFeedback.asked_by?.pushed_by,
          withFeedback.feedback?.login === sync.name,
        ],
        [sync.name, null, false],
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
      const anaLogin = ana.login ?? ana.name;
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
        [
          askedM.asked_by?.login,
          askedM.asked_by?.name,
          askedM.asked_by?.pushed_by,
          askedM.feedback,
        ],
        [botLogin, "Bot", sync.name, null],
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
        [fedM.asked_by?.login, fedM.feedback?.login, fedM.feedback?.pushed_by],
        [botLogin, anaLogin, sync.name],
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
        (
          await ok<Board>(
            "GET",
            `${path}/board?project=${encodeURIComponent("projects/alpha")}`,
          )
        ).columns
          .flatMap((c) => c.cards)
          .filter((k) => k.path.startsWith(`${dir}/u-`))
          .map((k) => [
            k.path.slice(dir.length + 1),
            k.state,
            k.branch,
            k.diverged,
          ])
          .sort((x, y) => String(x[0]).localeCompare(String(y[0])));
      // Filed on main: on the branched project's board without a merge.
      await git(work, "checkout", "-q", "main");
      issue("u-edit.md", "todo");
      issue("u-main-gone.md", "todo");
      issue("u-branch-gone.md", "todo");
      await commit("file three of alpha's issues on main", bot);
      await git(work, "push", "-q", remote(R, sync), "main");
      const filed = [
        ["u-branch-gone.md", "todo", null, false],
        ["u-edit.md", "todo", null, false],
        ["u-main-gone.md", "todo", null, false],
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
        ["u-edit.md", "doing", "project/alpha", true],
        ["u-main-new.md", "todo", null, false],
      ];
      await poll(
        cards,
        (x) => JSON.stringify(x) === JSON.stringify(after),
        "both sides' changes",
      );
      eq(
        await cards(),
        after,
        "both changed u-edit: the branch's, marked; each side's deletion since they met wins; main's new file shows",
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
        (await ok<Board>("GET", `${path}/board`)).columns
          .flatMap((c) => c.cards)
          .find((k) => k.path === p);
      const k = (await poll(card, (x) => x !== undefined, "the card"))!;
      const mine = k.assignees_active[`@${sync.name.toUpperCase()}`];
      expect(
        typeof mine === "string" && Date.now() - Date.parse(mine) < 10 * 60_000,
        `sync pushed just now, matched case aside and with "@": ${JSON.stringify(k.assignees_active)}`,
      );
      eq(k.assignees_active["nobody-here"], null, "never updated a ref here");
    },
  );

  await check(
    "projects: any repository makes a project or an issue with no setup, one commit as the caller",
    async () => {
      const P = `${R}-plain`;
      await ok("POST", "/api/repos", {
        body: { name: P, writers: [sync.name], readers: [kim.name] },
      });
      const plain = join(tmp, "record-plain");
      await git(tmp, "init", "-q", "-b", "main", plain);
      writeFileSync(join(plain, "README.md"), "code\n");
      await git(plain, "add", ".");
      await git(plain, "commit", "-qm", "code", `--author=${stranger}`);
      await git(plain, "push", "-q", remote(P, sync), "main");
      const made = await call<{ path: string; commit: string }>(
        "POST",
        `/api/repos/${P}/projects`,
        { auth: bearer(sync), body: { name: "Web UI", parent: "projects" } },
      );
      eq(
        [made.status, made.json.path],
        [201, "projects/web-ui/STATUS.md"],
        "a project: its folder and status file",
      );
      eq(
        (
          await call("POST", `/api/repos/${P}/projects`, {
            auth: bearer(sync),
            body: { name: "web ui", parent: "projects" },
          })
        ).status,
        409,
        "the folder holds one already",
      );
      eq(
        (
          await call("POST", `/api/repos/${P}/projects`, {
            auth: bearer(kim),
            body: { name: "Mine" },
          })
        ).status,
        403,
        "a reader can't",
      );
      eq(
        (
          await call("POST", `/api/repos/${P}/projects`, {
            auth: bearer(sync),
            body: { name: "x", parent: "../up" },
          })
        ).status,
        422,
        "a parent with .. is refused",
      );
      const issue = await call<{ subject: string; commit: string | null }>(
        "POST",
        `/api/repos/${P}/conversations`,
        { auth: bearer(sync), body: { title: "First bug" } },
      );
      eq(
        [issue.status, issue.json.subject, typeof issue.json.commit],
        [201, "file:issues/first-bug.md", "string"],
        "an issue file, its folder made by the same commit",
      );
      const page = await poll(
        () =>
          ok<{
            projects: { path: string; status_line: string | null }[];
          }>("GET", `/api/repos/${P}/projects?path=`),
        (v) => v.projects.length === 1,
        "the new project on the root's page",
      );
      eq(
        page.projects.map((p) => [p.path, p.status_line]),
        [["projects/web-ui", "Just started."]],
        "the project, after the pass",
      );
      const board = await poll(
        () => ok<Board>("GET", `/api/repos/${P}/board`),
        (b) => b.columns.some((c) => c.cards.length > 0),
        "the issue on the board",
      );
      eq(
        board.columns.flatMap((c) => c.cards.map((k) => k.path)),
        ["issues/first-bug.md"],
        "the issue on the root's board",
      );
    },
  );
}
