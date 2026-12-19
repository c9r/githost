// test/mock's stand-in for repo as a Worker, as ui.test and the review serve run it beside web: the
// repository atlas (acceptance/atlas, id 7) as the code pages read it. RepoDomain answers the
// repository's view (GET /) and its refs (GET /refs); RepoService answers the code reads
// (POST /code/:action) in the engine's shapes. A caller with no seal is refused the view as repo
// refuses a private repository (404). Its types are stripped before Miniflare loads it, so it
// imports nothing but the runtime and types.
import { isAgentId } from "@githost/directory/read";
import type * as Audit from "@githost/lib/audit";
import type { Listing } from "@githost/repo/tenant";

const H = 3600_000;
const NO_REACTIONS = {
  "+1": 0,
  "-1": 0,
  laugh: 0,
  confused: 0,
  heart: 0,
  hooray: 0,
  rocket: 0,
  eyes: 0,
};
const now = Date.UTC(2026, 11, 9, 12, 0, 0);
const oid = (n: number): string => n.toString(16).padStart(2, "0").repeat(20);
const sig = (name: string, at: number) => ({
  name,
  email: `${name.toLowerCase().replace(/\s+/g, ".")}@example.com`,
  at,
});
const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status });

const provenance = (login: string | null) => ({
  pushed_by:
    login === null
      ? null
      : { login, id: null, type: "Bot", kind: "agent" as const },
  chain: [],
  sessions: [],
});

const commits = [
  {
    oid: oid(0xa1),
    parents: [oid(0xa0)],
    author: sig("Builder One", now - 2 * H),
    committer: sig("Builder One", now - 2 * H),
    message:
      "parse: split on commas outside quotes\n\nQuoted fields with commas were split in two. Closes the bug reported in review 2.",
    pushedBy: {
      agent: "builder-1",
      at: now - 2 * H,
      seq: 3,
      ref: "refs/heads/main",
    },
    provenance: provenance("builder-1"),
  },
  {
    oid: oid(0xa0),
    parents: [oid(0x9f)],
    // Written days before it was committed here (a rebase), and pushed an hour after: its pages
    // date it by the commit (design-head, 2026-12-15), and the push only on its own page.
    author: sig("Ada Lovelace", now - 74 * H),
    committer: sig("Ada Lovelace", now - 26 * H),
    message: "Add parse()",
    pushedBy: {
      agent: "builder-1",
      at: now - 25 * H,
      seq: 2,
      ref: "refs/heads/main",
    },
    provenance: provenance("builder-1"),
  },
  {
    oid: oid(0x9f),
    parents: [],
    author: sig("Ada Lovelace", now - 50 * H),
    committer: sig("Ada Lovelace", now - 50 * H),
    message: "Initial commit",
    pushedBy: null,
    provenance: provenance(null),
  },
];

const patch = `@@ -1,6 +1,8 @@
 export function parse(input: string) {
-  const parts = input.split(",");
+  // Split on commas outside quotes.
+  const parts = splitOutsideQuotes(input, ",");
+  if (parts.length === 0) return [];
   return parts.map((p) => p.trim());
 }

 export default parse;
\\ No newline at end of file`;

const files = [
  {
    path: "src/parse.ts",
    oldPath: null,
    status: "modified",
    additions: 3,
    deletions: 1,
    changes: 4,
    binary: false,
    patch,
    sha: oid(0x14),
  },
  {
    path: "src/quotes.ts",
    oldPath: null,
    status: "added",
    additions: 2,
    deletions: 0,
    changes: 2,
    binary: false,
    patch:
      "@@ -0,0 +1,2 @@\n+export function splitOutsideQuotes(s: string, sep: string) {\n+}",
    sha: oid(0x15),
  },
  {
    path: "assets/logo.png",
    oldPath: null,
    status: "added",
    additions: 0,
    deletions: 0,
    changes: 0,
    binary: true,
    patch: null,
    sha: oid(0x16),
  },
];

const README =
  '# atlas\n\nA CSV toolkit written by agents.\n\n```\nparse("a,b")\n```\n';

const refs = [
  { name: "refs/heads/agents/builder-1/csv", oid: oid(0xa1), peeled: null },
  { name: "refs/heads/main", oid: oid(0xa0), peeled: null },
  { name: "refs/tags/v0.1", oid: oid(0x9f), peeled: null },
];

/**
 * Topic branches, past the 100 a ref picker lists: the picker says it shows the first 100. The
 * first has a commit of its own, so there's something in it to propose; the rest are where main is.
 */
const topics = Array.from({ length: 100 }, (_, i) => ({
  name: `refs/heads/topic/${String(i).padStart(3, "0")}`,
  oid: oid(i === 0 ? 0xa4 : 0xa0),
  peeled: null,
}));

const tip = (name: string, c: (typeof commits)[number]) => ({
  name,
  oid: c.oid,
  author: c.author,
  committedAt: c.committer.at,
  ahead: name === "refs/heads/main" ? 0 : 1,
  behind: 0,
  countsCapped: false,
  aheadCapped: false,
  behindCapped: false,
  protected: name === "refs/heads/main",
});

const tree = (path: string) =>
  path === ""
    ? [
        {
          name: "src",
          path: "src",
          type: "tree",
          mode: "040000",
          oid: oid(0x11),
          size: null,
        },
        {
          name: "README.md",
          path: "README.md",
          type: "blob",
          mode: "100644",
          oid: oid(0x12),
          size: 1834,
        },
        {
          name: "build.sh",
          path: "build.sh",
          type: "blob",
          mode: "100755",
          oid: oid(0x13),
          size: 210,
        },
      ]
    : path === "src"
      ? [
          {
            name: "parse.ts",
            path: "src/parse.ts",
            type: "blob",
            mode: "100644",
            oid: oid(0x14),
            size: 120,
          },
        ]
      : null;

const failed = (status: number, error: string) =>
  json({ ok: false, status, value: { error } });
const answered = (value: unknown) => json({ ok: true, value });

/** The stand-in pull request's one changed file. */
const pullDiff = [
  {
    path: "src/parse.ts",
    oldPath: null,
    status: "modified",
    additions: 2,
    deletions: 1,
    binary: false,
    patch:
      '@@ -1,2 +1,3 @@\n export function parse(s) {\n-  return s.split(",");\n+  // Commas inside quotes stay in their field.\n+  return fields(s);\n',
  },
];

/** The board's cards as files: their front matter and blob. */
const BOARD_CARDS = new Map(
  (
    [
      ["issues/csv/quoting/escapes.md", "Backslash escapes", "todo", 0xb1],
      ["issues/csv/quoting.md", "Quote-aware fields", "doing", 0xc1],
      ["issues/csv/quoting/bom.md", "Skip a BOM", "done", 0xb3],
    ] satisfies [string, string, string, number][]
  ).map(([path, title, state, blob]) => [
    path,
    {
      oid: oid(blob),
      text: `---\ntitle: ${title}\nstate: ${state}\nrank: "1"\n---\n\n${title}.\n`,
    },
  ]),
);

/** One /code action, as RepoService answers it after the Repo DO and the engine. */
function code(action: string, p: Record<string, unknown>): Response {
  const ref = typeof p.ref === "string" ? p.ref : "refs/heads/main";
  const path = typeof p.path === "string" ? p.path : "";
  switch (action) {
    // Markdown bodies: each doc as one escaped paragraph, so a page shows rendered HTML.
    case "markdown":
      return answered({
        html: (Array.isArray(p.docs) ? p.docs : []).map((d) =>
          String(d) === ""
            ? ""
            : `<p>${String(d).replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>`,
        ),
      });
    case "log":
      return answered(commits);
    // Code search over the default branch's index: one match for "parse", none for anything else;
    // "((" is a query the engine can't read.
    case "search":
      if (p.q === "((") return failed(422, "unbalanced parenthesis");
      return answered({
        total_count: p.q === "parse" ? 1 : 0,
        incomplete_results: false,
        indexed: oid(0xa1),
        behind: false,
        items:
          p.q === "parse"
            ? [
                {
                  repo: "r1",
                  path: "src/csv.ts",
                  sha: oid(0xb7),
                  language: "TypeScript",
                  score: 1,
                  matches: [
                    {
                      line: 12,
                      text: "export function parseCsv() {",
                      ranges: [[16, 21]],
                    },
                  ],
                },
              ]
            : [],
      });
    // Commit search over the default branch's history: the commit that added parse(), for "parse";
    // "merge:maybe" is a qualifier it can't read.
    case "searchCommits": {
      if (p.q === "merge:maybe")
        return failed(
          422,
          "can't read merge:maybe as a commit search qualifier",
        );
      const found =
        p.q === "parse"
          ? commits.filter((c) => c.message.startsWith("Add parse()"))
          : [];
      return answered({
        total_count: found.length,
        incomplete_results: false,
        indexed: oid(0xa1),
        items: found.map((c) => ({
          oid: c.oid,
          tree: oid(0xe5),
          message: c.message,
          author: c.author,
          committer: c.committer,
          parents: c.parents,
          score: 1,
        })),
      });
    }
    // A pull request's commits, oldest first: the stand-in's two newest, whatever the range.
    // Two refs compared, as the engine answers: a ref against itself is identical; anything else
    // is the stand-in's two newest commits ahead, oldest first, and the one changed file. `far` is
    // past the engine's walk caps. A pull request's commits (no base or head) are the same two.
    case "compare": {
      if (p.base === undefined || p.head === undefined)
        return answered({
          totalCommits: 2,
          page: Number(p.page ?? 1),
          commits: commits.slice(0, 2).reverse(),
          files: pullDiff,
          filesTruncated: false,
          totalFiles: 1,
        });
      const text = (r: unknown) => (typeof r === "string" ? r : "");
      const short = (r: unknown) =>
        text(r).replace(/^refs\/(heads|tags)\//, "");
      if (short(p.head) === "far")
        return failed(422, "Timeout: the merge base is too far to find");
      const same = short(p.base) === short(p.head);
      // `wide`: more files than the engine counts, one of them past the page's diff budget, which
      // its own `path` diff draws.
      if (short(p.head) === "wide") {
        const big = {
          path: "data/big.csv",
          oldPath: null,
          status: "added",
          additions: 4000,
          deletions: 0,
          binary: false,
        };
        // One whose lines arrive but are more than a page opens with: folded, its lines left out.
        const long = {
          ...big,
          path: "data/long.txt",
          additions: 300,
          patch: `@@ -0,0 +1,300 @@\n${Array.from({ length: 300 }, (_, i) => `+long row ${String(i + 1)}\n`).join("")}`,
          omitted: null,
        };
        const alone = text(p.path) === big.path || text(p.path) === long.path;
        return answered({
          base: oid(0xa0),
          head: oid(0xa1),
          baseRef: text(p.base),
          headRef: text(p.head),
          mergeBase: oid(0xa0),
          status: "ahead",
          aheadBy: 2,
          behindBy: 0,
          countsCapped: false,
          totalCommits: 2,
          page: 1,
          perPage: 250,
          commits: commits.slice(0, 2).reverse(),
          files: alone
            ? text(p.path) === long.path
              ? [long]
              : [
                  {
                    ...big,
                    patch: "@@ -0,0 +1,1 @@\n+id,name\n",
                    omitted: null,
                  },
                ]
            : [...pullDiff, long, { ...big, patch: null, omitted: "budget" }],
          filesTruncated: !alone,
          totalFiles: alone ? 1 : 3000,
          totalFilesCapped: !alone,
        });
      }
      return answered({
        base: oid(0xa0),
        head: same ? oid(0xa0) : oid(0xa1),
        baseRef: text(p.base),
        headRef: text(p.head),
        mergeBase: oid(0xa0),
        status: same ? "identical" : "ahead",
        aheadBy: same ? 0 : 2,
        behindBy: 0,
        countsCapped: false,
        totalCommits: same ? 0 : 2,
        page: Number(p.page ?? 1),
        perPage: Number(p.perPage ?? 250),
        commits: same ? [] : commits.slice(0, 2).reverse(),
        files: same ? [] : pullDiff,
        filesTruncated: false,
        totalFiles: same ? 0 : 1,
      });
    }
    // A pull request's changed files, a page at a time, as diff answers them.
    case "diff":
      return answered({
        mergeBase: oid(0xa2),
        files: Number(p.page ?? 1) === 1 ? pullDiff : [],
        totalFiles: pullDiff.length,
      });
    case "history":
      return answered({ commits: commits.slice(0, 1), next: null, scanned: 3 });
    case "commit": {
      const c = commits.find((x) => x.oid === p.oid);
      return c === undefined
        ? failed(404, "commit not found")
        : answered({
            ...c,
            stats: { additions: 5, deletions: 1, total: 6 },
            files,
            filesTruncated: false,
            totalFiles: files.length,
          });
    }
    // Each entry's last commit: in src, all of them; at the root the walk stops at its bound before
    // build.sh, which repo leaves out (complete false) rather than naming a wrong commit.
    case "treeCommits": {
      const entries = tree(path);
      if (entries === null) return failed(404, "directory not found");
      const last = commits[0]!;
      const reached =
        path === "" ? entries.filter((e) => e.name !== "build.sh") : entries;
      return answered({
        ref,
        commit: oid(0xa0),
        entries: Object.fromEntries(reached.map((e) => [e.name, last.oid])),
        commits: { [last.oid]: last },
        complete: path !== "",
        scanned: path === "" ? 5000 : 3,
        before: path === "" ? last.committer.at - 86_400_000 : null,
      });
    }
    case "tree": {
      const entries = tree(path);
      return entries === null
        ? failed(404, "directory not found")
        : answered({
            ref,
            commit: oid(0xa0),
            path,
            entries,
            truncated: false,
            total: entries.length,
          });
    }
    // An issue file rendered: its title, text and checklist, as the engine renders Markdown (each
    // box in its item's label, as markdown.rs writes it and the sanitizer keeps it).
    case "readme":
      if (path === "issues/csv/quoting.md")
        return answered({
          ref,
          commit: oid(0xa0),
          path,
          name: "quoting.md",
          oid: oid(0xc1),
          size: 120,
          markup: "markdown",
          html: '<h1>Quote-aware fields</h1>\n<p>Commas inside quotes stay in their field.</p>\n<ul class="contains-task-list">\n<li class="task-list-item"><label><input type="checkbox" disabled=""> Doubled quotes</label></li>\n</ul>\n',
          truncated: false,
        });
      // A project's status, and its board's description, as their own files.
      if (path === "csv/status.md" || path === "issues/csv/README.md") {
        const status = path === "csv/status.md";
        return answered({
          ref,
          commit: oid(0xa0),
          path,
          name: status ? "status.md" : "README.md",
          oid: oid(status ? 0xc5 : 0xc6),
          size: 40,
          markup: "markdown",
          html: status
            ? "<h1>CSV</h1>\n<p>Quoting is next: quote-aware fields, then escapes.</p>\n"
            : "<p>Work on the CSV parser.</p>\n",
          truncated: false,
        });
      }
      return answered({
        ref,
        commit: oid(0xa0),
        path: "README.md",
        name: "README.md",
        oid: oid(0x12),
        size: README.length,
        markup: "markdown",
        html: "<h1>atlas</h1>\n<p>A CSV toolkit written by agents.</p>\n",
        truncated: false,
      });
    case "highlight":
      return answered({
        ref,
        commit: oid(0xa0),
        oid: oid(0x12),
        language: null,
        lines: null,
      });
    case "blame": {
      const lines = README.replace(/\n$/, "").split("\n").length;
      const c = commits[1]!;
      return answered({
        ref,
        commit: oid(0xa0),
        path,
        lines,
        ranges: [
          { start: 1, lines, commit: c.oid, origStart: 1, origPath: path },
        ],
        commits: {
          [c.oid]: {
            oid: c.oid,
            parents: c.parents,
            author: c.author,
            committer: c.committer,
            message: c.message,
            provenance: c.provenance,
          },
        },
        stats: { commitsTraversed: 2, blobsDiffed: 1, ms: 3 },
        cached: false,
      });
    }
    case "branches":
      return answered({
        default: "refs/heads/main",
        total: 2,
        page: 1,
        perPage: 30,
        branches: [
          tip("refs/heads/main", commits[1]!),
          tip("refs/heads/agents/builder-1/csv", commits[0]!),
        ],
      });
    case "tags":
      return answered({
        default: null,
        total: 1,
        page: 1,
        perPage: 30,
        branches: [
          { ...tip("refs/tags/v0.1", commits[2]!), ahead: null, behind: null },
        ],
      });
  }
  return failed(400, `no action ${action}`);
}

// acceptance/legacy (13): an almanac whose whole history, written over seven weeks, arrived in one
// push on Dec 8 (design-head's dates, 2026-12-15): its pages date each commit by its committer
// date, so old work reads old; the push is provenance, on a commit's own page. "Moon phases" was
// written Oct 20 and committed (rebased) Oct 27, so its page says both.
const LEGACY_PUSH = Date.UTC(2026, 11, 8, 10, 0, 0);
const legacyAt = (iso: string) => Date.parse(iso);
const legacySig = (at: string) => ({
  name: "Rhea Moon",
  email: "rhea@example.com",
  at: legacyAt(at),
});
const LEGACY_TIDES =
  "# Tides\n\n| Day | High |\n| --- | --- |\n| Mon | 06:12 |\n| Tue | 06:58 |\n| Wed | 07:41 |\n";
const legacyCommit = (
  n: number,
  message: string,
  authored: string,
  committed = authored,
) => ({
  oid: oid(n),
  parents: n === 0xc1 ? [] : [oid(n - 1)],
  author: legacySig(authored),
  committer: legacySig(committed),
  message,
  pushedBy: {
    agent: "builder-1",
    at: LEGACY_PUSH,
    seq: 1,
    ref: "refs/heads/main",
  },
  provenance: provenance("builder-1"),
});
const legacy = [
  legacyCommit(0xc5, "Notes on eclipses", "2026-11-24T11:00:00Z"),
  legacyCommit(0xc4, "Fix the equinox entry", "2026-11-10T16:45:00Z"),
  legacyCommit(
    0xc3,
    "Moon phases for November",
    "2026-10-20T14:00:00Z",
    "2026-10-27T08:15:00Z",
  ),
  legacyCommit(0xc2, "Add Tuesday's high tide", "2026-10-13T10:30:00Z"),
  legacyCommit(0xc1, "Start the almanac", "2026-10-06T09:00:00Z"),
];
/** What each of legacy's commits changed: one file each, added or a line more. */
const legacyFile = (
  path: string,
  status: "added" | "modified",
  lines: readonly string[],
  context: readonly string[] = [],
) => ({
  path,
  oldPath: null,
  status,
  additions: lines.length,
  deletions: 0,
  changes: lines.length,
  binary: false,
  patch: `@@ -${context.length === 0 ? "0,0" : `1,${context.length}`} +1,${context.length + lines.length} @@\n${[...context.map((l) => ` ${l}`), ...lines.map((l) => `+${l}`)].join("\n")}\n`,
  sha: oid(0xd5),
});
const LEGACY_DIFFS: Record<string, unknown[]> = {
  [oid(0xc5)]: [
    legacyFile("notes/eclipses.md", "added", [
      "# Eclipses",
      "",
      "None visible here this year.",
    ]),
  ],
  [oid(0xc4)]: [
    legacyFile(
      "tides.md",
      "modified",
      ["| Wed | 07:41 |"],
      ["| Mon | 06:12 |", "| Tue | 06:58 |"],
    ),
  ],
  [oid(0xc3)]: [
    legacyFile("moons.md", "added", ["# Moons", "", "Full moon: November 5."]),
  ],
  [oid(0xc2)]: [
    legacyFile(
      "tides.md",
      "modified",
      ["| Tue | 06:58 |"],
      ["| Mon | 06:12 |"],
    ),
  ],
  [oid(0xc1)]: [
    legacyFile("README.md", "added", [
      "# almanac",
      "",
      "Tides, moons and eclipses.",
    ]),
    legacyFile("tides.md", "added", [
      "# Tides",
      "",
      "| Day | High |",
      "| --- | --- |",
      "| Mon | 06:12 |",
    ]),
  ],
};

/** The commit that last changed each of legacy's files. */
const legacyLast: Record<string, (typeof legacy)[number]> = {
  "README.md": legacy[4]!,
  "tides.md": legacy[1]!,
  "moons.md": legacy[2]!,
  "notes/eclipses.md": legacy[0]!,
};
const legacyEntry = (path: string, size: number, n: number) => ({
  name: path.split("/").at(-1)!,
  path,
  type: "blob",
  mode: "100644",
  oid: oid(n),
  size,
});

/** legacy's /code reads: its log, a file's history, a commit, its tree, a blob's blame. */
function legacyCode(action: string, p: Record<string, unknown>): Response {
  const ref = typeof p.ref === "string" ? p.ref : "refs/heads/main";
  const path = typeof p.path === "string" ? p.path : "";
  switch (action) {
    case "log":
      return answered(legacy);
    case "history": {
      const c = legacyLast[path];
      return answered({
        commits: c === undefined ? legacy.slice(0, 1) : [c],
        next: null,
        scanned: legacy.length,
      });
    }
    case "commit": {
      const c = legacy.find((x) => x.oid === p.oid);
      return c === undefined
        ? failed(404, "commit not found")
        : answered({
            ...c,
            stats: { additions: 3, deletions: 0, total: 3 },
            files: LEGACY_DIFFS[c.oid] ?? [],
            filesTruncated: false,
            totalFiles: (LEGACY_DIFFS[c.oid] ?? []).length,
          });
    }
    case "tree":
      return path === ""
        ? answered({
            ref,
            commit: legacy[0]!.oid,
            path,
            entries: [
              {
                name: "notes",
                path: "notes",
                type: "tree",
                mode: "040000",
                oid: oid(0xd0),
                size: null,
              },
              legacyEntry("README.md", 40, 0xd1),
              legacyEntry("moons.md", 34, 0xd2),
              legacyEntry("tides.md", LEGACY_TIDES.length, 0xd3),
            ],
            truncated: false,
            total: 4,
          })
        : path === "notes"
          ? answered({
              ref,
              commit: legacy[0]!.oid,
              path,
              entries: [legacyEntry("notes/eclipses.md", 44, 0xd4)],
              truncated: false,
              total: 1,
            })
          : failed(404, "directory not found");
    case "highlight":
      return answered({
        ref,
        commit: legacy[0]!.oid,
        oid: oid(0xd3),
        language: null,
        lines: null,
      });
    case "markdown":
      return code(action, p);
    // The README at the top, rendered; no other folder has one.
    case "readme":
      return path === ""
        ? answered({
            ref,
            commit: legacy[0]!.oid,
            path: "README.md",
            name: "README.md",
            oid: oid(0xd1),
            size: 40,
            markup: "markdown",
            html: "<h1>almanac</h1>\n<p>Tides, moons and eclipses.</p>\n",
            truncated: false,
          })
        : failed(404, "no README in this directory");
    case "blame": {
      // tides.md's rows: the table's first lines from the start, Tuesday's, then Wednesday's.
      const shown = [legacy[4]!, legacy[3]!, legacy[1]!];
      return answered({
        ref,
        commit: legacy[0]!.oid,
        path,
        lines: 7,
        ranges: [
          {
            start: 1,
            lines: 5,
            commit: shown[0]!.oid,
            origStart: 1,
            origPath: path,
          },
          {
            start: 6,
            lines: 1,
            commit: shown[1]!.oid,
            origStart: 6,
            origPath: path,
          },
          {
            start: 7,
            lines: 1,
            commit: shown[2]!.oid,
            origStart: 7,
            origPath: path,
          },
        ],
        commits: Object.fromEntries(
          shown.map((c) => [
            c.oid,
            {
              oid: c.oid,
              parents: c.parents,
              author: c.author,
              committer: c.committer,
              message: c.message,
              provenance: c.provenance,
            },
          ]),
        ),
        stats: { commitsTraversed: 5, blobsDiffed: 3, ms: 2 },
        cached: false,
      });
    }
  }
  return failed(400, `no action ${action}`);
}

/** legacy's files' bytes. */
function legacyBlob(p: Record<string, unknown>): Response {
  const text =
    p.path === "tides.md"
      ? LEGACY_TIDES
      : p.path === "README.md"
        ? "# almanac\n\nTides, moons and eclipses.\n"
        : null;
  if (text === null) return failed(404, "file not found");
  const bytes = new TextEncoder().encode(text);
  return new Response(bytes, {
    headers: {
      "content-type": "application/octet-stream",
      "x-githost-oid": oid(0xd3),
      "x-githost-size": String(bytes.length),
      "x-githost-ref": "refs/heads/main",
    },
  });
}

/** legacy's object: its view and its one branch, to anyone signed in; no issues, pulls or watches. */
function legacyRepo(request: Request): Response {
  if (request.headers.get("authorization") === null)
    return json({ type: "not-found", message: "Not Found" }, 404);
  const url = new URL(request.url);
  if (url.pathname === "/")
    return json({
      repo: {
        repoId: 13,
        ownerId: 1,
        tenantId: 1,
        name: "legacy",
        description: "An almanac, its history pushed in one go.",
        homepage: null,
        visibility: "private",
        defaultBranch: "main",
        state: "live",
        generation: 0,
        parentId: null,
        settings: {},
        version: "1",
        createdAt: LEGACY_PUSH,
        updatedAt: LEGACY_PUSH,
        pushedAt: LEGACY_PUSH,
      },
      permission: "read",
      empty: false,
      protectedRefs: [],
      openPulls: 0,
      inside: true,
      record: false,
      issueFiles: false,
      usage: null,
    });
  if (url.pathname === "/refs") {
    const prefix = url.searchParams.get("prefix") ?? "";
    const main = { name: "refs/heads/main", oid: legacy[0]!.oid, peeled: null };
    return json({
      items: main.name.startsWith(prefix) ? [main] : [],
      next: null,
    });
  }
  if (url.pathname === "/issues" || url.pathname === "/pulls")
    return json({ items: [], next: null, counts: { open: 0, closed: 0 } });
  if (url.pathname === "/watches") return json({ watches: [] });
  // Its record: no .githost/config and no status or plan file, so no project; its pushes are
  // the latest changes.
  if (url.pathname === "/record")
    return (url.searchParams.get("project") ?? "") !== ""
      ? json({ type: "not-found", message: "no project here" }, 404)
      : json({
          config: {
            status: ["status.md"],
            plan: ["plan.md"],
            include: [],
            exclude: [],
            branch: null,
            issues: "issues",
          },
          ref: "refs/heads/main",
          builtFrom: legacy[0]!.oid,
          configError: null,
          configWarnings: [],
          status: null,
          plan: null,
          projectsTruncated: false,
          notes: [],
          branches: [],
          branchesTotal: 0,
          activity: [],
          pending: false,
          computedAt: LEGACY_PUSH,
          project: null,
          projects: [],
          projectsTotal: 0,
          branchesTruncated: false,
          projectActivity: [],
          activityMore: false,
          workers: [],
          issues: null,
        });
  return json({ items: [], next: null });
}

/** A streamed action's bytes: the blob, its oid and size in the headers. */
function blob(p: Record<string, unknown>): Response {
  // The board's cards, as files with front matter a move rewrites.
  const card = BOARD_CARDS.get(String(p.path));
  if (p.path !== "README.md" && p.path !== "src/parse.ts" && card === undefined)
    return failed(404, "file not found");
  const bytes = new TextEncoder().encode(card?.text ?? README);
  return new Response(bytes, {
    headers: {
      "content-type": "application/octet-stream",
      "x-githost-oid": card?.oid ?? oid(0x12),
      "x-githost-size": String(bytes.length),
      "x-githost-ref": "refs/heads/main",
    },
  });
}

/** An archive of the tree at the ref: a few stand-in bytes, named by the ref's tip. */
function archive(p: Record<string, unknown>): Response {
  const bytes = new TextEncoder().encode("PK stand-in");
  return new Response(p.head === true ? null : bytes, {
    headers: {
      "content-type": "application/octet-stream",
      "x-githost-oid": oid(0xa0),
      "x-githost-size": String(bytes.length),
      "x-githost-ref": "refs/heads/main",
    },
  });
}

/** atlas as the merged reads list it (Directory.RepoEntry). */
const atlasEntry = {
  repoId: 7,
  name: "atlas",
  ownerId: 1,
  ownerLogin: "acceptance",
  visibility: "private",
  createdAt: now - 72 * H,
  description: "A CSV toolkit written by agents.",
  defaultBranch: "main",
  parentId: null,
  updatedAt: now - 2 * H,
  pushedAt: now - 2 * H,
  // ada's last push, to a branch that isn't the default: the row names both.
  lastPush: { accountId: 101, ref: "refs/heads/csv-quoting" },
  refs: 3,
  openPulls: 2,
  role: "admin",
};

/** ada's notes (10), as a Tenant's directory lists it. */
const notesEntry = {
  ...atlasEntry,
  repoId: 10,
  name: "notes",
  ownerId: 101,
  ownerLogin: "ada",
  description: "ada's notes.",
};

/** grace's public notes, as her Tenant lists them to anyone. */
const notesOfGrace = {
  ...atlasEntry,
  repoId: 14,
  name: "notes",
  ownerId: 102,
  ownerLogin: "grace",
  visibility: "public",
  description: "What I'm reading.",
};

/**
 * atlas's issues and pull requests as the merged reviews list them: builder-1's open #3, ada's
 * merged #2, and ada's open issue #5. Each has what every listed entry carries (no labels, opened a day
 * before it was last updated, and closed or merged then if it isn't open), unless it says otherwise.
 */
const reviewEntries = [
  {
    repoId: 7,
    number: 4,
    kind: "pull",
    state: "open",
    title: "Stream large files",
    authorId: 2 ** 40 + 1,
    involved: [101],
    // builder-1 asks ada a question in it: Home's Ready for you lists it as mentioning her.
    mentions: [101],
    updatedAt: now - 4 * H,
    comments: 0,
    role: "admin",
    pull: {
      baseRef: "refs/heads/main",
      draft: false,
      reviewState: "none",
      mergeable: "conflicting",
      waitingOn: { kind: "author", accounts: [2 ** 40 + 1] },
      myVerdict: null,
      verdictsMore: false,
      failingRequired: [],
      additions: 80,
      deletions: 12,
      changedFiles: 3,
      revision: 3,
    },
  },
  {
    repoId: 7,
    number: 5,
    kind: "issue",
    state: "open",
    title: "Quoted newlines split rows",
    authorId: 101,
    involved: [101],
    updatedAt: now - 5 * H,
    comments: 1,
    role: "admin",
    pull: null,
  },
  {
    repoId: 7,
    number: 3,
    kind: "pull",
    state: "open",
    title: "Parse quoted fields",
    authorId: 2 ** 40 + 1,
    involved: [101],
    updatedAt: now - 3 * H,
    comments: 2,
    role: "admin",
    // Second in main's merge queue.
    queue: { position: 2, state: "queued", enqueuedAt: now - H },
    pull: {
      baseRef: "refs/heads/main",
      draft: false,
      reviewState: "approved",
      mergeable: "clean",
      waitingOn: { kind: "merger", accounts: [101] },
      myVerdict: { state: "approved", current: true },
      verdictsMore: false,
      failingRequired: [],
      additions: 40,
      deletions: 3,
      changedFiles: 2,
      revision: 1,
    },
  },
  {
    repoId: 7,
    number: 2,
    kind: "pull",
    state: "merged",
    title: "Read headers",
    authorId: 101,
    involved: [],
    updatedAt: now - 30 * H,
    comments: 0,
    role: "admin",
    pull: {
      baseRef: "refs/heads/main",
      draft: false,
      reviewState: "none",
      mergeable: "unknown",
      waitingOn: { kind: "nobody", accounts: [] },
      myVerdict: null,
      verdictsMore: false,
      failingRequired: [],
      additions: 12,
      deletions: 0,
      changedFiles: 1,
      revision: 1,
    },
  },
].map((e) => ({
  labels: [],
  createdAt: e.updatedAt - 24 * H,
  closedAt: e.state === "open" ? null : e.updatedAt,
  mergedAt: e.state === "merged" ? e.updatedAt : null,
  queue: null,
  ...e,
}));

// The feed's tail, as the merged reads encode one (`c1.` and base64url).
const FEED_TAIL = "c1.W1sxLCI5Il1d";
const FEED_GONE = "c1.Z29uZQ";
const feedEvent = (
  seq: number,
  actorId: number,
  kind: string,
  payload: Record<string, unknown>,
  subject: { kind: string; id: string },
  title: string | null,
) => ({
  seq,
  at: Date.UTC(2026, 11, 14, 12, seq),
  repoId: 7,
  actorId,
  kind,
  payload,
  subject,
  title,
  tenantId: 1,
});
// Newest first, as a page answers.
const feedEvents = [
  // The merge of #2 moves main to its squash: one row with the merge, not a push beside it.
  feedEvent(
    8,
    101,
    "refs.pushed",
    {
      ref: "refs/heads/main",
      old: "a".repeat(40),
      new: "d".repeat(40),
      forced: null,
      session: null,
    },
    { kind: "ref", id: "refs/heads/main" },
    null,
  ),
  feedEvent(
    7,
    101,
    "pulls.merged",
    {
      event: "merged",
      commitOid: "d".repeat(40),
      method: "squash",
      baseRef: "refs/heads/main",
      bypass: {
        pattern: "refs/heads/main",
        skipped: [{ rule: "merge_queue", reason: "merge queue required" }],
        checks: [{ context: "test", state: "failure" }],
      },
    },
    { kind: "pull", id: "2" },
    "Trim trailing spaces",
  ),
  feedEvent(
    6,
    101,
    "issues.comment_created",
    {
      issue: 5,
      isPull: false,
      excerpt: {
        // Cut inside a code fence: the quote still ends in an ellipsis.
        text: 'The second row splits at the newline inside the quotes: ```csv\na,"b',
        truncated: true,
      },
    },
    { kind: "issue-comment", id: "61" },
    null,
  ),
  feedEvent(
    5,
    101,
    "pulls.review_submitted",
    {
      pull: 3,
      state: "APPROVED",
      commitOid: "c".repeat(40),
      excerpt: { text: "Reads right to me.", truncated: false },
    },
    { kind: "review", id: "51" },
    null,
  ),
  feedEvent(
    4,
    2 ** 40 + 1,
    "pulls.opened",
    { title: "Stream large files", draft: false, head: "stream", base: "main" },
    { kind: "pull", id: "4" },
    "Stream large files",
  ),
  feedEvent(
    3,
    101,
    "issues.labeled",
    { label: "bug" },
    { kind: "issue", id: "5" },
    "Quoted newlines split rows",
  ),
  feedEvent(
    2,
    2 ** 40 + 1,
    "refs.pushed",
    {
      ref: "refs/heads/stream",
      old: "0".repeat(40),
      new: "b".repeat(40),
      forced: null,
      session: null,
    },
    { kind: "ref", id: "refs/heads/stream" },
    null,
  ),
  // #4's second revision, as the Repo's synchronize names it.
  feedEvent(
    1,
    2 ** 40 + 1,
    "pulls.synchronized",
    { before: "b".repeat(40), after: "e".repeat(40), revision: 2 },
    { kind: "pull", id: "4" },
    "Stream large files",
  ),
];

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // A job's whole log, streamed with its length: atlas is private, so a caller with no seal is
    // refused it as repo refuses a stranger (404).
    const ciLog = /^\/ci\/7\/jobs\/(\d+)\/log$/.exec(url.pathname);
    if (request.method === "GET" && ciLog !== null) {
      if (request.headers.get("authorization") === null || ciLog[1] !== "22")
        return json({ type: "not-found", message: "Not Found" }, 404);
      return new Response(CI_TEST_LOG, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "content-length": String(
            new TextEncoder().encode(CI_TEST_LOG).length,
          ),
        },
      });
    }
    // RepoService's asset download: atlas's one asset, with its attachment headers.
    if (
      request.method === "GET" &&
      url.pathname === "/repos/7/releases/assets/5"
    )
      return new Response("atlas bytes", {
        headers: {
          "content-type": "application/gzip",
          "content-length": "11",
          "content-disposition": 'attachment; filename="atlas.tar.gz"',
        },
      });
    // The merged reads: atlas is the one repository the viewer reads; search matches its name.
    // Past `c1.more` two sources (accounts) are left out past the reads' 16: with atlas after
    // `c1.some`, and on an empty page after `c1.more`.
    if (request.method === "GET" && url.pathname === "/reads/repos") {
      const cursor = url.searchParams.get("cursor");
      if (cursor === "c1.more")
        return json({ repos: [], cursor: null, omitted: 2 });
      // A refusal no page catches (middleware's refusedPage): said as one, never a 500.
      if (cursor === "c1.refused")
        return json({ type: "forbidden", message: "Forbidden" }, 403);
      if (cursor === "c1.some")
        return json({ repos: [atlasEntry], cursor: null, omitted: 2 });
      return json({ repos: [atlasEntry], cursor: null });
    }
    if (request.method === "GET" && url.pathname === "/reads/search") {
      // Atlas, for words its name holds, narrowed by the owner and in: as repo narrows; a first
      // page asked to count, counted.
      const p = url.searchParams;
      const q = (p.get("q") ?? "").toLowerCase();
      const owner = p.get("owner");
      const found =
        q !== "" &&
        "atlas".includes(q) &&
        p.get("in") !== "description" &&
        (owner === null || owner.toLowerCase() === "acceptance");
      const repos = found ? [atlasEntry] : [];
      return json({
        repos,
        cursor: null,
        ...(p.get("count") === "1"
          ? { total: { count: repos.length, capped: false } }
          : {}),
      });
    }
    // A create: atlas is taken in acceptance, and a deleted repository holds "old"; anything else
    // is made, and nothing is kept.
    if (request.method === "POST" && url.pathname === "/repos") {
      const b: unknown = await request.json();
      const name =
        typeof b === "object" && b !== null && "name" in b
          ? String(b.name)
          : "";
      const owner =
        typeof b === "object" && b !== null && "owner" in b ? b.owner : null;
      const ownerId =
        typeof owner === "object" && owner !== null && "id" in owner
          ? Number(owner.id)
          : 0;
      if (ownerId === 1 && name === "atlas")
        return json(
          {
            type: "validation",
            message: "Repository creation failed.",
            errors: [
              {
                resource: "Repository",
                field: "name",
                code: "custom",
                message: "name already exists on this account",
              },
            ],
          },
          422,
        );
      if (name === "old")
        return json(
          {
            type: "restorable",
            message: "a deleted repository holds this name",
            restorable_until: now + 24 * H,
          },
          409,
        );
      return json({ repoId: 50, name, owner: { id: ownerId } }, 201);
    }
    if (request.method === "GET" && url.pathname === "/reads/reviews") {
      const state = url.searchParams.get("state");
      const kind = url.searchParams.get("kind");
      const repoId = url.searchParams.get("repoId");
      const words = (url.searchParams.get("q") ?? "")
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w !== "");
      // review-requested: and mentions: (reviews-narrow.ts): the entries that name the account.
      const requestedId = url.searchParams.get("requestedId");
      const mentionedId = url.searchParams.get("mentionedId");
      const names = (list: unknown, id: string | null) =>
        id === null ||
        (Array.isArray(list) && list.some((x) => String(x) === id));
      return json({
        reviews: reviewEntries.filter(
          (e) =>
            names("requested" in e ? e.requested : [], requestedId) &&
            names("mentions" in e ? e.mentions : [], mentionedId) &&
            (kind === null || kind === "" || e.kind === kind) &&
            (repoId === null || repoId === "" || String(e.repoId) === repoId) &&
            words.every((w) => e.title.toLowerCase().includes(w)) &&
            (state === "open"
              ? e.state === "open"
              : state === "closed"
                ? e.state !== "open"
                : true),
        ),
        cursor: null,
      });
    }
    // The merged feed: atlas's five events newest first, and a tail with nothing new since.
    if (request.method === "GET" && url.pathname === "/reads/events") {
      const after = url.searchParams.get("after");
      const before = url.searchParams.get("cursor");
      // A cursor past the feed's window.
      if (after === FEED_GONE || before === FEED_GONE)
        return json(
          { type: "cursor-gone", message: "cursor is past the window" },
          410,
        );
      if (after !== null && after !== "" && after !== FEED_TAIL)
        return json(
          { type: "contract", message: "cursor is not one this read gave" },
          400,
        );
      // One account's acts only, where a profile asks.
      const actor = url.searchParams.get("actorId");
      return json({
        events:
          after === null || after === ""
            ? feedEvents.filter(
                (e) =>
                  actor === null || actor === "" || String(e.actorId) === actor,
              )
            : [],
        cursor: null,
        tail: FEED_TAIL,
        // One owner's feed past the reads' 16 sources.
        ...(after === null || after === "" ? { omitted: 1 } : {}),
      });
    }
    // Who a repository's issues can be assigned to: in atlas, ada and her builder-1, by login,
    // narrowed by ?q=; in any other, no one.
    if (request.method === "GET" && url.pathname === "/reads/assignable") {
      const atlas =
        url.searchParams.get("owner") === "acceptance" &&
        url.searchParams.get("name") === "atlas";
      if (!atlas) return json({ assignees: [], more: false });
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      return json({
        assignees: [
          { id: 101, login: "ada", type: "User" },
          { id: 2 ** 40 + 1, login: "ada/builder-1", type: "Bot" },
        ].filter(
          (a) =>
            a.login.startsWith(q) ||
            (a.login.split("/")[1] ?? "").startsWith(q),
        ),
        more: false,
      });
    }
    // Which names the reader reads: atlas, of what's asked.
    if (request.method === "POST" && url.pathname === "/reads/readable") {
      const body = (await request.json()) as {
        names: { owner: string; name: string }[];
        ids?: number[];
      };
      const byId = [atlasEntry, notesEntry, notesOfGrace].flatMap((e) =>
        (body.ids ?? []).includes(e.repoId)
          ? [{ asked: e.ownerLogin + "/" + e.name, repo: e }]
          : [],
      );
      return json({
        found: [
          ...body.names.flatMap((n) =>
            n.owner === "acceptance" && n.name === "atlas"
              ? [{ asked: "acceptance/atlas", repo: atlasEntry }]
              : n.owner === "ada" && n.name === "notes"
                ? [{ asked: "ada/notes", repo: notesEntry }]
                : n.owner === "grace" && n.name === "notes"
                  ? [{ asked: "grace/notes", repo: notesOfGrace }]
                  : [],
          ),
          ...byId,
        ],
      });
    }
    // What a page's statuses name: atlas's #3 is open and its #12 merged; anything else isn't there.
    if (request.method === "POST" && url.pathname === "/reads/named") {
      const body = (await request.json()) as {
        refs: { owner: string; name: string; number?: number }[];
      };
      const held = new Map([
        [3, { title: "Search is slow", isPull: false, state: "open" }],
        [12, { title: "Cache the tiles", isPull: true, state: "merged" }],
      ]);
      return json({
        found: body.refs.flatMap((r, ref) => {
          const now =
            r.owner === "acceptance" && r.name === "atlas"
              ? held.get(r.number ?? 0)
              : undefined;
          return now === undefined
            ? []
            : [{ ref, repo: "acceptance/atlas", ...now }];
        }),
        unread: [],
      });
    }
    const action = /^\/code\/([A-Za-z]+)$/.exec(url.pathname)?.[1];
    if (request.method !== "POST" || action === undefined)
      return json({ message: "Not Found" }, 404);
    const body = (await request.json()) as {
      repo: { owner: string; name: string };
      params: Record<string, unknown>;
    };
    if (body.repo.owner === "acceptance" && body.repo.name === "legacy")
      return action === "blob"
        ? legacyBlob(body.params)
        : legacyCode(action, body.params);
    if (body.repo.owner !== "acceptance" || body.repo.name !== "atlas")
      return json({ refused: "not-found", message: "repository not found" });
    if (action === "archive") return archive(body.params);
    return action === "blob" ? blob(body.params) : code(action, body.params);
  },
};

// The collab answers (issues and pulls), in repo's shapes. People are ids the directory seed names:
// ada (101) and her agent builder-1.
const ADA = 101;
const BUILDER = 2 ** 40 + 1;

/** An agent builder-1 made, as its home lists it: `said` its newest status, an hour or more ago. */
const started = (
  accountId: number,
  login: string,
  saidAt: number,
  more: Partial<Listing.Listed>,
): Listing.Listed => ({
  accountId,
  machine: null,
  login,
  name: login,
  createdAt: saidAt,
  path: "",
  depth: 1,
  creatorId: BUILDER,
  headId: 101,
  created: 0,
  revokedAt: null,
  retiredAt: null,
  run: { state: "none", since: null, session: null },
  goal: null,
  held: null,
  stop: null,
  incident: null,
  spend: null,
  choice: { model: null, effort: null, modelsAllowed: null, effortMax: null },
  status: null,
  changedAt: 0,
  saidAt,
  readyForYou: false,
  statusWithheld: false,
  goalWithheld: false,
  mayCall: false,
  creatorLeft: false,
  ...more,
});
const label = (labelId: number, name: string, color: string) => ({
  repoId: 7,
  labelId,
  name,
  color,
  description: null,
  isDefault: false,
});
const BUG = label(1, "bug", "d73a4a");
const DOCS = label(2, "docs", "0075ca");
/** One end of issue 5's dependencies, as the Repo links it. */
const dependency = (
  number: number,
  title: string,
  state: "open" | "closed",
  stateReason: "completed" | "not_planned" | null,
) => ({
  repoId: 7,
  number,
  title,
  state,
  stateReason,
  createdAt: now - 48 * H,
  addedAt: now - H,
});
const issue = (
  number: number,
  title: string,
  author: number,
  o: {
    /** How many open issues block it. */
    blockedBy?: number | undefined;
    state?: "open" | "closed" | undefined;
    labels?: unknown[] | undefined;
    assignees?: number[] | undefined;
    comments?: number | undefined;
    isPull?: boolean | undefined;
    at?: number | undefined;
    closedAt?: number | null | undefined;
    mergedAt?: number | null | undefined;
  } = {},
) => ({
  repoId: 7,
  number,
  title,
  body: "",
  author: { accountId: author, ownerId: author === BUILDER ? ADA : null },
  version: "1",
  isPull: o.isPull ?? false,
  authorRelation: "MEMBER",
  state: o.state ?? "open",
  stateReason: null,
  locked: false,
  lockReason: null,
  labels: o.labels ?? [],
  assignees: o.assignees ?? [],
  milestone: null,
  parent: null,
  subIssues: { total: 0, completed: 0 },
  dependencies: {
    blockedBy: o.blockedBy ?? 0,
    blocking: 0,
    totalBlockedBy: o.blockedBy ?? 0,
    totalBlocking: 0,
  },
  type: null,
  comments: o.comments ?? 0,
  reactions: { total: 0, counts: NO_REACTIONS },
  createdAt: (o.at ?? now) - 24 * H,
  updatedAt: o.at ?? now,
  closedAt: o.closedAt ?? null,
  closedBy: null,
  mergedAt: o.mergedAt ?? null,
});
const pull = (
  number: number,
  title: string,
  author: number,
  o: {
    head: string;
    merged?: boolean;
    mergeable?: "clean" | "conflicting" | "unknown";
    reviewState?: "none" | "approved" | "changes_requested";
    waitingOn?: { kind: string; accounts: number[] };
    labels?: unknown[];
    draft?: boolean;
    revision?: number;
    at: number;
  },
) => ({
  repoId: 7,
  number,
  head: { ref: o.head, oid: oid(0xa0 + number), repoId: 7, goneAt: null },
  base: { ref: "main", oid: oid(0xa1), repoId: 7 },
  draft: o.draft ?? false,
  version: "1",
  issue: issue(number, title, author, {
    isPull: true,
    state: o.merged === true ? "closed" : "open",
    labels: o.labels,
    at: o.at,
    closedAt: o.merged === true ? o.at : null,
    mergedAt: o.merged === true ? o.at : null,
  }),
  headCopy: null,
  maintainerCanModify: true,
  merged:
    o.merged === true
      ? {
          at: o.at,
          by: { accountId: ADA, ownerId: null },
          oid: oid(0xa1),
          method: "squash",
        }
      : null,
  mergeable: o.mergeable ?? "unknown",
  rebaseable: null,
  reviewState: o.reviewState ?? "none",
  waitingOn: o.waitingOn ?? { kind: "nobody", accounts: [] },
  requestedReviewers: [],
  requestedTeams: [],
  authorRelation: "MEMBER",
  commits: 1,
  additions: 10,
  deletions: 2,
  changedFiles: 1,
  reviewComments: 0,
  revision: o.revision ?? 1,
  sessions: null,
  sessionsTotal: null,
});
const pulls = [
  pull(3, "Quote-aware CSV parsing", BUILDER, {
    head: "agents/builder-1/csv",
    mergeable: "conflicting",
    waitingOn: { kind: "author", accounts: [BUILDER] },
    labels: [BUG],
    revision: 3,
    at: now - H,
  }),
  pull(2, "Document the parse API", ADA, {
    head: "docs",
    mergeable: "clean",
    reviewState: "approved",
    waitingOn: { kind: "merger", accounts: [ADA] },
    labels: [DOCS],
    at: now - 3 * H,
  }),
  pull(1, "Initial parser", ADA, {
    head: "parser",
    merged: true,
    at: now - 48 * H,
  }),
  // builder-1's draft, and its pull open to any reviewer: what an agent viewer sees of its own.
  pull(6, "Stream large files", BUILDER, {
    head: "agents/builder-1/stream",
    draft: true,
    waitingOn: { kind: "author", accounts: [BUILDER] },
    at: now - 4 * H,
  }),
  pull(7, "Trim trailing commas", BUILDER, {
    head: "agents/builder-1/commas",
    mergeable: "clean",
    waitingOn: { kind: "reviewers", accounts: [] },
    at: now - 5 * H,
  }),
];

const issues = [
  issue(5, "Empty input crashes parse()", ADA, {
    blockedBy: 1,
    labels: [BUG],
    assignees: [BUILDER],
    comments: 1,
    at: now - 2 * H,
  }),
  issue(4, "Header row detection", BUILDER, {
    state: "closed",
    at: now - 30 * H,
    closedAt: now - 30 * H,
  }),
];
const milestones = [
  {
    repoId: 7,
    number: 1,
    title: "v1.0",
    description: null,
    dueOn: null,
    state: "open",
    creator: { accountId: ADA, ownerId: null },
    openIssues: 1,
    closedIssues: 0,
    createdAt: now - 72 * H,
    updatedAt: now - 72 * H,
    closedAt: null,
  },
  {
    repoId: 7,
    number: 2,
    title: "v0.9",
    description: null,
    dueOn: null,
    state: "closed",
    creator: { accountId: ADA, ownerId: null },
    openIssues: 1,
    closedIssues: 0,
    createdAt: now - 72 * H,
    updatedAt: now - 72 * H,
    closedAt: null,
  },
];

/** A list's page with both states' counts, as GET /issues and GET /pulls answer. */
function listed<T>(
  all: T[],
  state: (x: T) => string,
  asked: string | null,
): Response {
  const counts = {
    open: all.filter((x) => state(x) === "open").length,
    closed: all.filter((x) => state(x) === "closed").length,
  };
  const want = asked ?? "open";
  const items = want === "all" ? all : all.filter((x) => state(x) === want);
  return json({ items, next: null, counts });
}

/** empty-repo's object: its view, and empty lists. */
/**
 * ada's own notes (10): the repository her settings change and delete. Its view, a PATCH answering
 * the row as edited, a DELETE, and its one branch.
 */
async function notesRepo(request: Request): Promise<Response> {
  if (request.headers.get("authorization") === null)
    return json({ type: "not-found", message: "Not Found" }, 404);
  const url = new URL(request.url);
  // Work an answer is passed on to from atlas (Tell someone else): builder-1's pull request #3, and
  // the comment left on it.
  const single = /^\/issues\/(\d+)$/.exec(url.pathname)?.[1];
  if (request.method === "GET" && single !== undefined)
    return Number(single) === 3
      ? json({
          ...issue(3, "Status widget", BUILDER, { isPull: true }),
          repoId: 10,
        })
      : json({ type: "not-found", message: "Not Found" }, 404);
  if (request.method === "POST" && url.pathname === "/issues/3/comments")
    return json(
      {
        repoId: 10,
        commentId: 61,
        body: "",
        reactions: { total: 0, counts: NO_REACTIONS },
      },
      201,
    );
  const row = {
    repoId: 10,
    ownerId: 101,
    tenantId: 101,
    name: "notes",
    description: "ada's notes.",
    homepage: null,
    visibility: "private",
    defaultBranch: "main",
    state: "live",
    generation: 0,
    parentId: null,
    settings: {},
    version: "1",
    createdAt: now - 72 * H,
    updatedAt: now - 72 * H,
    pushedAt: now - 72 * H,
  };
  if (url.pathname === "/" && request.method === "GET")
    return json({
      repo: row,
      permission: "admin",
      empty: false,
      protectedRefs: [],
      openPulls: 0,
      inside: true,
      record: false,
      issueFiles: false,
      usage: null,
    });
  if (url.pathname === "/" && request.method === "PATCH") {
    // ada has an old-notes already (the directory's, deleted and restorable).
    const { name } = (await request.clone().json()) as { name?: string };
    return name === "old-notes"
      ? json(
          {
            type: "validation",
            message: "name: the owner already has a repository named old-notes",
          },
          422,
        )
      : json({ ...row, name: name ?? row.name });
  }
  if (url.pathname === "/" && request.method === "DELETE")
    return new Response(null, { status: 204 });
  if (url.pathname === "/refs") {
    const prefix = url.searchParams.get("prefix") ?? "";
    const main = { name: "refs/heads/main", oid: "d".repeat(40), peeled: null };
    return json({
      items: main.name.startsWith(prefix) ? [main] : [],
      next: null,
    });
  }
  if (url.pathname === "/issues" || url.pathname === "/pulls")
    return json({ items: [], next: null, counts: { open: 0, closed: 0 } });
  return json({ type: "not-found", message: "Not Found" }, 404);
}

function emptyRepo(request: Request): Response {
  if (request.headers.get("authorization") === null)
    return json({ type: "not-found", message: "Not Found" }, 404);
  const url = new URL(request.url);
  if (url.pathname === "/")
    return json({
      repo: {
        repoId: 8,
        ownerId: 1,
        tenantId: 1,
        name: "empty-repo",
        description: null,
        homepage: null,
        visibility: "private",
        defaultBranch: "main",
        state: "live",
        generation: 0,
        parentId: null,
        settings: {},
        version: "1",
        createdAt: now - 72 * H,
        updatedAt: now - 72 * H,
        pushedAt: null,
      },
      permission: "admin",
      empty: true,
      protectedRefs: [],
      openPulls: 0,
      inside: true,
      record: false,
      issueFiles: false,
      usage: null,
    });
  if (url.pathname === "/issues" || url.pathname === "/pulls")
    return json({ items: [], next: null, counts: { open: 0, closed: 0 } });
  return json({ items: [], next: null });
}

// atlas's CI, in repo's shapes (plat-actors' ci-runs): one workflow, two runs (builder-1's #4,
// failed in test; ada's #5, waiting for a runner), #4's two jobs, and a check run (30) that isn't
// a job's.
const CI_HEAD = "c".repeat(40);
const ciAgent = { accountId: BUILDER, ownerId: ADA };
const ciAda = { accountId: ADA, ownerId: null };
const ciWorkflow = {
  repoId: 7,
  workflowId: 1,
  path: ".githost/workflows/ci.yml",
  name: "CI",
  state: "active",
  createdAt: now - 72 * H,
  updatedAt: now - 72 * H,
  canStart: true,
  unsupportedEvents: [],
};
const ciRun = (runId: number, over: Record<string, unknown>) => ({
  repoId: 7,
  runId,
  version: "1",
  workflowId: 1,
  workflowPath: ciWorkflow.path,
  workflowName: "CI",
  workflowState: "active",
  runNumber: runId - 7,
  attempt: 1,
  title: "Parse quoted fields",
  event: "push",
  headOid: CI_HEAD,
  headBranch: "main",
  actor: ciAgent,
  triggeringActor: ciAgent,
  status: "completed",
  conclusion: "failure",
  suiteId: runId,
  cancelRequested: false,
  canceled: null,
  approved: null,
  noSecrets: null,
  dispatch: null,
  pulls: [],
  createdAt: now - 4 * H,
  updatedAt: now - 4 * H + 90_000,
  startedAt: now - 4 * H,
  ...over,
});
const ciRuns = [
  ciRun(12, {
    title: "Read headers",
    actor: ciAda,
    triggeringActor: ciAda,
    status: "queued",
    conclusion: null,
    dispatch: { state: "pending", tries: 2, nextAt: null, error: "no runner" },
    createdAt: now - H,
    updatedAt: now - H,
    startedAt: now - H,
  }),
  ciRun(11, {}),
  // A fork's pull request by someone who can't write here: held for a writer's approval.
  ciRun(13, {
    title: "Fix the docs link",
    event: "pull_request",
    headBranch: "fix-docs",
    actor: ciAda,
    triggeringActor: ciAda,
    conclusion: "action_required",
    createdAt: now - 8 * H,
    updatedAt: now - 8 * H,
    startedAt: now - 8 * H,
  }),
];
// A finished run from 31 days ago: past re-running. Not in the runs list.
const ciOldRuns = [
  ciRun(14, {
    conclusion: "failure",
    createdAt: now - 31 * 24 * H,
    updatedAt: now - 31 * 24 * H,
    startedAt: now - 31 * 24 * H,
  }),
];
const ciCheck = (
  checkId: number,
  over: Record<string, unknown>,
): Record<string, unknown> => ({
  repoId: 7,
  checkId,
  version: "1",
  kind: "job",
  runId: 11,
  attempt: 1,
  suiteId: 11,
  key: null,
  needs: [],
  headOid: CI_HEAD,
  headBranch: "main",
  name: "",
  status: "completed",
  conclusion: "success",
  steps: [],
  startedAt: now - 4 * H,
  completedAt: now - 4 * H + 40_000,
  creator: ciAgent,
  detailsUrl: null,
  externalId: null,
  output: {
    title: null,
    summary: null,
    text: null,
    annotations: 0,
    annotationsDropped: 0,
  },
  log: "stored",
  annotationsExpiredAt: null,
  logExpiresAt: null,
  workflowName: "CI",
  runEvent: "push",
  summaryBytes: null,
  cause: null,
  waitsFor: null,
  createdAt: now - 4 * H,
  updatedAt: now - 4 * H,
  ...over,
});
// Two check runs tools reported on main's tip, each with a page of its own (/runs/<id>): lint
// annotates a line; githost's overlaps says, in Markdown with HTML in it, what it found.
const ciLint = ciCheck(30, {
  kind: "check",
  runId: null,
  name: "lint",
  output: {
    title: "1 warning",
    summary: null,
    text: null,
    annotations: 1,
    annotationsDropped: 0,
  },
});
const ciOverlaps = ciCheck(31, {
  kind: "check",
  runId: null,
  name: "overlaps",
  conclusion: "neutral",
  creator: { accountId: -2, ownerId: null }, // the directory's GITHOST_ID
  detailsUrl: "javascript:alert(1)",
  output: {
    title: "Overlaps fix/quotes on 1 file",
    summary: "fix/quotes also changes `src/csv.ts`.<script>alert(1)</script>",
    text: null,
    annotations: 0,
    annotationsDropped: 0,
  },
});
const ciLintNote = {
  repoId: 7,
  checkId: 30,
  annotationId: 1,
  path: "src/parse.ts",
  startLine: 3,
  endLine: 3,
  startColumn: null,
  endColumn: null,
  level: "warning",
  title: "Undefined name",
  message: "fields is not defined",
  rawDetails: null,
};
const step = (number: number, name: string, conclusion: string) => ({
  number,
  name,
  status: "completed",
  conclusion,
  startedAt: now - 4 * H,
  completedAt: now - 4 * H + 10_000,
});
// Test's log as the runner writes it: setup, then a group per step.
const CI_TEST_LOG = [
  "2026-12-14T12:00:00Z Runner atlas-1 picked up the job",
  "2026-12-14T12:00:01Z ##[group]Run actions/checkout@v4",
  "2026-12-14T12:00:02Z Checked out cccccccc",
  "2026-12-14T12:00:02Z ##[endgroup]",
  "2026-12-14T12:00:03Z ##[group]Run cargo test",
  "2026-12-14T12:00:20Z test parse::quoted_newline ... FAILED",
  "2026-12-14T12:00:21Z ##[error]Process completed with exit code 101.",
  "2026-12-14T12:00:21Z ##[endgroup]",
  "",
].join("\n");
const ciJobs = [
  ciCheck(21, {
    key: "build",
    name: "build",
    steps: [step(1, "Check out", "success"), step(2, "Build", "success")],
  }),
  ciCheck(22, {
    key: "test",
    name: "test",
    needs: ["build"],
    conclusion: "failure",
    steps: [step(1, "Check out", "success"), step(2, "Run tests", "failure")],
  }),
];

// Jobs whose logs are only live parts: 23's runner died four hours ago, its log never stored; 24
// runs. Not in run 11's list.
const ciLiveJobs = [
  ciCheck(23, {
    key: "deploy",
    name: "deploy",
    conclusion: "failure",
    log: "live",
    steps: [step(1, "Ship", "failure")],
  }),
  ciCheck(24, {
    key: "soak",
    name: "soak",
    status: "in_progress",
    conclusion: null,
    completedAt: null,
    log: "live",
    steps: [
      {
        ...step(1, "Soak", "success"),
        status: "in_progress",
        conclusion: null,
        completedAt: null,
      },
    ],
  }),
];
/** Each one's parts, as many as its live log has: one line a part. */
const CI_PARTS: ReadonlyMap<string, readonly string[]> = new Map([
  ["23", ["##[group]Run ship\n", "pushing\n", "stopped mid"]],
  [
    "24",
    [
      "##[group]Run soak\n",
      ...Array.from({ length: 8 }, (_, i) => `tick ${String(i)}\n`),
    ],
  ],
]);

/** repo's CI routes for atlas, or undefined for a path that isn't one. */
function ciAnswer(url: URL): Response | undefined {
  const p = url.pathname;
  if (p === "/ci/workflows") return json({ items: [ciWorkflow], next: null });
  if (p === "/ci/runs" || p === "/ci/workflows/1/runs") {
    const status = url.searchParams.get("status");
    const branch = url.searchParams.get("branch");
    const actor = url.searchParams.get("actor");
    const items = ciRuns.filter(
      (r) =>
        (status === null || r.status === status || r.conclusion === status) &&
        (branch === null || r.headBranch === branch) &&
        (actor === null || r.actor.accountId === Number(actor)),
    );
    // repo counts a run list filtered one way at most (its kept counts); past that, no total.
    const filters = [status, branch, actor].filter((f) => f !== null).length;
    return json({
      items,
      next: null,
      total: filters > 1 ? null : items.length,
    });
  }
  // Run 11 made two artifacts, one of them expired; no other run made any.
  if (p === "/ci/artifacts") {
    const made = url.searchParams.get("run") === "11";
    const at = { runId: 11, attempt: 1, jobId: 21, digest: null };
    const artifacts = [
      { ...at, artifactId: 2, name: "report", bytes: 20_480, state: "ready" },
      { ...at, artifactId: 1, name: "trace", bytes: 900, state: "expired" },
    ].map((a) => ({ ...a, createdAt: now, updatedAt: now, expiresAt: now }));
    return json(made ? { total: 2, artifacts } : { total: 0, artifacts: [] });
  }
  // A live log, six parts a read, as repo's.
  const live = /^\/ci\/jobs\/(\d+)\/log\/live$/.exec(p);
  if (live !== null) {
    const parts = CI_PARTS.get(live[1] ?? "");
    if (parts === undefined)
      return json({ type: "not-found", message: "Not Found" }, 404);
    const after = Number(url.searchParams.get("after") ?? "0");
    const next = Math.max(after, Math.min(parts.length, after + 6));
    return json({
      jobId: Number(live[1]),
      status: live[1] === "24" ? "in_progress" : "completed",
      complete: false,
      parts: parts.length,
      next,
      text: parts.slice(after, next).join(""),
    });
  }
  // A job's stored log a range at a time: test's (22) in one range; build's (21) runs on past
  // what a page reads; any other job has none yet.
  const log = /^\/ci\/jobs\/(\d+)\/log$/.exec(p);
  if (log !== null) {
    const from = Number(url.searchParams.get("from") ?? "0");
    if (log[1] === "22" && from >= CI_TEST_LOG.length)
      return json({ type: "range", message: "past the end of the log" }, 416);
    if (log[1] === "22")
      return json({
        text: CI_TEST_LOG,
        from: 0,
        next: null,
        size: CI_TEST_LOG.length,
      });
    // 21's log is 5 MiB of "Compiling part N" lines, served in 40-byte ranges cut mid-line.
    if (log[1] === "21") {
      const size = 5 * 1024 * 1024;
      const all = Array.from(
        { length: Math.ceil((from + 40) / 17) + 1 },
        (_, i) => `Compiling part ${String(i)}\n`,
      ).join("");
      return json({
        text: all.slice(from, from + 40),
        from,
        next: from + 40 < size ? from + 40 : null,
        size,
      });
    }
    return json({ type: "not-found", message: "no log yet" }, 404);
  }
  // One job again: a job of a finished run re-runs (24 is a stand-in for one the Repo refuses).
  const jobRerun = /^\/ci\/jobs\/(\d+)\/rerun$/.exec(p);
  if (jobRerun !== null) {
    const id = Number(jobRerun[1]);
    if (![...ciJobs, ...ciLiveJobs].some((j) => j.checkId === id))
      return json({ type: "not-found", message: "Not Found" }, 404);
    return id === 24
      ? json({ type: "conflict", message: "the run is still going" }, 409)
      : json({ runId: 11, attempt: 2, dispatchId: "d4" }, 201);
  }
  // Run control: 11 is finished (re-run, not cancel), 12 is queued (cancel, not re-run), 13 waits
  // for approval (approve; a re-run is refused).
  const control =
    /^\/ci\/runs\/(\d+)\/(rerun|rerun-failed-jobs|cancel|approve)$/.exec(p);
  if (control !== null) {
    const r = ciRuns.find((x) => x.runId === Number(control[1]));
    if (r === undefined)
      return json({ type: "not-found", message: "Not Found" }, 404);
    const finished = r.status === "completed";
    const held = r.conclusion === "action_required";
    if (control[2] === "approve")
      return held
        ? json(
            { runId: r.runId, attempt: r.attempt + 1, dispatchId: "d3" },
            201,
          )
        : json(
            { type: "conflict", message: "the run isn't waiting for approval" },
            409,
          );
    if (held && control[2] !== "cancel")
      return json(
        { type: "conflict", message: "the run waits for approval: approve it" },
        409,
      );
    if (control[2] === "cancel")
      return finished
        ? json({ type: "conflict", message: "the run has finished" }, 409)
        : json({ ...r, cancelRequested: true }, 202);
    return finished
      ? json({ runId: r.runId, attempt: r.attempt + 1, dispatchId: "d2" }, 201)
      : json({ type: "conflict", message: "the run is still going" }, 409);
  }
  const run = /^\/ci\/runs\/(\d+)(\/jobs)?$/.exec(p);
  if (run !== null) {
    const r = [...ciRuns, ...ciOldRuns].find((x) => x.runId === Number(run[1]));
    if (r === undefined)
      return json({ type: "not-found", message: "Not Found" }, 404);
    return run[2] === undefined
      ? json(r)
      : (() => {
          // An attempt the run never had has no jobs.
          const items =
            r.runId === 11 &&
            Number(url.searchParams.get("attempt") ?? r.attempt) <= r.attempt
              ? ciJobs
              : [];
          const failed = items.filter((j) => j.conclusion === "failure");
          return json({
            items,
            next: null,
            total: items.length,
            states: {
              failed: failed.length,
              canceled: items.filter((j) => j.conclusion === "cancelled")
                .length,
              running: items.filter((j) => j.status === "in_progress").length,
              waiting: items.filter((j) => j.status === "queued").length,
            },
            failing: failed.map(({ checkId, name }) => ({ checkId, name })),
          });
        })();
  }
  // The checks at main's tip: the build and test jobs, lint, which someone reported, and overlaps,
  // githost's own.
  if (p === `/ci/commits/${oid(0xa0)}/checks`)
    return json({
      items: [...ciJobs, ciLint, ciOverlaps],
      next: null,
    });
  // No statuses there: the page draws the checks only once this answers too.
  if (p === `/ci/commits/${oid(0xa0)}/status`)
    return json({
      version: "1",
      oid: oid(0xa0),
      state: "pending",
      statuses: [],
      totalCount: 0,
    });
  // Pull 3's head: lint warns on the line it adds to src/parse.ts (Files changed draws it under
  // line 3); every other commit has none.
  const notes = /^\/ci\/commits\/([0-9a-f]{40})\/annotations$/.exec(p);
  if (notes !== null) {
    const items =
      notes[1] === oid(0xa3)
        ? [
            {
              repoId: 7,
              checkId: 30,
              annotationId: 1,
              path: "src/parse.ts",
              startLine: 3,
              endLine: 3,
              startColumn: null,
              endColumn: null,
              level: "warning",
              title: "Undefined name",
              message: "fields is not defined",
              rawDetails: null,
              checkName: "lint",
              kind: "check",
              runId: null,
              conclusion: "neutral",
            },
          ]
        : [];
    return json({ oid: notes[1], items, total: items.length, dropped: 0 });
  }
  // Lint's one annotation, a page at a time: its cursor "1" is past it, any other isn't one.
  const marks = /^\/ci\/checks\/30\/annotations$/.exec(p);
  if (marks !== null) {
    const cursor = url.searchParams.get("cursor");
    if (cursor !== null && cursor !== "1")
      return json({ type: "bad-request", message: "Bad cursor" }, 400);
    return json({
      items: cursor === null ? [ciLintNote] : [],
      next: null,
      headOid: CI_HEAD,
      total: 1,
      dropped: 0,
    });
  }
  const job = /^\/ci\/(jobs|checks)\/(\d+)$/.exec(p);
  if (job !== null) {
    const id = Number(job[2]);
    const found =
      [...ciJobs, ...ciLiveJobs].find((j) => j.checkId === id) ??
      (job[1] === "checks"
        ? [ciLint, ciOverlaps].find((c) => c.checkId === id)
        : undefined);
    return found === undefined
      ? json({ type: "not-found", message: "Not Found" }, 404)
      : json(found);
  }
  return undefined;
}

/** The repository's object: its view and its refs, to a caller with a seal. */
/** One update in atlas's ref log (Repo.RefUpdate). */
const update = (
  seq: number,
  ref: string,
  old: string,
  next: string,
  by: number,
  reason: string,
  at: number,
  kept = false,
) => ({
  seq,
  ref,
  old,
  new: next,
  by: { accountId: by, ownerId: by === BUILDER ? ADA : null },
  kind: by === BUILDER ? "agent" : "user",
  reason,
  session: null,
  chain: by === BUILDER ? [ADA] : [],
  at,
  kept,
  replaced: kept,
});

/** How many of atlas's updates came before its newest six: past the ref log page's 50. */
const EARLIER = 60;

/**
 * atlas's ref log, newest first, timed from the clock so a push stays recent: ada's new branch
 * topic/000 an hour ago, with no pull request (Compare & pull request offers it); builder-1's force
 * push to agents/builder-1/csv, the head of #3, whose replaced tip is kept, and #3's own ref; then
 * main's merge, the tag and main; and before them EARLIER of ada's pushes to main, days old. Timed
 * once, at the first read: an update keeps its time, and a kept tip's name holds it to the second.
 */
let logAt: number | undefined;
function atlasLog() {
  const t = (logAt ??= Date.now());
  const zero = "0".repeat(40);
  const s = EARLIER;
  return [
    update(s + 6, "refs/heads/topic/000", zero, oid(0xa4), ADA, "push", t - H),
    update(
      s + 5,
      "refs/reviews/3",
      oid(0xa2),
      oid(0xa1),
      BUILDER,
      "review",
      t - 2 * H,
    ),
    update(
      s + 4,
      "refs/heads/agents/builder-1/csv",
      oid(0xa2),
      oid(0xa1),
      BUILDER,
      "push",
      t - 2 * H,
      true,
    ),
    update(
      s + 3,
      "refs/heads/main",
      oid(0x9f),
      oid(0xa0),
      ADA,
      "merge",
      t - 30 * H,
    ),
    update(s + 2, "refs/tags/v0.1", zero, oid(0x9f), ADA, "push", t - 48 * H),
    update(
      s + 1,
      "refs/heads/main",
      oid(0x10 + s),
      oid(0x9f),
      ADA,
      "push",
      t - 72 * H,
    ),
    ...Array.from({ length: EARLIER }, (_, i) =>
      update(
        EARLIER - i,
        "refs/heads/main",
        i === EARLIER - 1 ? zero : oid(0x10 + EARLIER - i - 1),
        oid(0x10 + EARLIER - i),
        ADA,
        "push",
        t - (100 + i) * H,
      ),
    ),
  ];
}

export class RepoDomain {
  /** Which repository this object is: `r7` is atlas, `r8` empty-repo (no refs, no collab), `r9`
   * hopper's private diary, which refuses the viewer as a stranger's private repository does. */
  readonly empty: boolean;
  readonly hidden: boolean;
  readonly notes: boolean;
  /** `r13` is legacy, its history pushed in one go. */
  readonly legacy: boolean;
  /** `r11` is ada's deleted old-notes, `r12` the org's deleted retired. */
  readonly deleted: string | null;
  constructor(ctx: { id: { name?: string | undefined } }) {
    this.empty = ctx.id.name === "r8";
    this.hidden = ctx.id.name === "r9";
    this.notes = ctx.id.name === "r10";
    this.legacy = ctx.id.name === "r13";
    this.deleted =
      ctx.id.name === "r11" || ctx.id.name === "r12" ? ctx.id.name : null;
  }
  async fetch(request: Request): Promise<Response> {
    if (this.hidden)
      return json({ type: "not-found", message: "Not Found" }, 404);
    if (this.empty) return emptyRepo(request);
    if (this.notes) return notesRepo(request);
    if (this.legacy) return legacyRepo(request);
    // A deleted repository answers only its restore and its purge: old-notes comes back, or goes
    // for good; retired's delete is still settling, and as an org's it's refused to an administrator
    // who isn't an owner.
    if (this.deleted !== null && new URL(request.url).pathname === "/purge")
      return request.method !== "POST"
        ? json({ type: "not-found", message: "Not Found" }, 404)
        : this.deleted === "r11"
          ? new Response(null, { status: 202 })
          : json(
              {
                type: "forbidden",
                message: "only an owner deletes it for good",
              },
              403,
            );
    if (this.deleted !== null)
      return new URL(request.url).pathname === "/restore" &&
        request.method === "POST"
        ? this.deleted === "r11"
          ? json({
              repoId: 11,
              ownerId: 101,
              tenantId: 101,
              name: "old-notes",
              state: "live",
            })
          : json(
              { type: "conflict", message: "its delete is still settling" },
              409,
            )
        : json({ type: "not-found", message: "Not Found" }, 404);
    if (request.headers.get("authorization") === null)
      return json({ type: "not-found", message: "Not Found" }, 404);
    const url = new URL(request.url);
    if (url.pathname === "/ci/secrets/public-key")
      return secretsAnswer("GET", "/public-key");
    if (url.pathname.startsWith("/ci/secrets"))
      return secretsAnswer(request.method, url.pathname.slice("/ci".length));
    if (url.pathname.startsWith("/codespaces/"))
      return secretsAnswer(
        request.method,
        url.pathname.slice("/codespaces".length),
      );
    if (url.pathname.startsWith("/ci/")) {
      const ci = ciAnswer(url);
      if (ci !== undefined) return ci;
    }
    // atlas's protected branches: main, a pull request with one approval, test required from
    // githost's runner. A PUT that loses the rest of main's rule (its reviews, its bypass team) is
    // refused, so a page that writes back only what it changed fails; nothing is kept.
    if (request.method === "GET" && url.pathname === "/protection")
      return json([
        {
          pattern: "refs/heads/main",
          rule: {
            reviews: {
              count: 1,
              dismissStale: true,
              lastPush: false,
              codeOwners: false,
            },
            checks: { strict: false, contexts: ["test"], runner: ["test"] },
            enforceAdmins: true,
            linearHistory: false,
            forcePushes: false,
            deletions: false,
            lock: false,
            conversationResolution: false,
            bypass: [],
            bypassTeams: [{ id: 1, slug: "core" }],
            mergeQueue: null,
          },
          migrated: false,
          updatedBy: 101,
          updatedAt: now - 24 * H,
        },
      ]);
    if (request.method === "PUT" && url.pathname.startsWith("/protection/")) {
      const pattern = decodeURIComponent(
        url.pathname.slice("/protection/".length),
      );
      const b: unknown = await request.json();
      const text = JSON.stringify(b);
      const kept =
        pattern !== "refs/heads/main" ||
        (text.includes('"count":1') && text.includes('"bypassTeams":["core"]'));
      return kept
        ? json({
            pattern,
            rule: b,
            migrated: false,
            updatedBy: 101,
            updatedAt: now,
          })
        : json(
            {
              type: "validation",
              message: "the rule lost its reviews or bypass team",
            },
            422,
          );
    }
    // An edit of atlas answers its row; its view is GET's.
    if (request.method === "PATCH" && url.pathname === "/")
      return json({ repoId: 7, name: "atlas", state: "live" });
    if (url.pathname === "/")
      return json({
        repo: {
          repoId: 7,
          ownerId: 1,
          tenantId: 1,
          name: "atlas",
          description: "A CSV toolkit written by agents.",
          homepage: null,
          visibility: "private",
          defaultBranch: "main",
          state: "live",
          generation: 0,
          parentId: null,
          settings: {
            hasIssues: true,
            hasProjects: true,
            hasWiki: false,
            archived: false,
            allowMergeCommit: true,
            allowSquashMerge: true,
            allowRebaseMerge: true,
            allowAutoMerge: false,
            deleteBranchOnMerge: false,
            publicStatuses: false,
          },
          version: "1",
          createdAt: now - 72 * H,
          updatedAt: now - 2 * H,
          pushedAt: now - 2 * H,
        },
        // ada administers atlas; her agent builder-1 (its own seal) only reads it.
        permission:
          request.headers.get("authorization") === "Bearer v2.seal.builder-1"
            ? "read"
            : "admin",
        empty: false,
        protectedRefs: ["refs/heads/main"],
        openPulls: 2,
        inside: true,
        // atlas keeps a record: its issue files join the Issues list.
        record: true,
        issueFiles: true,
        usage: null,
      });
    // #4's merge box: it conflicts in two of 102 paths kept and counted.
    if (request.method === "GET" && url.pathname === "/pulls/4/merge") {
      const method = (state: string) => ({
        state,
        reason: null,
        conflicts: ["src/read.ts", "src/stream.ts"],
        conflictCount: 102,
      });
      return json({
        gate: {
          requiredChecks: [],
          methods: {
            merge: method("conflict"),
            squash: method("conflict"),
            rebase: method("conflict"),
          },
        },
        allowed: ["merge", "squash", "rebase"],
        autoMerge: null,
        canMerge: false,
        canAutoMerge: false,
        codeOwners: null,
      });
    }
    // The pull requests a commit landed in: a1… merged as #3.
    const landed = /^\/commits\/([0-9a-f]{40})\/pulls$/.exec(url.pathname)?.[1];
    if (landed !== undefined)
      return json({
        items:
          landed === oid(0xa1)
            ? [
                {
                  number: 3,
                  merged: { at: now - H, oid: oid(0xa1), method: "squash" },
                },
              ]
            : [],
      });
    // The open pull requests from these branches (short names): agents/builder-1/csv is #3.
    if (url.pathname === "/pulls/heads") {
      const asked = (url.searchParams.get("refs") ?? "").split(",");
      return json({
        items: asked.includes("agents/builder-1/csv")
          ? [
              {
                number: 3,
                head: {
                  ref: "agents/builder-1/csv",
                  oid: oid(0xa1),
                  repoId: 7,
                  goneAt: null,
                },
                draft: false,
                issue: { title: "Quote-aware CSV parsing", state: "open" },
              },
            ]
          : [],
      });
    }
    // A merge: #3 is refused for its conflicts (their paths are the merge box's), others merge.
    const merging = /^\/pulls\/(\d+)\/merge$/.exec(url.pathname)?.[1];
    if (merging !== undefined && request.method === "PUT") {
      if (Number(merging) === 3)
        return json(
          {
            ok: false,
            status: 405,
            type: "conflict",
            message: "The merge has conflicts",
            conflicts: ["src/parse.ts"],
          },
          405,
        );
      return json({
        ok: true,
        oid: "c".repeat(40),
        method: "merge",
        merged: true,
      });
    }
    // A pull's merge box: #3 conflicts (a blocker for everyone), the others merge clean.
    const boxed = /^\/pulls\/(\d+)\/merge$/.exec(url.pathname)?.[1];
    if (boxed !== undefined && request.method === "GET") {
      const p = pulls.find((x) => x.number === Number(boxed));
      if (p === undefined)
        return json({ type: "not-found", message: "Not Found" }, 404);
      const conflict = p.mergeable === "conflicting";
      const clean = {
        state: conflict ? "conflict" : "clean",
        reason: null,
        conflicts: conflict ? ["src/parse.ts"] : [],
      };
      return json({
        gate: {
          number: p.number,
          pattern: null,
          approvals: [],
          required: 0,
          strict: false,
          checked: true,
          head: p.head.oid,
          tip: p.base.oid,
          bypassed: [],
          // Divergence: repo derives the queue rule from main's ruleset (merge-gate.ts), so every open
          // pull into main would carry this blocker. The stand-in gives it only to #2, the queued one,
          // so the other pulls' boxes still merge directly as their own tests drive them.
          blockers: conflict
            ? [
                {
                  rule: "conflict",
                  reason: "conflicts with main",
                  hint: "Rebase onto main.",
                  scope: "pull",
                },
              ]
            : p.number === 2
              ? [
                  {
                    rule: "merge_queue",
                    reason: "merge queue required",
                    hint: "main merges through its merge queue: add the pull request to it",
                    scope: "you",
                  },
                ]
              : [],
          failing: [],
          requiredChecks: [],
          mergeableState: conflict ? "dirty" : "clean",
          methods: { merge: clean, squash: clean, rebase: clean },
        },
        allowed: ["merge", "squash", "rebase"],
        autoMerge: null,
        // Through the queue, not by this caller (the merge_queue blocker is scope "you").
        canMerge: !conflict && p.number !== 2,
        canAutoMerge: true,
        codeOwners: null,
      });
    }
    // main's merge queue: #2 in line, queued by ada.
    if (url.pathname === "/merge-queue") {
      const branch = url.searchParams.get("branch") ?? "";
      if (branch !== "main")
        return json({ base: branch, configuration: null, entries: [] });
      return json({
        base: "main",
        configuration: {
          timeout: 60,
          grouping: "ALLGREEN",
          maxBuild: 5,
          maxMerge: 5,
          minMerge: 1,
          minWait: 0,
          method: "SQUASH",
          requiredChecks: ["test"],
        },
        entries: [
          {
            number: 2,
            title: "Document the parse API",
            author: { accountId: ADA, ownerId: null },
            base: "main",
            position: 1,
            state: "QUEUED",
            enqueuer: { accountId: ADA, ownerId: null },
            jump: false,
            enqueuedAt: now - H,
            head: oid(0xa2),
            group: null,
            checks: null,
            waitingAhead: false,
          },
        ],
      });
    }
    // The record's projects: the root and csv, which keeps a status file and issues. Its board's
    // three cards: quoting (doing), escapes (todo, part of quoting) and bom (done).
    const recordCommit = (at: number) => ({
      sha: oid(0xd4),
      subject: "csv: quoting is next",
      at,
      author: { accountId: ADA, name: "Ada" },
    });
    const csvProject = {
      path: "csv",
      name: "csv",
      parent: "",
      statusPath: "csv/status.md",
      statusLine: "Quoting is next.",
      plan: null,
      last: recordCommit(now - 2 * H),
      authors: [{ accountId: ADA, name: "Ada" }],
      branch: null,
      below: 0,
    };
    if (request.method === "GET" && url.pathname === "/record/projects")
      return json({
        projects: [csvProject],
        next: null,
        truncated: false,
        workers: [],
        pending: false,
      });
    // An issue file filed: its path from its title, under the project's issue folder. Each
    // assignee once, as the form sends them.
    if (request.method === "POST" && url.pathname === "/record/issues") {
      const b: unknown = await request.json();
      const field = (k: string): unknown =>
        typeof b === "object" && b !== null ? Reflect.get(b, k) : undefined;
      const title = String(field("title"));
      const assignees = field("assignees");
      if (
        field("project") !== "csv" ||
        !Array.isArray(assignees) ||
        assignees.length !== 1 ||
        JSON.stringify(field("labels")) !== JSON.stringify(["bug", "parser"])
      )
        return json({ type: "validation", message: "unexpected filing" }, 422);
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      return json(
        { path: `issues/csv/${slug}.md`, commit: oid(0xe3), number: null },
        201,
      );
    }
    if (request.method === "POST" && url.pathname === "/record/projects")
      return json(
        {
          path: "parsers/status.md",
          commit: oid(0xe2),
          branch: null,
          pull: null,
        },
        201,
      );
    // A project's saved views: atlas has no views.yaml, so the page draws its built-in view.
    if (request.method === "GET" && url.pathname === "/record/views")
      return json({
        project: url.searchParams.get("project") ?? "",
        source: null,
        own: "issues/views.yaml",
        views: [],
        warnings: [],
      });
    if (url.pathname === "/record/board/columns")
      return json({
        project: url.searchParams.get("project") ?? "",
        schema: "issues/csv/.schema.json",
        columns: ["todo", "doing", "review", "done"],
        moved: request.method === "PATCH" ? 2 : 0,
        commit: oid(0xe3),
      });
    if (request.method === "GET" && url.pathname === "/record/board") {
      const asked = url.searchParams.get("project") ?? "";
      // A reader (builder-1's seal) moves no card and changes no column, as repo works it out.
      const writes =
        request.headers.get("authorization") !== "Bearer v2.seal.builder-1";
      if (asked !== "" && asked !== "csv")
        return json(
          { type: "not-found", message: `no project at ${asked}` },
          404,
        );
      const card = (
        path: string,
        title: string,
        column: string,
        rank: string,
        extra: object,
      ) => ({
        path,
        project: "csv",
        number: null,
        title,
        column,
        state: column,
        rank,
        assignees: column === "todo" ? [] : ["builder-1"],
        labels: [],
        changedAt: now - H,
        branch: null,
        diverged: false,
        comments: 0,
        due: null,
        pastDue: false,
        start: null,
        fields: {},
        parent: null,
        children: null,
        movable: writes,
        held: null,
        schema: null,
        ...extra,
      });
      const column = (value: string, cards: object[]) => ({
        value,
        count: cards.length,
        cards,
        unlisted: false,
        color: null,
        description: null,
        limit: null,
        sums: {},
      });
      return json({
        project: url.searchParams.get("project") ?? "",
        schema: {
          source: "issues/csv/.schema.json",
          warnings: [],
          column: "state",
          order: "rank",
          due: "due",
          start: "start",
          sums: [],
          states: ["todo", "doing", "review", "done"],
          closed: "done",
        },
        due: null,
        pending: false,
        builtFrom: oid(0xd4),
        columns: [
          column("todo", [
            card(
              "issues/csv/quoting/escapes.md",
              "Backslash escapes",
              "todo",
              "1",
              {
                parent: {
                  path: "issues/csv/quoting.md",
                  title: "Quote-aware fields",
                },
              },
            ),
          ]),
          column("doing", [
            card("issues/csv/quoting.md", "Quote-aware fields", "doing", "1", {
              children: { total: 2, closed: 1, late: 0 },
              due: "2026-12-20",
            }),
          ]),
          // An empty column: nothing in review yet.
          column("review", []),
          column("done", [
            card("issues/csv/quoting/bom.md", "Skip a BOM", "done", "1", {}),
          ]),
        ],
        outside: [],
        outsideMore: false,
        truncated: false,
        query: null,
        // csv's board describes itself; the every-project board has no description.
        description:
          asked === ""
            ? null
            : {
                path: "issues/csv/README.md",
                markdown: "Work on the CSV parser.",
                truncated: false,
                branch: null,
              },
        columnsEditable: writes,
      });
    }
    // Open issues like a title: here, the board's files sharing a word of it (repo's matcher is stricter).
    if (request.method === "GET" && url.pathname === "/issues/similar") {
      const words = (url.searchParams.get("title") ?? "")
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w.length >= 3);
      const items = [...BOARD_CARDS].flatMap(([path, card], i) => {
        const title = /title: (.*)/.exec(card.text)?.[1] ?? path;
        return !card.text.includes("state: done") &&
          words.some((w) => title.toLowerCase().includes(w))
          ? [{ number: 101 + i, title, isPull: false }]
          : [];
      });
      return json({ items });
    }
    // The board's cards as issue files, by path, split by the closed state ("done") and counted.
    if (request.method === "GET" && url.pathname === "/record/files") {
      const is = url.searchParams.get("is");
      const all = [...BOARD_CARDS].map(([path, card], i) => {
        const title = /title: (.*)/.exec(card.text)?.[1] ?? path;
        const state = /state: (.*)/.exec(card.text)?.[1] ?? null;
        return {
          path,
          oid: card.oid,
          project: "csv",
          kind: "issue",
          number: null,
          id: null,
          issue: null,
          title,
          front: state === null ? { title } : { title, state },
          state,
          branch: null,
          diverged: false,
          added: {
            sha: oid(0xa0 + i),
            at: now - (10 + i) * H,
            author: { accountId: 101, name: "Ada" },
          },
          changed: null,
          edited: false,
        };
      });
      // The filters as repo matches them: no card carries a label or an assignee, and Ada (101)
      // opened them all.
      const label = url.searchParams.get("label");
      const assignee = url.searchParams.get("assignee");
      const author = url.searchParams.get("author");
      const kept = all.filter(
        (f) =>
          label === null &&
          (assignee === null || assignee === "none") &&
          (author === null || author === String(f.added.author.accountId)),
      );
      const closed = kept.filter((f) => f.state === "done");
      const open = kept.filter((f) => f.state !== "done");
      return json({
        items: [
          ...(is === "closed" ? closed : is === "open" ? open : kept),
        ].sort((a, b) => a.path.localeCompare(b.path)),
        next: null,
        counts: { open: open.length, closed: closed.length },
      });
    }
    if (request.method === "GET" && url.pathname === "/record") {
      const project = url.searchParams.get("project") ?? "";
      if (project !== "" && project !== "csv")
        return json(
          { type: "not-found", message: `no project at ${project}` },
          404,
        );
      const csv = project === "csv";
      return json({
        config: {
          status: ["status.md"],
          plan: ["plan.md"],
          include: [],
          exclude: [],
          branch: null,
          issues: "issues",
        },
        ref: "refs/heads/main",
        builtFrom: oid(0xd4),
        configError: null,
        configWarnings: [],
        status: csv
          ? {
              path: "csv/status.md",
              branch: "refs/heads/main",
              markdown: "# CSV\n\nQuoting is next.\n",
              html: "<h1>CSV</h1>\n<p>Quoting is next.</p>\n",
              truncated: false,
              tooLarge: null,
              last: recordCommit(now - 2 * H),
            }
          : null,
        plan: null,
        projectsTruncated: false,
        notes: [],
        branches: [],
        branchesTotal: 0,
        activity: [
          {
            ...recordCommit(now - 2 * H),
            branch: "refs/heads/main",
            project: "csv",
          },
        ],
        pending: false,
        computedAt: now - H,
        project: csv ? csvProject : null,
        projects: csv ? [] : [csvProject],
        projectsTotal: csv ? 0 : 1,
        branchesTruncated: false,
        projectActivity: csv
          ? [
              {
                ...recordCommit(now - 2 * H),
                branch: "refs/heads/main",
                project: "csv",
              },
            ]
          : [],
        activityMore: false,
        workers: [],
        issues: csv
          ? {
              assigned: [
                {
                  path: "issues/csv/quoting.md",
                  project: "csv",
                  kind: "issue",
                  number: null,
                  id: null,
                  issue: null,
                  title: "Quote-aware fields",
                  front: { state: "doing", assignees: ["ada"] },
                  state: "doing",
                  branch: null,
                  diverged: false,
                  oid: oid(0xc1),
                  added: null,
                  changed: null,
                  edited: false,
                  column: "doing",
                  due: "2026-12-20",
                  pastDue: false,
                },
              ],
              assignedMore: false,
            }
          : null,
      });
    }
    // The record's writes: a comment, an issue's or comment's edit (409 when the blob it read has
    // changed), a comment's removal and a checklist line promoted, each one commit.
    const written = (path: string) =>
      json({ path, commit: oid(0xe1), number: null }, 201);
    // "Busy." is a comment that loses every race to the branch, as one can where push hooks judge it.
    if (
      request.method === "POST" &&
      url.pathname === "/record/comments" &&
      (await request.clone().text()).includes('"Busy."')
    )
      return json(
        {
          type: "conflict",
          message:
            "other pushes to main kept arriving first, so nothing was committed; try again",
        },
        409,
      );
    if (request.method === "POST" && url.pathname === "/record/comments")
      return written("issues/csv/quoting/2.md");
    // A commit of edits (CommitsClient.commitFiles): refused (409) unless each base is the card's blob.
    if (request.method === "POST" && url.pathname === "/commits") {
      const b: unknown = await request.json();
      const edits =
        typeof b === "object" &&
        b !== null &&
        "edits" in b &&
        Array.isArray(b.edits)
          ? b.edits
          : [];
      const stale = edits.some(
        (e: unknown) =>
          typeof e !== "object" ||
          e === null ||
          !("path" in e) ||
          !("base" in e) ||
          BOARD_CARDS.get(String(e.path))?.oid !== e.base,
      );
      return stale
        ? json(
            { type: "conflict", message: "a file changed since it was read" },
            409,
          )
        : json(
            { commit: oid(0xe4), tree: oid(0xe5), old: oid(0xd4), blobs: {} },
            201,
          );
    }
    if (request.method === "PATCH" && url.pathname === "/record/cards")
      return written("issues/csv/quoting/escapes.md");
    if (request.method === "POST" && url.pathname === "/record/promote")
      return written("issues/csv/escapes.md");
    if (
      (request.method === "PATCH" || request.method === "DELETE") &&
      url.pathname === "/record/file"
    ) {
      const b: unknown =
        request.method === "PATCH" ? await request.json() : null;
      const base =
        request.method === "DELETE"
          ? url.searchParams.get("base")
          : typeof b === "object" && b !== null && "base" in b
            ? b.base
            : null;
      return base === oid(0xc1) || base === oid(0xc2)
        ? written(url.searchParams.get("path") ?? "issues/csv/quoting.md")
        : json(
            {
              type: "conflict",
              message: "issues/csv/quoting.md changed since it was read",
            },
            409,
          );
    }
    // The record: an issue file, open in "doing", with a comment, a parent and two children; and one
    // at the root of issues/, whose address is one segment (/issues/roadmap.md), like it.
    const roadmap = url.searchParams.get("path") === "issues/roadmap.md";
    if (
      url.pathname === "/record/file" &&
      (url.searchParams.get("path") === "issues/csv/quoting.md" || roadmap)
    ) {
      const by = (who: number, name: string, at: number) => ({
        sha: oid(0xd2),
        at,
        author: { accountId: who, name },
      });
      const file = (
        path: string,
        kind: string,
        title: string,
        body: string,
        added: Omit<ReturnType<typeof by>, "author"> & {
          author: {
            accountId: number;
            name: string;
            claimed?: { accountId: number | null; name: string };
          };
        },
        blob: string,
      ) => ({
        path,
        project: "csv",
        kind,
        number: kind === "issue" ? (roadmap ? 21 : 12) : null,
        id: kind === "comment" ? 1 : null,
        issue: kind === "comment" ? "issues/csv/quoting.md" : null,
        title,
        front:
          kind === "issue"
            ? {
                state: "doing",
                assignees: ["builder-1"],
                labels: ["parser"],
                due: "2026-12-20",
                parent: "../csv.md",
              }
            : {},
        state: kind === "issue" ? "doing" : null,
        branch: null,
        diverged: false,
        oid: blob,
        added,
        changed: added,
        edited: false,
        body,
        bodyTruncated: false,
      });
      return json({
        file: file(
          roadmap ? "issues/roadmap.md" : "issues/csv/quoting.md",
          "issue",
          roadmap ? "Plan the 0.3 roadmap" : "Quote-aware fields",
          "Commas inside quotes stay in their field.\n\n- [ ] Doubled quotes\n",
          roadmap
            ? {
                ...by(ADA, "Ada", now - 4 * H),
                // Ada pushed it; its commit names someone else.
                author: {
                  accountId: ADA,
                  name: "Ada",
                  claimed: { accountId: null, name: "Lin Q." },
                },
              }
            : {
                ...by(ADA, "Ada", now - 4 * H),
                // Ada's own login, which its page doesn't say again as a claim.
                author: {
                  accountId: ADA,
                  name: "Ada",
                  claimed: { accountId: null, name: "Ada" },
                },
              },
          oid(0xc1),
        ),
        decision: null,
        comments: [
          file(
            "issues/csv/quoting/1.md",
            "comment",
            "",
            "Started on the field splitter.",
            by(BUILDER, "Builder One", now - 2 * H),
            oid(0xc2),
          ),
          // A CI job pushed this one.
          ...(roadmap
            ? [
                file(
                  "issues/roadmap/1.md",
                  "comment",
                  "",
                  "The nightly build passed.",
                  by(-1, "github-actions[bot]", now - H),
                  oid(0xc3),
                ),
              ]
            : []),
        ],
        commentsMore: false,
        commentsTotal: roadmap ? 2 : 1,
        // Oldest first, as repo's history is; two commits in one second, moved then labeled.
        history: [
          {
            sha: oid(0xd2),
            at: now - 4 * H,
            author: { accountId: ADA, name: "Ada" },
            changed: {},
            body: true,
            comments: [],
            created: true,
          },
          {
            sha: oid(0xd3),
            at: now - 3 * H,
            author: { accountId: BUILDER, name: "Builder One" },
            changed: { state: { old: "todo", new: "doing" } },
            body: false,
            comments: [],
            created: false,
          },
          {
            sha: oid(0xd5),
            at: now - 3 * H,
            author: { accountId: BUILDER, name: "Builder One" },
            changed: { labels: { old: [], new: ["parser"] } },
            body: false,
            comments: [],
            created: false,
          },
        ],
        parent: {
          path: "issues/csv.md",
          found: true,
          title: "CSV 1.0",
          state: "open",
          movedTo: null,
        },
        children: {
          total: 2,
          incomplete: false,
          counts: { done: 1, todo: 1 },
          closed: 1,
          items: [
            {
              path: "issues/csv/quoting/escapes.md",
              number: 13,
              title: "Backslash escapes",
              state: "open",
              column: "todo",
              assignees: [],
              due: null,
            },
            {
              path: "issues/csv/quoting/bom.md",
              number: 14,
              title: "Skip a BOM",
              state: "closed",
              column: "done",
              assignees: ["builder-1"],
              due: null,
            },
          ],
          more: false,
          late: [],
          lateMore: false,
          stale: { count: 0, paths: [] },
        },
        schema: {
          state: { key: "state", open: "todo", closed: "done" },
          due: "due",
          parent: "parent",
          rank: "rank",
        },
        viewer: { admin: true, write: true, comment: true, triage: true },
      });
    }
    // No record file here is read on its own.
    if (url.pathname === "/record/file") {
      const path = url.searchParams.get("path") ?? "";
      return json(
        { type: "not-found", message: `no record file at ${path}` },
        404,
      );
    }
    // The viewer's open decisions on a subject: none.
    if (url.pathname === "/decisions")
      return json({ items: [], total: 0, version: "1" });
    // A review submitted on a pull: review 62, the viewer's.
    if (
      request.method === "POST" &&
      /^\/pulls\/\d+\/reviews$/.test(url.pathname)
    )
      return json(
        {
          reviewId: 62,
          number: Number(url.pathname.split("/")[2]),
          author: { accountId: ADA, ownerId: null },
          state: "APPROVED",
          body: null,
          commitOid: null,
          submittedAt: now,
        },
        201,
      );
    // The other work changing a pull's files: builder-1's docs branch and an unowned push share
    // src/parse.ts, and more than repo reads do.
    if (url.pathname === "/overlaps" && url.searchParams.has("pull"))
      return json({
        groups: [
          {
            ref: "refs/heads/agents/builder-1/quote-docs",
            branch: "agents/builder-1/quote-docs",
            pull: null,
            agentId: BUILDER,
            ownerId: ADA,
            pushedAt: now - 3 * H,
            paths: ["src/parse.ts"],
          },
          // A push by no account here (a deploy key, say): the row says "Someone".
          {
            ref: "refs/heads/vendor-sync",
            branch: "vendor-sync",
            pull: null,
            agentId: null,
            ownerId: null,
            pushedAt: now - 5 * H,
            paths: ["src/parse.ts", "src/fields.ts"],
          },
        ],
        // More shared rows than repo reads: the row ends "and others".
        more: true,
      });
    // A line comment posted on a pull: comment 72, unless it was read at a head that has moved (409).
    if (
      request.method === "POST" &&
      /^\/pulls\/\d+\/comments$/.test(url.pathname)
    ) {
      const b: unknown = await request.json();
      const at =
        typeof b === "object" && b !== null && "commitOid" in b
          ? b.commitOid
          : undefined;
      const p = pulls.find(
        (x) => x.number === Number(url.pathname.split("/")[2]),
      );
      return at !== undefined && p !== undefined && at !== p.head.oid
        ? json(
            {
              type: "conflict",
              message:
                "the head has moved since this diff was read: reload it and comment on the new head",
            },
            409,
          )
        : json({ commentId: 72 }, 201);
    }
    // A suggestion applied onto a pull's head: one commit, the comments it took (pull-suggestions).
    if (
      request.method === "POST" &&
      /^\/pulls\/\d+\/suggestions$/.test(url.pathname)
    ) {
      const b: unknown = await request.json();
      const asked =
        typeof b === "object" &&
        b !== null &&
        "comments" in b &&
        Array.isArray(b.comments)
          ? b.comments.filter((x): x is number => typeof x === "number")
          : [];
      return json({ sha: oid(0x5a), applied: asked, revision: 2 }, 201);
    }
    // A pull's page read: its window's review (ada's comment), one thread with a line comment by
    // builder-1, cut at the page read's cap, and no pending review. /threads holds that thread
    // whole, with ada's reply; its verdicts and /reviews have ada's earlier approval too.
    const pullRead = /^\/pulls\/(\d+)\/(page|threads|reviews)$/.exec(
      url.pathname,
    );
    const pullPaged = pullRead?.[1];
    if (pullPaged !== undefined) {
      const p = pulls.find((x) => x.number === Number(pullPaged));
      if (p === undefined)
        return json({ type: "not-found", message: "Not Found" }, 404);
      const yes = { allowed: true, reason: null, hint: null };
      const line = {
        repoId: 7,
        commentId: 71,
        pull: p.number,
        reviewId: null,
        author: { accountId: BUILDER, ownerId: ADA },
        authorRelation: "MEMBER",
        body: "Quotes inside quotes are doubled, as RFC 4180 says.",
        path: "src/parse.ts",
        line: 2,
        side: "RIGHT",
        startLine: null,
        startSide: null,
        commitOid: p.head.oid,
        originalCommitOid: p.head.oid,
        originalLine: 2,
        diffHunk:
          '@@ -1,2 +1,3 @@\n export function parse(line: string) {\n+  // Quotes inside quotes are doubled.\n   return line.split(",");',
        inReplyTo: null,
        reactions: { total: 0, counts: NO_REACTIONS },
        version: "1",
        createdAt: now - H,
        updatedAt: null,
      };
      const commented = {
        repoId: 7,
        reviewId: 61,
        pull: p.number,
        author: { accountId: ADA, ownerId: null },
        authorRelation: "OWNER",
        state: "COMMENTED",
        body: "",
        commitOid: p.head.oid,
        submittedAt: now - H,
        delegatedBy: [],
        version: "1",
      };
      if (pullRead?.[2] === "reviews")
        return json({
          items: [
            {
              ...commented,
              reviewId: 60,
              state: "APPROVED",
              submittedAt: now - 2 * H,
            },
            commented,
          ],
          next: null,
        });
      if (pullRead?.[2] === "threads")
        return json({
          items: [
            {
              threadId: 71,
              pull: p.number,
              path: "src/parse.ts",
              resolved: null,
              outdated: false,
              comments: [
                line,
                {
                  ...line,
                  commentId: 73,
                  author: { accountId: ADA, ownerId: null },
                  body: "Thanks, that settles it.",
                  inReplyTo: 71,
                  createdAt: now - H / 2,
                },
              ],
              more: false,
              replies: 1,
            },
          ],
          next: null,
        });
      return json({
        pull: p,
        viewer: {
          account: ADA,
          role: "admin",
          can: {
            comment: yes,
            edit: yes,
            close: yes,
            triage: yes,
            lock: yes,
            react: yes,
          },
          reactions: [],
          // ada opened none of them, so she isn't subscribed (SideSubscribe offers Subscribe).
          subscription: null,
          pull: { review: yes, approve: yes, dismiss: yes, resolve: yes },
        },
        timeline: {
          total: 0,
          head: [],
          headNext: null,
          middle: null,
          tailFrom: 0,
          tail: [],
        },
        reviews: [commented],
        // ada's standing review is her earlier approval, outside the window.
        verdicts: {
          items: [
            {
              ...commented,
              reviewId: 60,
              state: "APPROVED",
              submittedAt: now - 2 * H,
            },
          ],
          total: 1,
        },
        unresolved: 1,
        threads: {
          items: [
            {
              threadId: 71,
              pull: p.number,
              path: "src/parse.ts",
              resolved: null,
              outdated: false,
              comments: [line],
              // More than the page read's 10: /threads holds it whole.
              more: true,
              // ada's reply, past the page read's.
              replies: 1,
            },
          ],
          next: null,
        },
        pending: null,
        labels: { items: [BUG, DOCS], total: 2 },
        milestones: { items: milestones, total: 1 },
        types: [],
        dependencies: { blockedBy: [], blocking: [] },
      });
    }
    // An issue's page read: issue 5 with one comment and a label event; a pull's number says isPull.
    const paged = /^\/issues\/(\d+)\/page$/.exec(url.pathname)?.[1];
    // An issue file's number (the record's above): the page read names its file, and the page shows it.
    const filed =
      paged === "12"
        ? "issues/csv/quoting.md"
        : paged === "21"
          ? "issues/roadmap.md"
          : null;
    if (filed !== null)
      return json({ issue: { number: Number(paged), file: { path: filed } } });
    if (paged !== undefined) {
      const it =
        issues.find((i) => i.number === Number(paged)) ??
        pulls.find((p) => p.number === Number(paged))?.issue;
      if (it === undefined)
        return json({ type: "not-found", message: "Not Found" }, 404);
      const yes = { allowed: true, reason: null, hint: null };
      const items = [
        {
          kind: "event",
          event: {
            eventId: 1,
            issue: it.number,
            actor: { accountId: ADA, ownerId: null },
            at: now - 3 * H,
            data: { event: "labeled", label: { name: "bug", color: "d73a4a" } },
            source: null,
          },
        },
        {
          kind: "event",
          event: {
            eventId: 2,
            issue: it.number,
            actor: { accountId: ADA, ownerId: null },
            at: now - 2.5 * H,
            data: { event: "assigned", assignee: BUILDER },
            source: null,
          },
        },
        // Mentions from other repositories: ada/notes, which the reader reads, and one they can't
        // (no such id in the readable read), which the page leaves out (cross-repo-titles).
        ...[
          { eventId: 3, repoId: 10, number: 3, title: "Notes link to parse" },
          { eventId: 4, repoId: 999, number: 9, title: "A hidden mention" },
        ].map((x) => ({
          kind: "event",
          event: {
            eventId: x.eventId,
            issue: it.number,
            actor: null,
            at: now - 2.2 * H,
            data: {
              event: "cross-referenced",
              sourceRepoId: x.repoId,
              sourceNumber: x.number,
              sourceTitle: x.title,
              sourceIsPull: false,
            },
            source: {
              repoId: x.repoId,
              number: x.number,
              title: x.title,
              isPull: false,
              state: null,
              draft: null,
              mergedAt: null,
            },
          },
        })),
        {
          kind: "comment",
          comment: {
            repoId: 7,
            commentId: 51,
            issue: it.number,
            author: { accountId: BUILDER, ownerId: ADA },
            body: "On it: an empty file is zero rows, not an error.",
            version: "1",
            authorRelation: "MEMBER",
            reactions: { total: 0, counts: NO_REACTIONS },
            createdAt: now - 2 * H,
            updatedAt: null,
          },
        },
      ];
      return json({
        issue: it,
        viewer: {
          account: ADA,
          role: "admin",
          can: {
            comment: yes,
            edit: yes,
            close: yes,
            triage: yes,
            lock: yes,
            react: yes,
          },
          reactions: [],
          // ada commented, which subscribed her (SideSubscribe says why).
          subscription: {
            number: it.number,
            subscribed: true,
            reason: "comment",
            at: now - H,
          },
        },
        timeline: {
          total: items.length,
          head: items,
          headNext: null,
          middle: null,
          tailFrom: items.length,
          tail: [],
        },
        labels: { items: [BUG, DOCS], total: 2 },
        milestones: { items: milestones, total: 1 },
        // Blocked by one open issue and one done; blocks another, closed as not planned.
        dependencies: {
          blockedBy: [
            dependency(8, "Decide what an empty row is", "open", null),
            dependency(2, "Read a file as a stream", "closed", "completed"),
          ],
          blocking: [dependency(9, "Publish 1.0", "closed", "not_planned")],
        },
        types: [
          {
            typeId: 1,
            name: "Task",
            description: "A specific piece of work",
            color: "yellow",
            isEnabled: true,
            createdAt: now,
            updatedAt: now,
          },
          {
            typeId: 2,
            name: "Bug",
            description: "An unexpected problem or behavior",
            color: "red",
            isEnabled: true,
            createdAt: now,
            updatedAt: now,
          },
        ],
      });
    }
    // The viewer's watches in atlas (the repository keeps them): src/ on main, and README.md on the
    // default branch (a file page's Watch shows it); a put answers with one made (the page doesn't
    // read it), a delete as done.
    if (request.method === "GET" && url.pathname === "/watches")
      return json({
        watches: [
          {
            accountId: 1,
            watchId: "w1",
            ref: "refs/heads/main",
            paths: ["src/**"],
            createdAt: now - 3 * H,
            updatedAt: now - 3 * H,
          },
          {
            accountId: 1,
            watchId: "w2",
            ref: null,
            paths: ["README.md"],
            createdAt: now - 2 * H,
            updatedAt: now - 2 * H,
          },
        ],
      });
    const watched = /^\/watches\/([\w.~-]+)$/.exec(url.pathname);
    if (watched !== null && request.method === "DELETE")
      return new Response(null, { status: 204 });
    if (watched !== null && request.method === "PUT")
      return json({
        watch: {
          accountId: 1,
          watchId: watched[1],
          ref: "refs/heads/main",
          paths: ["docs/"],
          createdAt: now,
          updatedAt: now,
        },
        created: true,
      });
    // An issue opened: 201 as #6.
    if (request.method === "POST" && url.pathname === "/issues")
      return json(issue(6, "opened", ADA), 201);
    // Subscribe or Unsubscribe in the sidebar: the subscription as it now stands, `manual`.
    if (
      request.method === "PUT" &&
      /^\/issues\/\d+\/subscription$/.test(url.pathname)
    ) {
      const { subscribed } = (await request.json()) as { subscribed: boolean };
      return json({
        number: Number(url.pathname.split("/")[2]),
        subscribed,
        reason: "manual",
        at: now,
      });
    }
    // A comment posted: 201 with the comment's id.
    if (
      request.method === "POST" &&
      /^\/issues\/\d+\/comments$/.test(url.pathname)
    )
      return json(
        {
          repoId: 7,
          commentId: 52,
          body: "",
          reactions: { total: 0, counts: NO_REACTIONS },
        },
        201,
      );
    if (url.pathname === "/issues") {
      // Filtered by label and assignee as repo filters them; the rest of the query is ignored here.
      const lbl = url.searchParams.get("labels");
      // A crowd: 60 issues naming 121 people, past the directory's 100 a lookup.
      if (lbl === "crowd")
        return listed(
          Array.from({ length: 60 }, (_, i) =>
            issue(100 + i, `Crowd ${i}`, 1000 + i, {
              assignees: [2000 + i, ADA],
            }),
          ),
          (i) => i.state,
          url.searchParams.get("state"),
        );
      const who = url.searchParams.get("assignee");
      const shown = issues.filter(
        (i) =>
          (lbl === null ||
            i.labels.some((l) => (l as { name: string }).name === lbl)) &&
          (who === null || i.assignees.includes(Number(who))),
      );
      // With `files`, atlas's issue files join as the issues they are, under their numbers (31…),
      // as repo's merged list has them: none carries a label or an assignee, and Ada opened them.
      const files =
        url.searchParams.get("files") === "true" &&
        lbl === null &&
        (who === null || who === "none")
          ? [...BOARD_CARDS].map(([path, card], i) => ({
              ...issue(
                31 + i,
                /title: (.*)/.exec(card.text)?.[1] ?? path,
                ADA,
                {
                  state: /state: done/.test(card.text) ? "closed" : "open",
                  at: now - (10 + i) * H,
                },
              ),
              file: {
                path,
                branch: null,
                author: null,
                // One's commit names someone other than Ada, who pushed it.
                ...(card.text.includes("title: Backslash escapes")
                  ? { claimed: "Lin Q." }
                  : {}),
                assignees: [],
                column: /state: (\S+)/.exec(card.text)?.[1] ?? null,
                truncated: false,
              },
            }))
          : [];
      return listed(
        [...shown, ...files],
        (i) => i.state,
        url.searchParams.get("state"),
      );
    }
    if (url.pathname === "/labels")
      return json({ items: [BUG, DOCS], next: null });
    if (url.pathname === "/milestones") {
      // Those of the state asked for (open by default); searched, as a Picker.
      const q = url.searchParams.get("q");
      const state = url.searchParams.get("state") ?? "open";
      if (q !== null) {
        const items = milestones.filter(
          (m) =>
            (state === "all" || m.state === state) &&
            m.title.toLowerCase().includes(q.toLowerCase()),
        );
        return json({ items, total: items.length });
      }
      return json({
        items: milestones.filter((m) => state === "all" || m.state === state),
        next: null,
      });
    }
    // A pull request opened: 201 as #8, refused as repo refuses one already open for its branches
    // (#3's agents/builder-1/csv into main) or a branch that isn't there.
    if (request.method === "POST" && url.pathname === "/pulls") {
      const b = (await request.json()) as {
        title: string;
        head: { ref: string };
        base: { ref: string };
        draft?: boolean;
      };
      const open = pulls.some(
        (x) =>
          x.issue.state === "open" &&
          x.head.ref === b.head.ref &&
          x.base.ref === b.base.ref,
      );
      if (open)
        return json(
          {
            type: "validation",
            message: `a pull request already exists for ${b.head.ref}`,
          },
          422,
        );
      if (
        ![...refs, ...topics].some((r) => r.name === `refs/heads/${b.head.ref}`)
      )
        return json(
          {
            type: "validation",
            message: `head branch ${b.head.ref} doesn't exist`,
          },
          422,
        );
      return json(
        pull(8, b.title, ADA, {
          head: b.head.ref,
          draft: b.draft === true,
          at: now,
        }),
        201,
      );
    }
    // Each listed pull with its place in its base's queue: #2 is first in main's (as /merge-queue says).
    // Asked by head and base (compare's open pull request for its branches), only those.
    if (url.pathname === "/pulls")
      return listed(
        pulls
          .filter(
            (p) =>
              (url.searchParams.get("head_ref") ?? p.head.ref) === p.head.ref &&
              (url.searchParams.get("base") ?? p.base.ref) === p.base.ref,
          )
          .map((p) => ({
            ...p,
            queue:
              p.number === 2
                ? { position: 1, state: "queued", enqueuedAt: now - H }
                : null,
          })),
        (p) => p.issue.state,
        url.searchParams.get("state"),
      );
    const one = /^\/pulls\/(\d+)$/.exec(url.pathname);
    if (one !== null && request.method === "GET") {
      const p = pulls.find((x) => x.number === Number(one[1]));
      return p === undefined
        ? json({ error: "no such pull request" }, 404)
        : json({
            ...p,
            autoMerge: null,
            // #2 is first in main's queue, its entry as /merge-queue lists it.
            ...(p.number === 2
              ? {
                  queue: { position: 1, state: "queued", enqueuedAt: now - H },
                  queueEntry: {
                    number: 2,
                    title: p.issue.title,
                    author: { accountId: ADA, ownerId: null },
                    base: "main",
                    position: 1,
                    state: "QUEUED",
                    enqueuer: { accountId: ADA, ownerId: null },
                    jump: false,
                    enqueuedAt: now - H,
                    head: oid(0xa2),
                    group: null,
                    checks: null,
                  },
                  // Only #2: see the merge box's divergence note above.
                  queueRequired: true,
                }
              : { queue: null, queueEntry: null, queueRequired: false }),
          });
    }
    // The ref log, newest first below `before` (one ref's with `ref`, branches' and tags' with `work`), as repo's GET /log pages it:
    // a full page's `next` is its last seq.
    if (request.method === "GET" && url.pathname === "/log") {
      const before = Number(url.searchParams.get("before") ?? Infinity);
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const ref = url.searchParams.get("ref");
      const work = url.searchParams.get("work") === "true";
      const items = atlasLog()
        .filter(
          (u) =>
            u.seq < before &&
            (ref === null || u.ref === ref) &&
            (!work || /^refs\/(heads|tags)\//.test(u.ref)),
        )
        .slice(0, limit);
      return json({
        items,
        next: items.length === limit ? String(items.at(-1)!.seq) : null,
      });
    }
    if (url.pathname === "/refs") {
      // The branches and tags a path starts with, whole segments only.
      const leads = url.searchParams.get("leads");
      if (leads !== null)
        return json({
          items: [...refs, ...topics].filter((r) =>
            `${leads}/`.startsWith(
              `${leads.startsWith("refs/") ? r.name : r.name.replace(/^refs\/(heads|tags)\//, "")}/`,
            ),
          ),
          next: null,
        });
      // A page of refs under the prefix, by name, as repo pages them: past `limit`, `next` names the last.
      const prefix = url.searchParams.get("prefix") ?? "";
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const all = [...refs, ...topics]
        .filter((r) => r.name.startsWith(prefix))
        .sort((a, b) => (a.name < b.name ? -1 : 1));
      const items = all.slice(0, limit);
      return json({
        items,
        next: all.length > limit ? (items.at(-1)?.name ?? null) : null,
      });
    }
    // Its releases: v0.1 published by ada with notes and one asset, and a draft v0.2 (ada may write).
    if (request.method === "GET" && url.pathname === "/releases")
      // The latest is repo's to say (make_latest): v0.1, the newest published one.
      return json({
        items: [atlasRelease02, atlasRelease01],
        next: null,
        latest: atlasRelease01.releaseId,
      });
    // A tags page's releases (releases-client releasesOfTags): published only.
    if (request.method === "GET" && url.pathname === "/releases/tags") {
      const asked = url.searchParams.getAll("tag");
      return json({
        items: [atlasRelease01, atlasRelease02]
          .filter((r) => !r.draft && asked.includes(r.tag))
          .map((r) => ({
            tag: r.tag,
            releaseId: r.releaseId,
            name: r.name,
            prerelease: r.prerelease,
          })),
      });
    }
    const byTag = /^\/releases\/tags\/(.+)$/.exec(url.pathname);
    if (request.method === "GET" && byTag !== null) {
      const r = [atlasRelease01, atlasRelease02].find(
        (x) => x.tag === decodeURIComponent(byTag[1]!),
      );
      return r === undefined
        ? json({ type: "not-found", message: "Release not found" }, 404)
        : json(r);
    }
    // A kept tip put back: #64's is builder-1's replaced tip of agents/builder-1/csv. A new ref
    // that exists is refused, as repo refuses it.
    const restore = /^\/refs\/kept\/(\d+)\/restore$/.exec(url.pathname);
    if (request.method === "POST" && restore !== null) {
      const b = (await request.json()) as { ref?: string };
      const kept = atlasLog().find(
        (u) => u.kept && u.seq === Number(restore[1]),
      );
      if (kept === undefined)
        return json({ type: "not-found", message: "not kept" }, 404);
      if (
        b.ref !== undefined &&
        [...refs, ...topics].some((r) => r.name === b.ref)
      )
        return json(
          {
            type: "validation",
            message: `${b.ref} already exists: restore to a new ref, or to ${kept.ref}`,
          },
          422,
        );
      return json({ ref: b.ref ?? kept.ref, oid: kept.old });
    }
    // One removed for good, by its seq and whole name, as repo checks both.
    const removed = /^\/refs\/kept\/(\d+)$/.exec(url.pathname);
    if (request.method === "DELETE" && removed !== null) {
      const name = url.searchParams.get("name");
      return atlasLog().some(
        (u) =>
          u.kept &&
          u.seq === Number(removed[1]) &&
          name?.endsWith(`-${removed[1]}`) === true,
      )
        ? json({ removed: 1 }, 202)
        : json({ type: "not-found", message: "not kept" }, 404);
    }
    // Its removals of a commit (removal-client): asking for oid(0xa1) starts removal 3, which is
    // ready (old-idea's kept tip and pull #1 let go, a copy of one file elsewhere); 4 has main in
    // the way; 5 is gone. Any other commit is refused as another under way.
    if (url.pathname.startsWith("/refs/kept/removals")) {
      const rest = url.pathname.slice("/refs/kept/removals".length);
      const look = (holding: string[]) => ({
        commit: oid(0xa1),
        kind: "commit",
        stored: true,
        roots: 12,
        holding,
        holding_total: holding.length,
        broken: [],
        broken_total: 0,
        files_total: 2,
        files_checked: 2,
        files_unread: 0,
        copies_total: 1,
        copies_unread: 0,
        copies: [{ id: oid(0xc1), path: "config/prod.env", root: oid(0xc2) }],
      });
      if (request.method === "POST" && rest === "") {
        const { commit } = (await request.json()) as { commit: string };
        return commit === oid(0xa1)
          ? json({ id: 3, state: "looking" }, 202)
          : json(
              {
                type: "conflict",
                message: "another removal is under way in this repository",
              },
              409,
            );
      }
      if (request.method === "POST" && rest === "/3/confirm")
        return json(
          {
            id: 3,
            state: "confirmed",
            commit: oid(0xa1),
            confirmedBy: { accountId: 101, ownerId: null },
            rounds: 0,
            letGo: 0,
          },
          202,
        );
      if (request.method === "GET" && rest === "/3")
        return json({
          id: 3,
          state: "ready",
          commit: oid(0xa1),
          look: look([]),
          count: look([oid(0xa1), oid(0x9f)]),
          letsGo: [
            {
              kind: "kept",
              seq: 40,
              ref: "refs/heads/old-idea",
              oid: oid(0xa1),
              at: Date.now() - 48 * 3_600_000,
            },
            { kind: "pull", number: 1, oid: oid(0x9f) },
          ],
        });
      if (request.method === "GET" && rest === "/4")
        return json({
          id: 4,
          state: "shown",
          commit: oid(0xa1),
          look: look([oid(0xaa)]),
          inTheWay: [{ kind: "ref", ref: "refs/heads/main", oid: oid(0xaa) }],
        });
      if (request.method === "GET" && rest === "/5")
        return json({
          id: 5,
          state: "gone",
          commit: oid(0xa1),
          letGo: 2,
          commentsCleared: 1,
          commentsUnchecked: 0,
        });
      return json({ type: "not-found", message: "no such removal" }, 404);
    }
    // Its kept tips (refs-client listKept, listDeleted): ada deleted old-idea two days ago, and
    // its tip is kept; with `ref`, that ref's kept tips. Newest first, one page.
    if (request.method === "GET" && url.pathname === "/refs/kept") {
      const asked = url.searchParams.get("ref");
      const items =
        url.searchParams.get("deleted") === "1" ||
        asked === "refs/heads/old-idea"
          ? [atlasKept()]
          : [];
      return json({ items, next: null });
    }
    // Its totals (refs-client counts), read only when a page of branches or tags is capped.
    if (url.pathname === "/refs/counts") {
      const all = [...refs, ...topics];
      return json({
        branches: all.filter((r) => r.name.startsWith("refs/heads/")).length,
        tags: all.filter((r) => r.name.startsWith("refs/tags/")).length,
      });
    }
    return json({ type: "not-found", message: "Not Found" }, 404);
  }
}

/**
 * atlas's one kept tip (repo's Refs.KeptVal): old-idea's, kept when ada deleted it two days ago.
 * Made per request: workerd's clock reads 0 at module scope.
 */
const atlasKept = () => ({
  seq: 40,
  ref: "refs/heads/old-idea",
  oid: oid(0x9e),
  peeled: null,
  at: Date.now() - 48 * 3_600_000,
  expiresAt: Date.now() + 88 * 86_400_000,
  reason: "deletion",
  by: { accountId: 101, ownerId: null },
  kind: "user",
});

/**
 * atlas's releases (repo's Releases.Val): v0.1 published with an asset, v0.2 a draft with one
 * still uploading (repo answers both only to a writer).
 */
const atlasRelease01 = {
  releaseId: 1,
  repoId: 7,
  tag: "v0.1",
  target: "main",
  name: "First cut",
  body: "Parses CSV.",
  draft: false,
  prerelease: false,
  author: { accountId: 101, ownerId: null },
  assets: [
    {
      assetId: 5,
      repoId: 7,
      releaseId: 1,
      name: "atlas.tar.gz",
      label: null,
      contentType: "application/gzip",
      bytes: 1234,
      state: "uploaded",
      uploader: { accountId: 101, ownerId: null },
      downloads: 0,
      createdAt: Date.UTC(2026, 11, 1),
      updatedAt: Date.UTC(2026, 11, 1),
    },
  ],
  createdAt: Date.UTC(2026, 11, 1),
  publishedAt: Date.UTC(2026, 11, 1),
  version: "1",
};
const atlasRelease02 = {
  ...atlasRelease01,
  releaseId: 2,
  tag: "v0.2",
  name: null,
  body: null,
  draft: true,
  assets: [
    {
      ...atlasRelease01.assets[0]!,
      assetId: 6,
      releaseId: 2,
      name: "atlas-0.2.tar.gz",
      bytes: 2048,
      state: "uploading",
    },
  ],
  createdAt: Date.UTC(2026, 11, 10),
  publishedAt: null,
};

/** An agent of the acceptance org (directory id, past AGENT_IDS): acceptance/scout. */
const SCOUT = 2 ** 40 + 2;
/** Made by scout: lookout acts with its role on atlas, and courier is shut out of it. */
const LOOKOUT = 2 ** 40 + 14;
const COURIER = 2 ** 40 + 15;
/** acceptance/triage: an org's agent whose grant allows Read, added to atlas directly with Write. */
const TRIAGE = 2 ** 40 + 16;

const LEDGER = 2 ** 40 + 5;
const teamRow = (
  accountId: number,
  login: string,
  depth: number,
  rest: Partial<Listing.Listed> = {},
): Listing.Listed => ({
  accountId,
  machine: null,
  login,
  name: login,
  createdAt: now - 90 * H,
  path: accountId.toString(16).padStart(16, "0"),
  depth,
  creatorId: 101,
  headId: 101,
  created: 0,
  revokedAt: null,
  retiredAt: null,
  goalWithheld: false,
  mayCall: false,
  run: { state: "none", since: null, session: null },
  goal: null,
  held: null,
  stop: null,
  incident: null,
  spend: null,
  choice: { model: null, effort: null, modelsAllowed: null, effortMax: null },
  status: null,
  changedAt: now - H,
  saidAt: now - 90 * H,
  readyForYou: false,
  statusWithheld: false,
  creatorLeft: false,
  ...rest,
});
/**
 * ada's agents in tree order: builder-1 on atlas#3, which she reads; helper, naming a file in a
 * repository she doesn't, which the page leaves out; below it one with a long name, whose statuses
 * she may not read; ledger-bot, which she stopped, with two below it the page doesn't hold; old-bot,
 * revoked.
 */
const TEAM: readonly Listing.Listed[] = [
  teamRow(BUILDER, "builder-1", 0, {
    created: 2,
    run: { state: "running", since: now - 3 * H, session: "s1" },
    status: {
      id: 41,
      text: "Large files stream now.",
      issue: { repo: "acceptance/atlas", repoId: 7, number: 3 },
      at: now - H,
    },
  }),
  teamRow(2 ** 40 + 4, "helper", 1, {
    creatorId: BUILDER,
    created: 1,
    status: {
      id: 39,
      text: "Reading.",
      issue: { repo: "secret/vault", repoId: 99, path: "issues/hidden.md" },
      at: now - 50 * H,
    },
  }),
  teamRow(2 ** 40 + 6, "fold-diacritics-in-lookups", 2, {
    creatorId: 2 ** 40 + 4,
    statusWithheld: true,
  }),
  teamRow(LEDGER, "ledger-bot", 1, {
    creatorId: BUILDER,
    created: 2,
    stop: { at: now - 20 * H, by: "ada", why: "the ledger moved to books" },
  }),
  teamRow(2 ** 40 + 3, "old-bot", 0, { revokedAt: now - 40 * H }),
];
const BELOW_LEDGER: readonly Listing.Listed[] = [
  teamRow(2 ** 40 + 7, "csv-reader", 2, { creatorId: LEDGER }),
  teamRow(2 ** 40 + 8, "csv-writer", 2, { creatorId: LEDGER }),
];

/**
 * ada's agents, the one that spoke last first: builder-1 on atlas#3, naming ledger-bot; ledger-bot, out
 * of budget; quiet, which ada stopped; new-hand, which has said nothing.
 */
const SPOKEN: readonly Listing.Listed[] = [
  teamRow(BUILDER, "builder-1", 0, {
    saidAt: now - H,
    // It says its goal, ada's, is met: she answers on its row.
    mayCall: true,
    held: {
      state: "says_done",
      sentence:
        "Atlas's index loads in under a second, and stays that fast as the index grows",
      setBy: 101,
      setAt: now - 30 * H,
      claim: { at: now - H, evidence: [] },
      lastCall: null,
      version: 3,
    },
    run: { state: "running", since: now - 3 * H, session: "s1" },
    status: {
      id: 41,
      text: "Large files stream now. I asked for more budget for ledger-bot. Next is acceptance/atlas#3.",
      issue: { repo: "acceptance/atlas", repoId: 7, number: 3 },
      at: now - H,
    },
  }),
  teamRow(LEDGER, "ledger-bot", 0, {
    saidAt: now - 3 * H,
    // builder-1 set its goal, and ada said "Not yet" to its first claim.
    held: {
      state: "working",
      sentence: "The March ledger balances",
      setBy: BUILDER,
      setAt: now - 20 * H,
      claim: null,
      lastCall: {
        verdict: "not_yet",
        by: 101,
        at: now - 10 * H,
        reason: "Two refunds are still missing.",
        evidence: [],
      },
      version: 2,
    },

    creatorId: BUILDER,
    incident: {
      cause: "budget",
      about: `account:${String(LEDGER)}`,
      since: now - 2 * H,
      until: null,
    },
    status: {
      id: 40,
      text: "Halfway through the March ledger.",
      issue: null,
      at: now - 3 * H,
    },
  }),
  teamRow(2 ** 40 + 6, "quiet", 0, {
    saidAt: now - 30 * H,

    stop: { at: now - 20 * H, by: "ada", why: "the ledger moved to books" },
    status: {
      id: 12,
      text: "Nothing to report.",
      issue: null,
      at: now - 30 * H,
    },
  }),
  teamRow(2 ** 40 + 7, "new-hand", 0, {
    saidAt: now - 90 * H,
    creatorId: BUILDER,
  }),
];

/** A Tenant's answers by its object's name: t1, the acceptance org; t101, ada's home. */
const TENANTS: Record<
  string,
  (
    method: string,
    url: URL,
    body: unknown,
    /** Whether the caller is builder-1 (its seal), not a person: a Tenant answers its owners only what's theirs. */
    agent: boolean,
  ) => Response | undefined
> = {
  // orchard, which nobody runs: grace is named its owner; hopper has been since the page was drawn.
  t121: (method, url) => {
    if (method !== "PUT" || !url.pathname.startsWith("/reach/owners/"))
      return undefined;
    const accountId = Number(url.pathname.split("/").at(-1));
    if (accountId === 103)
      return json(
        {
          type: "has-owner",
          message: "An owner of this organization can act",
        },
        409,
      );
    if (accountId === 120)
      return json(
        {
          type: "not-a-user",
          message: "An owner is a person whose account is live",
        },
        422,
      );
    return json({ accountId, role: "owner", state: "active" });
  },
  t1: (method, url, body, agent) => {
    // The org's agents' newest words: scout has said nothing (Home reads them as its owner, ada).
    // Every agent's is for the org's owners only, as status-ops readsAll: an agent is refused.
    if (method === "GET" && url.pathname === "/statuses/latest" && !agent)
      return json({
        agents: [
          { agentId: SCOUT, status: null, earlier: null, actedAt: null },
        ],
        next: null,
      });
    // ada owns the org; grace and the agent scout are members; hopper's invitation is pending.
    const members = [
      { accountId: 101, role: "owner", state: "active" },
      { accountId: 102, role: "member", state: "active" },
      { accountId: 103, role: "member", state: "pending" },
      { accountId: SCOUT, role: "member", state: "active" },
    ];
    // Who the viewer (ada, the owner) is to the org, for the Projects tab's New project.
    if (method === "GET" && url.pathname === "/projects/standing")
      return json({ standing: "owner" });
    // A comment box's read of an agent: ada reads atlas, and her agent isn't let in there.
    if (method === "GET" && url.pathname === "/reach/mentioned")
      return json({ reads: true, works: false, writes: true });
    if (method === "POST" && url.pathname === "/reach/members/which") {
      const ids: unknown[] =
        typeof body === "object" &&
        body !== null &&
        "ids" in body &&
        Array.isArray(body.ids)
          ? body.ids
          : [];
      const active = members.filter((m) => m.state === "active");
      // How the viewer (web asks with its own id first) stands, as the Tenant says it.
      const me = active.find((m) => m.accountId === ids[0]);
      return json({
        members: active
          .filter((m) => ids.includes(m.accountId))
          .map((m) => m.accountId),
        owners: active
          .filter((m) => m.role === "owner" && ids.includes(m.accountId))
          .map((m) => m.accountId),
        caller: me === undefined ? null : me.role,
      });
    }
    // The org's issue types: Task and Bug (Bug disabled). A create named "Task" is refused, as the
    // Tenant refuses a name it has; other writes answer as the Tenant does and change nothing.
    const issueTypes = [
      {
        typeId: 1,
        name: "Task",
        description: "A specific piece of work",
        color: "yellow",
        isEnabled: true,
        createdAt: now - 9 * H,
        updatedAt: now - 9 * H,
      },
      {
        typeId: 2,
        name: "Bug",
        description: null,
        color: "red",
        isEnabled: false,
        createdAt: now - 8 * H,
        updatedAt: now - 8 * H,
      },
    ];
    if (method === "GET" && url.pathname === "/issue-types")
      return json(issueTypes);
    if (url.pathname.startsWith("/issue-types")) {
      const saved = typeof body === "object" && body !== null ? body : {};
      const named =
        "name" in saved && typeof saved.name === "string" ? saved.name : "";
      if (method === "POST" && named.toLowerCase() === "task")
        return json(
          { type: "validation", message: "an issue type named Task exists" },
          422,
        );
      if (method === "DELETE") return new Response(null, { status: 204 });
      return json({
        typeId: method === "POST" ? 3 : Number(url.pathname.split("/")[2]),
        name: named,
        description:
          "description" in saved && typeof saved.description === "string"
            ? saved.description
            : null,
        color:
          "color" in saved && typeof saved.color === "string"
            ? saved.color
            : null,
        isEnabled: "is_enabled" in saved && saved.is_enabled === true,
        createdAt: now,
        updatedAt: now,
      });
    }
    if (method === "GET" && url.pathname === "/reach/members") {
      const after = Number(url.searchParams.get("after") ?? "0");
      const role = url.searchParams.get("role");
      const page = members.filter(
        (m) => m.accountId > after && (role === null || m.role === role),
      );
      // By login when web asks sort=login, as the Tenant's logins index orders them (scout's login
      // is acceptance/scout): one page, so no cursor.
      if (url.searchParams.get("sort") === "login")
        page.sort(
          (x, y) =>
            (x.accountId === SCOUT ? 0 : x.accountId) -
            (y.accountId === SCOUT ? 0 : y.accountId),
        );
      return json({
        members: page,
        next: null,
        cursor: null,
        total: role === "owner" ? 1 : 3,
      });
    }
    // hopper's invitation to join, from ada.
    // The Tenant's invitations, filtered by `kind` and `repoId` when asked.
    if (method === "GET" && url.pathname === "/reach/invitations")
      return json({
        invitations: [
          {
            inviteId: 7,
            kind: "org",
            repoId: null,
            inviteeId: 103,
            role: "member",
            refs: null,
            paths: null,
            invitedBy: 101,
            createdAt: now - 2 * H,
            answerable: false,
            expiresAt: now + 7 * 24 * H,
          },
          // ada's agent builder-1's, which only a person could accept; and scout's, an agent
          // ada doesn't own.
          {
            inviteId: 8,
            kind: "org",
            repoId: null,
            inviteeId: BUILDER,
            role: "member",
            refs: null,
            paths: null,
            invitedBy: 102,
            createdAt: now - H,
            answerable: true,
            expiresAt: now + 7 * 24 * H,
          },
          {
            inviteId: 9,
            kind: "org",
            repoId: null,
            inviteeId: SCOUT,
            role: "member",
            refs: null,
            paths: null,
            invitedBy: 101,
            createdAt: now - H,
            answerable: false,
            expiresAt: now + 7 * 24 * H,
          },
          // atlas's: builder-1 to write (ada answers for it), and hopper to read (not hers).
          {
            inviteId: 10,
            kind: "repo",
            repoId: 7,
            inviteeId: BUILDER,
            role: "write",
            invitedBy: 102,
            createdAt: now - 3 * H,
            answerable: true,
            expiresAt: now + 4 * 24 * H,
          },
          {
            inviteId: 11,
            kind: "repo",
            repoId: 7,
            inviteeId: 103,
            role: "read",
            invitedBy: 101,
            createdAt: now - 3 * H,
            answerable: false,
            expiresAt: now + 4 * 24 * H,
          },
        ].filter(
          (x) =>
            (url.searchParams.get("kind") === null ||
              x.kind === url.searchParams.get("kind")) &&
            (url.searchParams.get("repoId") === null ||
              String(x.repoId) === url.searchParams.get("repoId")),
        ),
        more: false,
        omitted: false,
        administers: true,
      });
    // An accepted repository invitation leaves no member behind (204).
    if (method === "POST" && url.pathname === "/reach/invitations/10/accept")
      return new Response(null, { status: 204 });
    // One that expired.
    if (method === "POST" && url.pathname === "/reach/invitations/12/accept")
      return json({ type: "expired", message: "This invitation expired" }, 410);
    // ada's own to the organization: she joins (204).
    if (method === "POST" && url.pathname === "/reach/invitations/21/accept")
      return new Response(null, { status: 204 });
    // Only a person can join an organization.
    if (method === "POST" && url.pathname === "/reach/invitations/8/accept")
      return json(
        { type: "not-a-user", message: "Only a person can be a member" },
        422,
      );
    // atlas's people, by login, as ada (an org owner) reads them: ada through the org, grace
    // through a team and the base role, builder-1 through her, and scout added directly on
    // feature branches. `affiliation=direct` keeps the direct grants and the owner (scout).
    // empty-repo is public to ada and nothing more: the Tenant refuses its list (403).
    // The org's agents' activity, kept at the org (their home): scout's, none yet.
    if (method === "GET" && url.pathname === "/views/activity")
      return json({
        events: [],
        cursor: null,
        retainedSince: Date.UTC(2026, 8, 10),
      });
    // The org's Users list: ada, its owner; grace, a member, by the base role and an admin grant
    // on atlas; and its agent scout (on its Agents list already).
    if (method === "GET" && url.pathname === "/reach/users")
      return json({
        users: [
          {
            accountId: 101,
            standing: "owner",
            all: "admin",
            repos: [],
            more: false,
          },
          {
            accountId: 102,
            standing: "member",
            all: "write",
            repos: [{ repoId: 7, role: "admin" }],
            more: false,
          },
          {
            accountId: SCOUT,
            standing: "agent",
            all: "admin",
            repos: [],
            more: false,
          },
        ],
        next: null,
      });
    if (
      method === "GET" &&
      (url.pathname === "/reach/people" ||
        url.pathname === "/reach/people/by-role")
    ) {
      if (url.searchParams.get("repoId") !== "7")
        return json(
          {
            type: "forbidden",
            message: "Must have push access to view repository collaborators.",
          },
          403,
        );
      const answer = {
        people: [
          {
            accountId: 101,
            role: "admin",
            sources: [{ kind: "org", role: "admin" }],
            refs: null,
            paths: null,
          },
          {
            accountId: BUILDER,
            role: "write",
            sources: [{ kind: "owner", role: "write" }],
            refs: null,
            paths: null,
          },
          {
            accountId: 102,
            role: "write",
            sources: [
              { kind: "team", team: "core", role: "write" },
              { kind: "org", role: "read" },
            ],
            refs: null,
            paths: null,
          },
          {
            accountId: SCOUT,
            role: "write",
            sources: [{ kind: "direct", role: "write" }],
            refs: ["refs/heads/feature/*"],
            paths: ["docs/", "AGENTS.md"],
            // A stand-in's cap, to show the line: an owner with no role here (hopper).
            limitedBy: { accountId: 103, role: null },
          },
          {
            accountId: LOOKOUT,
            role: "write",
            sources: [{ kind: "maker", maker: SCOUT, role: "write" }],
            refs: null,
            paths: null,
          },
          {
            accountId: TRIAGE,
            role: "read",
            sources: [
              { kind: "grant", role: "read" },
              { kind: "direct", role: "write" },
            ],
            teamAbove: { team: "core", role: "maintain" },
            refs: null,
            paths: null,
          },
        ]
          .map((p) => ({ limitedBy: null, ...p }))
          .filter(
            (p) =>
              url.searchParams.get("affiliation") !== "direct" ||
              p.sources.some((x) => x.kind === "direct" || x.kind === "maker"),
          ),
        shutOut: [{ accountId: COURIER, maker: SCOUT }],
        next: null,
        trimmed: false,
      };
      if (url.pathname === "/reach/people") return json(answer);
      // Members' groups: highest role first, people (ids under 2^40) before agents, all on one page.
      const asked = url.searchParams.get("role");
      const roles =
        asked === null
          ? ["admin", "maintain", "write", "triage", "read", null]
          : [asked === "none" ? null : asked];
      return json({
        groups: roles.flatMap((role) => {
          const people = answer.people
            .filter(
              (p) => (p.limitedBy?.role === null ? null : p.role) === role,
            )
            .sort((a, b) => {
              const kind =
                Number(isAgentId(a.accountId)) - Number(isAgentId(b.accountId));
              return kind !== 0 ? kind : a.accountId - b.accountId;
            });
          return people.length === 0 ? [] : [{ role, people, next: null }];
        }),
        shutOut: answer.shutOut,
        trimmed: answer.trimmed,
      });
    }
    // The org's audit log: ada accepts an invitation, gives scout Write on one branch, takes it from core.
    if (method === "GET" && url.pathname === "/audit")
      return json(auditPage(now));
    // The teams granted atlas: core, to write.
    if (method === "GET" && url.pathname === "/reach/repos/7/teams")
      return json({
        teams: [
          { teamId: 1, slug: "core", name: "Core", members: 2, role: "write" },
        ],
        next: null,
      });
    // A repository admin's direct grants and invitations; nothing is kept.
    if (/^\/reach\/access\/7\/\d+$/.test(url.pathname)) {
      if (method === "DELETE") return new Response(null, { status: 204 });
      // A PUT answers the grant as it now stands, with the limits it didn't name as they were.
      if (method === "PUT")
        return json({
          refs: null,
          paths: null,
          ...(typeof body === "object" ? body : {}),
        });
    }
    if (method === "POST" && url.pathname === "/reach/invitations")
      return json({
        inviteId: 20,
        kind: "repo",
        repoId: 7,
        inviteeId: 103,
        role: "read",
        invitedBy: 101,
        createdAt: now,
        expiresAt: now + 7 * 24 * H,
      });
    if (method === "POST" && url.pathname === "/reach/teams/which") {
      const slugs: unknown[] =
        typeof body === "object" &&
        body !== null &&
        "slugs" in body &&
        Array.isArray(body.slugs)
          ? body.slugs
          : [];
      const known = [
        { slug: "core", teamId: 1, name: "Core" },
        { slug: "reviewers", teamId: 2, name: "Reviewers" },
        // Made a moment ago by the Teams tab's New team.
        { slug: "triage", teamId: 3, name: "Triage" },
      ];
      return json({ teams: known.filter((t) => slugs.includes(t.slug)) });
    }
    const bySlug = /^\/reach\/teams\/by-slug\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && bySlug !== null) {
      const known = [
        { slug: "core", teamId: 1, name: "Core", members: 2 },
        { slug: "reviewers", teamId: 2, name: "Reviewers", members: 0 },
        { slug: "triage", teamId: 3, name: "Triage", members: 0 },
      ];
      const team = known.find((t) => t.slug === bySlug[1]);
      if (team === undefined)
        return new Response(
          JSON.stringify({ type: "not-found", message: "Not Found" }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      // ada (101) maintains core, as its members say.
      const account = url.searchParams.get("account");
      const role = team.teamId === 1 && account === "101" ? "maintainer" : null;
      return json({
        team,
        onTeam: account === null ? null : role !== null,
        role,
      });
    }
    if (method === "GET" && url.pathname === "/reach/teams/1/members")
      return json({
        accountIds: [101, 102],
        members: [
          { accountId: 101, role: "maintainer" },
          { accountId: 102, role: "member" },
        ],
        next: null,
      });
    // A team's repositories (its page's Repositories): Core writes to atlas; the others have none.
    if (
      method === "GET" &&
      /^\/reach\/team-slugs\/[^/]+\/repos$/.test(url.pathname)
    )
      return json({
        repos: url.pathname.includes("/core/")
          ? [
              {
                repoId: 7,
                name: "atlas",
                visibility: "public",
                description: null,
                defaultBranch: "main",
                createdAt: now,
                updatedAt: now,
                pushedAt: now,
                role: "write",
              },
            ]
          : [],
        next: null,
      });
    // An owner's changes, as the Tenant answers them; nothing is kept. A PUT on someone who
    // isn't a member (anyone but ada, grace and scout) invites them; an agent joins at once.
    const put = /^\/reach\/members\/(\d+)$/.exec(url.pathname)?.[1];
    if (method === "PUT" && put !== undefined) {
      const known = members.find((m) => m.accountId === Number(put));
      const agent = Number(put) >= 2 ** 40;
      if (agent && Reflect.get(Object(body), "role") === "owner")
        return json(
          {
            type: "not-a-user",
            message:
              "Only a person can own an organization: add the agent as a member",
          },
          422,
        );
      return json({
        accountId: Number(put),
        role: "member",
        state: agent || known?.state === "active" ? "active" : "pending",
      });
    }
    if (method === "POST" && url.pathname === "/reach/teams")
      return json({ teamId: 3, slug: "triage", name: "Triage", members: 0 });
    // A team member added: the role they have now.
    if (
      method === "PUT" &&
      /^\/reach\/teams\/\d+\/members\/\d+$/.test(url.pathname)
    )
      return json({ role: "member" });
    // A team renamed: as it is now.
    const renamed = /^\/reach\/teams\/(\d+)$/.exec(url.pathname)?.[1];
    if (method === "PUT" && renamed !== undefined) {
      const b = body as { slug?: unknown; name?: unknown } | null;
      return json({
        teamId: Number(renamed),
        slug: b?.slug,
        name: b?.name,
        members: 2,
      });
    }
    if (
      (method === "PUT" || method === "DELETE") &&
      /^\/reach\/(base|members\/\d+|invitations\/\d+|teams\/\d+(\/(members|grants)\/\d+)?)$/.test(
        url.pathname,
      )
    )
      return new Response(null, { status: 204 });
    if (method === "GET" && url.pathname === "/reach/teams")
      return json({
        teams: [
          { teamId: 1, slug: "core", name: "Core", members: 2 },
          { teamId: 2, slug: "reviewers", name: "Reviewers", members: 1 },
        ],
        next: null,
        total: 2,
      });
    if (method === "GET" && url.pathname === "/")
      return json({ tenantId: 1, kind: "Organization", base: "read" });
    if (method === "GET" && url.pathname === "/directory/repos") {
      // One page: any cursor is one this Tenant never gave.
      if (
        url.searchParams.get("ownerId") !== "1" ||
        (url.searchParams.get("cursor") ?? "") !== ""
      )
        return json({ type: "contract", message: "cursor" }, 400);
      return json({
        repos: [
          atlasEntry,
          {
            ...atlasEntry,
            repoId: 8,
            name: "empty-repo",
            description: null,
            visibility: "public",
            pushedAt: null,
          },
        ],
        next: null,
        count: { n: 2, of: "all" },
      });
    }
    return undefined;
  },
  // grace's Tenant: her public notes, to anyone.
  // lab (120), the organization ada creates on /organizations/new: its base role, set once made.
  // An admin base it refuses, so the page's made-but-left-at-Read path has an answer to show.
  t120: (method, url, body) => {
    if (method !== "PUT" || url.pathname !== "/reach/base") return undefined;
    return JSON.stringify(body) === JSON.stringify({ base: "admin" })
      ? json(
          { type: "forbidden", message: "Not an owner of this organization" },
          403,
        )
      : new Response(null, { status: 204 });
  },
  t102: (method, url) => {
    if (method === "GET" && url.pathname === "/directory/repos")
      return json({
        repos: [notesOfGrace],
        next: null,
        count: { n: 1, of: "all" },
      });
    // grace's repositories, as her home lists them (Tenant.agentRepos takes a person): her notes.
    if (
      method === "GET" &&
      url.pathname === "/views/repos" &&
      url.searchParams.get("accountId") === "102"
    )
      return json({
        repos: [
          {
            repoId: notesOfGrace.repoId,
            tenantId: 102,
            role: "admin",
            effective: true,
          },
        ],
        next: null,
      });
    return undefined;
  },
  t101: (method, url, _body, agent) => {
    // Her agents as they started one another (/agents/tree), or those below one.
    if (
      method === "GET" &&
      url.pathname === "/agents/listing" &&
      url.searchParams.get("creator") === null
    )
      return json({
        // Or by when each last spoke (/agents), with what stopped one of them.
        agents:
          url.searchParams.get("sort") === "status"
            ? SPOKEN
            : url.searchParams.get("below") === String(LEDGER)
              ? BELOW_LEDGER
              : TEAM,
        next: null,
        total: null,
      } satisfies Listing.Page);
    if (method === "GET" && url.pathname === "/agents/incidents")
      return json({
        incidents: [
          // What would put a stop right, not the agent that stopped: ada funds ledger-bot, and
          // builder-1 funds another of hers, so her agents out of budget come as two.
          {
            cause: "budget",
            about: `account:${String(ADA)}`,
            since: now - 2 * H,
            until: null,
            agents: 1,
            login: "ada",
          },
          {
            cause: "budget",
            about: `account:${String(BUILDER)}`,
            since: now - 3 * H,
            until: null,
            agents: 1,
            login: "ada/builder-1",
          },
        ],
        total: { incidents: 2, agents: 2 },
        filling: false,
      } satisfies Listing.Incidents);
    // ada's agents' counts and latest acts: builder-1 in 2 repositories, active an hour ago; of
    // them, her notes (which it writes) are hers, named, with more past the first.
    if (method === "GET" && url.pathname === "/feed/agents")
      return json({
        agents: [
          {
            agentId: BUILDER,
            events: 12,
            lastAt: now - H,
            lastPushAt: now - 2 * H,
            repos: 2,
            shared: [{ repoId: 10, name: "ada/notes", role: "writer" }],
            sharedMore: true,
            now: null,
          },
        ],
      });
    if (method === "GET" && url.pathname === "/views/sources")
      return json({
        sources: [{ sourceId: 1, sig: null, epoch: 0, role: "owner" }],
      });
    // ada is invited to acceptance, as an owner, by grace.
    if (method === "GET" && url.pathname === "/views/invitations")
      return json({
        invitations: [
          {
            inviteId: 21,
            tenantId: 1,
            kind: "org",
            repoId: null,
            inviteeId: ADA,
            invitedBy: 102,
            role: "owner",
            refs: null,
            paths: null,
            createdAt: now - 2 * H,
            expiresAt: now + 100 * H,
          },
        ],
        cursor: null,
      });
    // ada's agents' newest words (Home, Standing): builder-1 has said nothing yet.
    // Every agent's words are ada's alone (status-ops readsAll): her agent asking is refused.
    if (
      method === "GET" &&
      url.pathname === "/statuses/latest" &&
      url.searchParams.get("creatorId") === null &&
      !agent
    )
      return json({
        agents: [
          { agentId: BUILDER, status: null, earlier: null, actedAt: null },
        ],
        next: null,
      });
    // builder-1's repositories, at ada's (its home): her notes, which it writes, and atlas, where
    // the acceptance org granted it read (its role there as granted).
    // ada's own: her notes, which she administers.
    if (
      method === "GET" &&
      url.pathname === "/views/repos" &&
      url.searchParams.get("accountId") === "101"
    )
      return json({
        repos: [{ repoId: 10, tenantId: 101, role: "admin", effective: true }],
        next: null,
      });
    // The agents builder-1 made, whoever spoke last first: ledger-bot, at work, on atlas#3; helper,
    // which ada stopped, its last words withheld.
    if (
      method === "GET" &&
      url.pathname === "/agents/listing" &&
      url.searchParams.get("sort") === "status" &&
      url.searchParams.get("creator") !== null
    ) {
      const mine = url.searchParams.get("creator") === String(BUILDER);
      const at = Date.now() - 3_600_000;
      const page: Listing.Page = {
        agents: !mine
          ? []
          : [
              started(BUILDER + 4, "ledger-bot", at, {
                run: { state: "running", since: at, session: "s9" },
                spend: {
                  spent: 4_500_000,
                  budget: 20_000_000,
                  allotted: 0,
                  exhaustedAt: null,
                },
                status: {
                  id: 90,
                  text: "Adding up the month for #3",
                  issue: { repo: "acceptance/atlas", repoId: 7, number: 3 },
                  at,
                },
              }),
              started(BUILDER + 3, "helper", at - 3_600_000, {
                stop: { at, by: "ada", why: "" },
                statusWithheld: true,
              }),
            ],
        next: null,
        total: mine ? 2 : 0,
      };
      return json(page);
    }
    // builder-1's stream, at its home, read whole by ada, who answers for it (program#379, #384):
    // newest first, a note it hasn't heard, its answer to an earlier one it heard; a status on
    // atlas#3; back at work after waiting on its limit; an
    // older status; and, on Dec 9, s1 renewed into s2, the session its card shows running.
    // ada's conversation with builder-1 (with=101): its message, her reply after it, and an older
    // reply from before it, which the message's page leaves out.
    if (
      method === "GET" &&
      url.pathname === "/timeline" &&
      url.searchParams.get("accountId") === String(BUILDER) &&
      url.searchParams.get("with") === "101"
    ) {
      const one = (
        id: string,
        hoursAgo: number,
        fromAda: boolean,
        text: string,
      ) => ({
        id,
        at: now - hoursAgo * H,
        agentId: BUILDER,
        kind: "message",
        direction: fromAda ? "received" : "sent",
        fromId: fromAda ? 101 : BUILDER,
        fromKind: fromAda ? "user" : "agent",
        toId: fromAda ? BUILDER : 101,
        toKind: fromAda ? "agent" : "user",
        text,
        session: "s2",
        steering: fromAda,
        heard: null,
      });
      return json({
        events: [
          one("r2", 2, true, "Thanks, I'll review it this afternoon."),
          one("m45", 3, false, "The parser fix is up for review"),
          one("r1", 5, true, "Start on the parser when you can."),
        ],
        next: null,
        retainedSince: 0,
        unheard: null,
        latest: null,
        made: [],
      });
    }
    if (
      method === "GET" &&
      url.pathname === "/timeline" &&
      url.searchParams.get("accountId") === String(BUILDER) &&
      url.searchParams.get("with") === null
    ) {
      const at = Date.now() - 3_600_000;
      const message = (
        id: string,
        mins: number,
        received: boolean,
        text: string,
        heard: boolean,
      ) => ({
        id,
        at: at + mins * 60_000,
        agentId: BUILDER,
        kind: "message",
        direction: received ? "received" : "sent",
        fromId: received ? 101 : BUILDER,
        fromKind: received ? "user" : "agent",
        toId: received ? BUILDER : 101,
        toKind: received ? "agent" : "user",
        text,
        session: "s2",
        // The person's older note came through a program of theirs (githost#112).
        via: id === "m1" ? "agent-programs" : null,
        steering: received,
        heard:
          received && heard
            ? { at: at + (mins + 1) * 60_000, session: "s2" }
            : null,
      });
      const status = (
        id: string,
        mins: number,
        text: string,
        issue: { repoId: number; number: number } | null,
      ) => ({
        id,
        at: at + mins * 60_000,
        agentId: BUILDER,
        kind: "status",
        status: {
          id: Number(id.slice(2)),
          at: at + mins * 60_000,
          agentId: BUILDER,
          text,
          issue,
          session: "s2",
          removed: null,
          sessionNow: null,
          agentNow: null,
        },
      });
      // When ada renewed s1 into s2, as auth's fixture has it.
      const RENEWED = Date.UTC(2026, 11, 9, 9, 0, 0);
      const moment = (
        id: string,
        mins: number,
        session: string,
        moment: string,
        why: string | null,
        until: number | null,
        detail: string | null,
      ) => ({
        id,
        at: at + mins * 60_000,
        agentId: BUILDER,
        kind: "session",
        session,
        moment,
        why,
        until,
        detail,
        by: null,
      });
      // Its newest status: where it stands now, the "On" card's, and in the page too.
      const newest = status(
        "st2",
        15,
        "Making a note\u2019s link open the file it names, at its line",
        { repoId: 7, number: 3 },
      );
      return json({
        latest: newest.status,
        made: [],
        events: [
          message(
            "m3",
            40,
            true,
            "Leave the reload retries for tomorrow.",
            false,
          ),
          message("m2", 30, false, "The index loads in 4 s now.", false),
          message("m1", 20, true, "Is the index still slow to load?", true),
          newest,
          moment("se3", 12, "s2", "resumed", null, null, null),
          moment(
            "se2",
            11,
            "s2",
            "waiting",
            "limit",
            at + 11 * 60_000 + 3_600_000,
            null,
          ),
          status("st1", 10, "Making the index load faster", null),
          // s1 renewed into s2, the session running now, on auth's clock (mock/auth-worker.ts).
          moment(
            "se1",
            (RENEWED - at) / 60_000,
            "s1",
            "ended",
            "renewed",
            null,
            null,
          ),
          moment(
            "se0",
            (RENEWED - at) / 60_000,
            "s2",
            "started",
            null,
            null,
            null,
          ),
        ],
        next: null,
        retainedSince: 0,
        unheard: 1,
      });
    }
    // The keys builder-1 was given: one in atlas, from ada, used an hour ago.
    if (
      method === "GET" &&
      url.pathname === `/reach/agent-keys/${String(BUILDER)}/uses`
    )
      return json({
        repos: [
          {
            repoId: 7,
            fullName: "acceptance/atlas",
            mayTakeAway: true,
            keys: [
              {
                key: "r7.2",
                number: 2,
                name: "TILE_CDN_TOKEN",
                hosts: ["tiles.example.com"],
                givenBy: 101,
                givenByLogin: "ada",
                givenAt: Date.now() - 86_400_000,
                until: null,
                lastUsedAt: Date.now() - 3_600_000,
              },
            ],
          },
        ],
        next: null,
      });
    // What stopping builder-1 put down, at its home: a pull request in atlas, one in a repository
    // nobody here can name, and a CI run (only asked while it's stopped).
    if (method === "GET" && url.pathname === `/stops/${String(BUILDER)}`)
      return json({
        done: false,
        merging: 2,
        pulls: [
          { repoId: 7, number: 3, title: "Fold diacritics in lookups" },
          { repoId: 99_999, number: 8, title: "A title nobody here reads" },
        ],
        running: 1,
        runs: [{ repoId: 7, runId: 23, name: "ship" }],
      });
    if (method === "GET" && url.pathname === "/views/repos")
      return url.searchParams.get("accountId") !== String(BUILDER)
        ? json({ type: "not-found", message: "No such agent here" }, 404)
        : json({
            repos: [
              { repoId: 7, tenantId: 1, role: "read", effective: false },
              { repoId: 10, tenantId: 101, role: "write", effective: true },
            ],
            next: null,
          });
    // builder-1's activity, kept at ada's (its home): its push to atlas, wherever atlas's feed has
    // it; the feed keeps 90 days.
    if (method === "GET" && url.pathname === "/views/activity")
      return json({
        events: feedEvents
          .filter(
            (e) => String(e.actorId) === url.searchParams.get("accountId"),
          )
          .map((e) => ({ ...e, tenantId: 1 })),
        cursor: null,
        retainedSince: Date.UTC(2026, 8, 10),
      });
    // ada's Users list: ada herself and her agent builder-1 (rows elsewhere), grace with a grant
    // on her notes and more beyond, and acceptance's agent scout reading them. After `103.hopper`,
    // a short page with more to follow, as a window of logins may answer; a cursor of that shape
    // it didn't give is refused (400).
    if (method === "GET" && url.pathname === "/reach/users") {
      const after = url.searchParams.get("after");
      if (after === "103.hopper") return json({ users: [], next: "999.zz" });
      if (after === "999.zz") return json({ users: [], next: null });
      // More repositories than one directory read names: 21 rows of 5 each, none it has.
      if (after === "300.overflow")
        return json({
          users: Array.from({ length: 21 }, (_, i) => ({
            accountId: 102,
            standing: null,
            all: null,
            repos: Array.from({ length: 5 }, (_, j) => ({
              repoId: 1000 + i * 5 + j,
              role: "read",
            })),
            more: false,
          })),
          next: null,
        });
      if (after !== null)
        return json({ type: "invalid", message: "after: not a cursor" }, 400);
      return json({
        users: [
          {
            accountId: 101,
            standing: "person",
            all: "admin",
            repos: [],
            more: false,
          },
          {
            accountId: BUILDER,
            standing: "agent",
            all: "admin",
            repos: [],
            more: false,
          },
          {
            accountId: 102,
            standing: null,
            all: null,
            repos: [{ repoId: 10, role: "write" }],
            more: true,
          },
          {
            accountId: SCOUT,
            standing: null,
            all: null,
            repos: [{ repoId: 10, role: "read" }],
            more: false,
          },
        ],
        next: null,
      });
    }
    return undefined;
  },
};

/**
 * The reads a test has made fail (failRead in ui.test.ts): `<tenant> <METHOD> <path>` to the status
 * it answers, until the test puts it back. For what a page says when a read it depends on is refused
 * or fails, rather than showing it as empty (githost#135). Shared by every Tenant this Worker holds.
 */
const FAILING = new Map<string, number>();

/**
 * A Tenant (TENANTS, by the name it's addressed by). A caller with no seal is refused, as a
 * Tenant refuses a stranger its membership.
 */
/**
 * `GET /agents/home?at=`: what stopped an owner's agents and what they spent (Home's totals). The org
 * has two agents on scout's spent budget; ada's own spent three times what they usually do today.
 */
function agentsHome(url: URL, org: boolean): Response {
  const at = (url.searchParams.get("at") ?? "").split(",").map(Number);
  const days = at
    .slice(1)
    .map((_, i, all) => (i === all.length - 1 ? 6_300_000 : 2_000_000));
  return json({
    incidents: {
      incidents: org
        ? [
            {
              cause: "budget",
              about: `account:${String(SCOUT)}`,
              since: Date.now() - 3 * 3_600_000,
              until: null,
              agents: 2,
              login: "acceptance/scout",
            },
          ]
        : [],
      total: org ? { incidents: 1, agents: 2 } : { incidents: 0, agents: 0 },
      filling: false,
    },
    spend: {
      days: org ? days.map(() => 0) : days,
      lastHour: 0,
      left: org ? 0 : 12_500_000,
      unlimited: 0,
      since: Date.now() - 20 * 86_400_000,
      leads: [],
      filling: false,
    },
  });
}

export class TenantDomain {
  readonly name: string;
  constructor(state: { id: { name?: string } }) {
    this.name = state.id.name ?? "";
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // The test's switch: {method, path, status}, a status of null putting the read back.
    if (url.pathname === "/__fail" && request.method === "PUT") {
      const b: unknown = await request.json();
      const { method, path, status } = b as {
        method: string;
        path: string;
        status: number | null;
      };
      const key = `${this.name} ${method} ${path}`;
      if (status === null) FAILING.delete(key);
      else FAILING.set(key, status);
      return new Response(null, { status: 204 });
    }
    const failing = FAILING.get(
      `${this.name} ${request.method} ${url.pathname}`,
    );
    if (failing !== undefined)
      return json(
        {
          type:
            failing === 403
              ? "forbidden"
              : failing === 404
                ? "not-found"
                : "unavailable",
          message: "Failing, as the test asked",
        },
        failing,
      );
    if (
      request.method === "GET" &&
      url.pathname === "/agents/home" &&
      request.headers.get("authorization") !== null &&
      (this.name === "t1" || this.name === "t101")
    )
      return agentsHome(url, this.name === "t1");
    // A stranger lists an owner's public repositories, and nothing else.
    if (request.headers.get("authorization") === null) {
      if (this.name === "t102" && url.pathname === "/directory/repos")
        return json({
          repos: [notesOfGrace],
          next: null,
          count: { n: 1, of: "public" },
        });
      if (this.name === "t1" && url.pathname === "/directory/repos")
        return json({
          repos: [
            {
              ...atlasEntry,
              repoId: 8,
              name: "empty-repo",
              description: null,
              visibility: "public",
              pushedAt: null,
            },
          ],
          next: null,
          count: { n: 1, of: "public" },
        });
      // hopper's only repository is private: a stranger lists none, as her Tenant answers.
      if (this.name === "t103" && url.pathname === "/directory/repos")
        return json({ repos: [], next: null, count: { n: 0, of: "public" } });
      return json({ type: "not-found", message: "Not Found" }, 404);
    }
    const body: unknown =
      request.method === "POST" || request.method === "PUT"
        ? await request.json().catch(() => null)
        : null;
    const agent =
      request.headers.get("authorization") === "Bearer v2.seal.builder-1";
    const answer = TENANTS[this.name]?.(request.method, url, body, agent);
    return answer ?? json({ type: "not-found", message: "Not Found" }, 404);
  }
}
/**
 * The viewer's Inbox (ada, 101), as the notification pages read it: an issue and a pull in atlas,
 * a message from grace (102) and an account notice. Marks, reads, done and mutes answer as the
 * Inbox does and change nothing. The unread count stays unanswered (no dot in the header).
 */
const thread = (
  threadId: number,
  t: {
    repo: boolean;
    subject: Record<string, unknown>;
    reason: string;
    unread: boolean;
    ago: number;
    actor: number | null;
    text?: string;
  },
) => ({
  threadId,
  repo: t.repo ? { repoId: 7, tenantId: 1, visibility: "private" } : null,
  subject: t.subject,
  reason: t.reason,
  unread: t.unread,
  updatedAt: now - t.ago * H,
  lastReadAt: t.unread ? null : now - t.ago * H,
  actor:
    t.actor === null
      ? null
      : { accountId: t.actor, kind: "User", ownerId: null },
  relation: null,
  role: null,
  retiredMentionId: null,
  watch: null,
  reach: null,
  change: null,
  text: t.text ?? null,
});
/**
 * Threads that open but aren't listed, so the lists' tests stay as they are: a message from ada's
 * builder-1, three hours ago, which she answered (its timeline has her reply, githost/program#185).
 */
const unlisted = [
  {
    ...thread(45, {
      repo: false,
      subject: {
        type: "Message",
        id: "m45",
        title: "The parser fix is up for review",
        url: "/agents/ada/builder-1",
      },
      reason: "message",
      unread: false,
      ago: 3,
      actor: BUILDER,
      text: "The parser fix is up for review\nIt keeps quoted commas whole.",
    }),
    actor: { accountId: BUILDER, kind: "Bot", ownerId: 101 },
  },
];
const threads = [
  thread(41, {
    repo: true,
    subject: {
      type: "PullRequest",
      number: 3,
      title: "Quote-aware CSV parsing",
      url: "/repos/7/pulls/3",
    },
    reason: "review_requested",
    unread: true,
    ago: 1,
    actor: 102,
  }),
  thread(42, {
    repo: false,
    subject: {
      type: "Message",
      id: "m1",
      title: "Can you look at the parser?",
      url: "/grace",
    },
    reason: "manual",
    unread: true,
    ago: 2,
    actor: 102,
    text: "Can you look at the parser?\nQuoted fields with commas split in two.",
  }),
  thread(43, {
    repo: true,
    subject: {
      type: "Issue",
      number: 5,
      title: "Empty input crashes parse()",
      url: "/repos/7/issues/5",
    },
    reason: "comment",
    unread: false,
    ago: 5,
    actor: 102,
  }),
  thread(44, {
    repo: false,
    subject: {
      type: "AccountNotice",
      title: "You've used 80% of your plan's storage",
      url: "/settings/billing",
    },
    reason: "account",
    unread: false,
    ago: 30,
    actor: null,
  }),
];

export class InboxDomain {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "GET" && path === "/threads") {
      const all = url.searchParams.get("all") === "true";
      const repoId = url.searchParams.get("repoId");
      const participating = url.searchParams.get("participating") === "true";
      const ready = url.searchParams.get("ready") === "true";
      return json({
        threads: threads.filter(
          (t) =>
            (all || t.unread) &&
            (repoId === null || t.repo?.repoId === Number(repoId)) &&
            (!participating || t.repo !== null) &&
            (!ready ||
              t.reason === "review_requested" ||
              t.reason === "mention"),
        ),
        next: null,
      });
    }
    const one = /^\/threads\/(\d+)$/.exec(path)?.[1];
    if (request.method === "GET" && one !== undefined) {
      const t = [...threads, ...unlisted].find(
        (x) => x.threadId === Number(one),
      );
      return t === undefined
        ? json({ type: "not-found", message: "Not Found" }, 404)
        : json(t);
    }
    if (/^\/mutes\/thread\/\d+$/.test(path))
      return json({
        kind: "thread",
        key: path.split("/")[3],
        label: "",
        createdAt: now,
        until: null,
      });
    if (path.startsWith("/marks/")) return json({ previous: null });
    // The viewer's watches, by watch id: atlas's src/ on main, its whole on no branch, and one in a
    // repository the directory no longer has (left out of the page).
    if (request.method === "GET" && path === "/watches")
      return json({
        watches: [
          {
            watchId: "w1",
            repoId: 7,
            ref: "refs/heads/main",
            paths: ["src/**"],
            createdAt: now - 3 * H,
            updatedAt: now - 3 * H,
            lastRangAt: now - H,
          },
          {
            watchId: "w2",
            repoId: 7,
            ref: null,
            paths: ["**"],
            createdAt: now - 2 * H,
            updatedAt: now - 2 * H,
            lastRangAt: null,
          },
          {
            watchId: "w3",
            repoId: 999,
            ref: null,
            paths: ["**"],
            createdAt: now - H,
            updatedAt: now - H,
            lastRangAt: null,
          },
        ],
        next: null,
      });
    if (request.method === "DELETE" && /^\/watches\/[\w.~-]+$/.test(path))
      return new Response(null, { status: 204 });
    // ada's one push device, with quiet hours; a change, test or removal answers as the Inbox
    // does and keeps nothing.
    const device = {
      deviceId: "d1",
      name: "Pixel 8",
      channel: "webpush",
      pushService: "Google",
      quiet: { start: 22 * 60, end: 7 * 60, zone: "Europe/Berlin" },
      createdAt: now - 48 * H,
      lastUsedAt: now - H,
    };
    if (request.method === "GET" && path === "/devices")
      return json({ devices: [device] });
    if (request.method === "PATCH" && path === "/devices/d1")
      return json({ ...device, name: "Work phone" });
    if (request.method === "DELETE" && path === "/devices/d1")
      return new Response(null, { status: 204 });
    if (request.method === "POST" && path === "/devices/d1/test")
      return json({ result: "sent" });
    // What ada muted: a thread and a subject in atlas, and the whole of atlas.
    if (request.method === "GET" && path === "/mutes")
      return json({
        mutes: [
          {
            kind: "thread",
            key: "41",
            target: "7|Issue|12",
            label: "Flaky checkout test",
            repoId: 7,
            until: null,
            createdAt: now - H,
          },
          {
            kind: "subject",
            key: "7|PullRequest|3",
            target: "7|PullRequest|3",
            label: "Add a cache",
            repoId: 7,
            until: null,
            createdAt: now - 2 * H,
          },
          {
            kind: "repo",
            key: "7",
            target: "7",
            label: "acceptance/atlas",
            repoId: 7,
            until: null,
            createdAt: now - 3 * H,
          },
        ],
        next: null,
      });
    if (
      request.method === "DELETE" &&
      /^\/mutes\/(repo|thread|subject)\/[^/]+$/.test(path)
    )
      return new Response(null, { status: 204 });
    // The decisions asked of ada: a decision file's card, which the Inbox may still hold and Home
    // doesn't show, and a merge, a review and a run the Decisions aspect holds for her.
    if (request.method === "GET" && path === "/decisions")
      return json({
        decisions: [
          {
            repoId: 7,
            path: "decisions/csv-dialect.md",
            v: 2,
            open: true,
            askedAt: now - 5 * 60 * 60 * 1000,
            card: {
              kind: "file",
              title: "Which CSV dialect do we parse?",
              project: "parser",
              options: ["RFC 4180", "Excel"],
              recommend: "RFC 4180",
              askedBy: { accountId: null, name: "Grace Hopper" },
              updatedAt: now - 4 * 60 * 60 * 1000,
            },
          },
          {
            repoId: 7,
            path: "decision/41",
            v: 1,
            open: true,
            askedAt: now - 60 * 60 * 1000,
            card: {
              kind: "merge",
              title: "Merge Parse quoted fields",
              question: "Merge it into main?",
              subject: { kind: "pull", number: 3 },
              askedBy: { accountId: 2 ** 40 + 1, name: null },
              handedBy: null,
              updatedAt: now - 60 * 60 * 1000,
            },
          },
          {
            repoId: 7,
            path: "decision/42",
            v: 1,
            open: true,
            askedAt: now - 50 * 60 * 1000,
            card: {
              kind: "review",
              title: "Review Stream large files",
              question: "Does it stream?",
              subject: { kind: "pull", number: 4 },
              askedBy: { accountId: 2 ** 40 + 1, name: null },
              handedBy: null,
              updatedAt: now - 50 * 60 * 1000,
            },
          },
          {
            repoId: 7,
            path: "decision/43",
            v: 1,
            open: true,
            askedAt: now - 40 * 60 * 1000,
            card: {
              kind: "run",
              title: "Approve the CI run on stream",
              question: "Run it?",
              subject: { kind: "run", number: 11 },
              askedBy: { accountId: 101, name: null },
              handedBy: null,
              updatedAt: now - 40 * 60 * 1000,
            },
          },
          // Asked in hopper's diary, which ada no longer reads: the Inbox still holds it.
          {
            repoId: 9,
            path: "decision/44",
            v: 1,
            open: true,
            askedAt: now - 30 * 60 * 1000,
            card: {
              kind: "review",
              title: "Diary: the secret plan",
              question: "Does it read?",
              subject: { kind: "pull", number: 1 },
              askedBy: { accountId: 101, name: null },
              handedBy: null,
              updatedAt: now - 30 * 60 * 1000,
            },
          },
        ],
        total: 5,
      });
    if (path === "/messages") return json({ messageId: "m2" });
    if (
      request.method === "POST" &&
      (path === "/threads/read" || /^\/threads\/\d+\/(read|done)$/.test(path))
    )
      return json({});
    return json({ type: "not-found", message: "Not Found" }, 404);
  }
}
/** A Project (repo's ProjectDomain, 842e0f706): none here, so every read answers 404. */
/** The secrets every level has: DEPLOY_TOKEN, held back to one host, and NPM_TOKEN in the environment. */
const secretsKept = [
  { name: "DEPLOY_TOKEN", place: { hosts: ["api.cloudflare.com"] } },
  { name: "NPM_TOKEN", place: null },
].map((x, i) => ({
  createdAt: now - 9 * H,
  updatedAt: now - (i + 1) * H,
  updatedBy: 101,
  version: 1,
  visibility: "selected",
  selectedCount: 1,
  agents: i === 0 ? "selected" : "all",
  selectedAgentsCount: i === 0 ? 1 : 0,
  ...x,
}));
/** A level's secrets, at `path` past its own prefix: `/public-key`, `/secrets[/NAME[/repositories|/agents]]`. */
function secretsAnswer(method: string, path: string): Response {
  const [, at, name, rest] = path.split("/");
  if (at === "public-key")
    return json({
      keyId: "1",
      key: "L6x5Zh8bH3kq0mF7uQWJx2nV4yT9cRgPdEoKsA1iBlU=",
    });
  if (name === undefined)
    return json({ totalCount: secretsKept.length, secrets: secretsKept });
  if (method === "PUT") return json({ created: true, secret: secretsKept[1] });
  if (method === "DELETE") return new Response(null, { status: 204 });
  const secret = secretsKept.find((x) => x.name === name);
  if (secret === undefined)
    return json({ type: "not-found", message: "Not Found" }, 404);
  if (rest === "repositories") return json({ totalCount: 1, repoIds: [7] });
  if (rest === "agents")
    return json({ totalCount: 1, agentIds: [2 ** 40 + 1] });
  return json(secret);
}

/** The keys object of a person or an organization, for a caller auth gave a claim. */
export class KeysDomain {
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("authorization") !== "Bearer codespaces-claim")
      return json({ type: "claims-invalid", message: "no claim" }, 403);
    return secretsAnswer(
      request.method,
      new URL(request.url).pathname.slice("/codespaces".length),
    );
  }
}

export class ProjectDomain {
  async fetch(): Promise<Response> {
    return json({ type: "not-found", message: "Not Found" }, 404);
  }
}
/**
 * A runner's queue: r1 is ada's laptop, r2 the acceptance org's rack. Its view: when it last
 * reported, its free disk, scout's running session, its folder and two jobs, the older failed.
 */
export class RunnerQueueDomain {
  readonly name: string;
  constructor(state: { id: { name?: string } }) {
    this.name = state.id.name ?? "";
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get("authorization") === null)
      return json({ type: "not-found", message: "Not Found" }, 404);
    const own =
      this.name === "rr1"
        ? { runnerId: "r1", ownerId: 101, ownerType: "User", name: "laptop" }
        : this.name === "rr2"
          ? {
              runnerId: "r2",
              ownerId: 1,
              ownerType: "Organization",
              name: "rack",
            }
          : null;
    const key = `${request.method} ${url.pathname}`;
    // A runner registered here (desk, r9) gets its queue constructed, as repo's POST / does.
    if (key === "POST /" && this.name === "rr9") {
      const def = (await request.json()) as Record<string, unknown>;
      if (def.runnerId !== "r9" || def.ownerType !== "User")
        return json({ type: "validation", message: "bad def" }, 422);
      return json(
        {
          ...def,
          createdAt: now,
          revokedAt: null,
          seenAt: null,
          diskFree: null,
        },
        201,
      );
    }
    // The owner sizes its queue and revokes it (a removed runner takes nothing more).
    if (own !== null && key === "PUT /capacity") {
      const b = (await request.json()) as { capacity: number };
      return json({
        ...own,
        kind: "local",
        capacity: b.capacity,
        createdAt: now - 900 * H,
        revokedAt: null,
        seenAt: now - H,
        diskFree: 120e9,
      });
    }
    if (own !== null && key === "POST /revoke")
      return new Response(null, { status: 204 });
    if (own === null || key !== "GET /")
      return json({ type: "not-found", message: "Not Found" }, 404);
    return json({
      runner: {
        ...own,
        kind: "local",
        capacity: 4,
        createdAt: now - 900 * H,
        revokedAt: null,
        seenAt: now - H,
        diskFree: 120e9,
        conditions: [],
      },
      sessions: [
        {
          id: "s1",
          agentId: SCOUT,
          state: "running",
          nativeId: null,
          since: now - 2 * H,
          why: null,
        },
      ],
      folders: [{ agent: "acceptance/scout", bytes: 3 * 2 ** 20, at: now - H }],
      jobs: [
        {
          id: "j2",
          kind: "start",
          agentId: SCOUT,
          session: "s1",
          state: "done",
          tries: 1,
          createdAt: now - 2 * H,
          doneAt: now - 2 * H,
          result: { ok: true },
        },
        {
          id: "j1",
          kind: "start",
          agentId: SCOUT,
          session: "s0",
          state: "done",
          tries: 2,
          createdAt: now - 5 * H,
          doneAt: now - 5 * H,
          result: { ok: false, error: "claude: not logged in on this machine" },
        },
        {
          id: "j0",
          kind: "stop",
          agentId: BUILDER,
          session: "s9",
          state: "done",
          tries: 1,
          createdAt: now - 6 * H,
          doneAt: now - 6 * H,
          result: {
            ok: true,
            kept: [
              {
                repo: "atlas",
                repository: "acceptance/atlas",
                result: "failed",
                notes: ["githost refused the push: too large"],
              },
            ],
          },
        },
      ],
      openJobs: 0,
      jobsPrunedBefore: null,
    });
  }
}

/** A page of the org's audit log as its Tenant answers it, newest first. */
function auditPage(now: number): Audit.Page {
  const atlas = { kind: "repository", id: 7 } as const;
  const read = { role: "read", refs: null, paths: null };
  const entry = (
    seq: number,
    act: string,
    def: Pick<Audit.Entry, "what" | "who" | "on" | "before" | "after">,
  ): Audit.Listed => ({
    seq,
    origin: null,
    names: [
      { id: 101, name: "ada" },
      { id: 103, name: "hopper" },
      { id: SCOUT, name: "acceptance/scout" },
    ],
    teams: [{ id: 1, name: "core" }],
    repository: "atlas",
    entry: {
      v: 1,
      act,
      at: now - (5 - seq) * H,
      by: {
        kind: "user",
        id: act === "accept" ? 103 : 101,
        owner: null,
        chain: [],
      },
      admin: false,
      through: { kind: "signed-in", id: null, session: null },
      from: null,
      ...def,
    },
  });
  const hopper = { kind: "account", id: 103 } as const;
  return {
    entries: [
      entry(4, "take", {
        what: "role",
        who: { kind: "team", id: 1 },
        on: atlas,
        before: { ...read, role: "write" },
        after: null,
      }),
      entry(3, "limit", {
        what: "role",
        who: { kind: "account", id: SCOUT },
        on: atlas,
        before: read,
        after: { role: "write", refs: ["refs/heads/feature/*"], paths: null },
      }),
      entry(2, "accept", {
        what: "role",
        who: hopper,
        on: atlas,
        before: null,
        after: read,
      }),
      entry(1, "accept", {
        what: "invitation",
        who: hopper,
        on: atlas,
        before: read,
        after: null,
      }),
    ],
    next: null,
  };
}
