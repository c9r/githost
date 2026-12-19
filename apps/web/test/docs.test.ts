// /docs without a build: the page transform (links, shots, code), the copy button's text, the
// loader's shot tags, search over the real docs (the queries people type), and the docs' shots.
// The built pages (every page renders, every link and anchor resolves, no subrequests, axe in both
// themes) are checked in ui.test.ts, which builds and serves the app.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { transform, type TransformContext } from "../src/lib/docs/html.ts";
import { copyText } from "../src/lib/docs/copy.ts";
import { shotTags, frontMatter } from "../src/lib/docs/loader.ts";
import { buildIndex, plain } from "../src/lib/docs/index-build.ts";
import { search, words } from "../src/lib/docs/search.ts";
import { API_ROUTES } from "../../api/src/routes.ts";
import { movedTo } from "../src/lib/docs/sections.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));

const ctx = (over: Partial<TransformContext> = {}): TransformContext => ({
  source: "docs/using/ci.md",
  page: (p) =>
    new Map([
      ["docs/api/ci.md", "/docs/api/ci"],
      ["docs/using/agents.md", "/docs/using/agents"],
      ["ARCHITECTURE.md", "/docs/contributing/architecture"],
    ]).get(p),
  shot: (name) =>
    name === "run-failed"
      ? {
          light: "/l.webp",
          dark: "/d.webp",
          phone: { light: "/l390.webp", dark: "/d390.webp" },
          width: 1440,
          height: 900,
        }
      : undefined,
  repoFile: (p) => `https://example.test/blob/main/${p}`,
  ...over,
});

void test("the h1 leaves the article and becomes the title", () => {
  const t = transform(
    '<h1 id="ci">CI: <code>workflows</code></h1>\n<p>Text.</p>',
    ctx(),
  );
  assert.equal(t.title, "CI: workflows");
  assert.equal(t.html, "<p>Text.</p>");
});

void test("relative links go to /docs routes, other files to the repository, fragments kept", () => {
  const t = transform(
    '<p><a href="../api/ci.md#jobs">a</a> <a href="agents.md">b</a> <a href="../../ARCHITECTURE.md#push">c</a> <a href="../../CHANGELOG.md">d</a> <a href="#x">e</a> <a href="https://x.org/">f</a></p>',
    ctx(),
  );
  assert.match(t.html, /href="\/docs\/api\/ci#jobs"/);
  assert.match(t.html, /href="\/docs\/using\/agents"/);
  assert.match(t.html, /href="\/docs\/contributing\/architecture#push"/);
  assert.match(
    t.html,
    /href="https:\/\/example.test\/blob\/main\/CHANGELOG.md"/,
  );
  assert.match(t.html, /href="#x"/);
  assert.match(t.html, /href="https:\/\/x.org\/"/);
});

void test("a shot becomes a figure with light, dark and phone cuts, its caption below", () => {
  const t = transform(
    '<p><img src="../shots/run-failed.webp" alt="A failed run" title="The failing step."></p>',
    ctx(),
  );
  assert.deepEqual(t.missingShots, []);
  assert.match(t.html, /^<figure class="docs-shot"><picture>/);
  assert.match(
    t.html,
    /<source media="\(max-width: 40rem\) and \(prefers-color-scheme: dark\)" srcset="\/d390.webp">/,
  );
  assert.match(
    t.html,
    /<source media="\(prefers-color-scheme: dark\)" srcset="\/d.webp">/,
  );
  assert.match(
    t.html,
    /<img src="\/l.webp" alt="A failed run" width="1440" height="900" loading="lazy"/,
  );
  assert.match(
    t.html,
    /<figcaption>The failing step.<\/figcaption><\/figure>$/,
  );
});

void test("a shot that wasn't made is reported, and the page says what goes there", () => {
  const t = transform(
    '<p><img src="../shots/nope.webp" alt="Nothing yet"></p>',
    ctx(),
  );
  assert.deepEqual(t.missingShots, ["nope"]);
  assert.match(t.html, /Screenshot to come: Nothing yet/);
});

void test("code blocks get a language label and a copy button (shown by script)", () => {
  const t = transform(
    '<pre><code class="language-sh">$ git push\n</code></pre><pre><code>plain\n</code></pre>',
    ctx(),
  );
  assert.match(
    t.html,
    /<div class="docs-code"><span class="docs-code-lang">sh<\/span><button type="button" class="docs-copy" data-copy hidden>Copy<\/button><pre tabindex="0"><code class="language-sh">\$ git push\n<\/code><\/pre><\/div>/,
  );
  assert.match(
    t.html,
    /<div class="docs-code"><button[^>]*>Copy<\/button><pre tabindex="0"><code>plain/,
  );
});

void test("copying a shell block leaves out prompts and their output", () => {
  assert.equal(
    copyText(
      "$ git push origin HEAD:refs/for/main\nremote: Opened pull request #4\n$ gh pr view 4",
      "sh",
    ),
    "git push origin HEAD:refs/for/main\ngh pr view 4",
  );
  assert.equal(copyText("git push\ngit fetch", "sh"), "git push\ngit fetch");
  assert.equal(
    copyText("$ not a prompt in JSON", "json"),
    "$ not a prompt in JSON",
  );
});

void test("the loader hands shots to the processor as <img> tags, leaving code alone", () => {
  // Alone on its line, a shot is a paragraph, as Markdown's image is: html.ts frames that as a figure.
  assert.equal(
    shotTags('![A "run"](../shots/run-failed.webp "Cap")'),
    '<p><img src="../shots/run-failed.webp" alt="A &quot;run&quot;" title="Cap"></p>',
  );
  assert.equal(
    shotTags("See ![x](shots/a.webp) here"),
    'See <img src="shots/a.webp" alt="x"> here',
  );
  assert.equal(
    shotTags("```md\n![x](../shots/a.webp)\n```"),
    "```md\n![x](../shots/a.webp)\n```",
  );
  assert.equal(
    shotTags("![logo](../img/logo.png)"),
    "![logo](../img/logo.png)",
  );
  assert.deepEqual(
    frontMatter('---\ntitle: "A \\"b\\""\norder: 3\n---\n\n# A').data,
    { title: 'A "b"', order: 3 },
  );
});

void test("search text keeps code as written", () => {
  assert.equal(
    plain("Pull requests from git: `refs/for/<branch>`"),
    "Pull requests from git: refs/for/<branch>",
  );
  assert.equal(
    plain("[Rate limits](../api/rate-limits.md) and **bold** <br>"),
    "Rate limits and bold  ",
  );
  assert.deepEqual(words("Self-host, refs/for!"), ["self-host", "refs/for"]);
  assert.equal(
    plain('`"merge_queue": {"check_response_timeout_minutes",'),
    '"merge_queue": {"check_response_timeout_minutes",',
  );
  assert.equal(
    plain("_emphasis_ and snake_case_name"),
    "emphasis and snake_case_name",
  );
  assert.equal(
    plain("As [GitHub's `/search/code`](https://x) does"),
    "As GitHub's /search/code does",
  );
  assert.equal(
    plain("at **`/api/v3/repos`** (the API)"),
    "at /api/v3/repos (the API)",
  );
});

// What people type, and where it should take them (test/docs-queries.tsv).
const index = buildIndex(root);
const QUERIES = readFileSync(
  fileURLToPath(new URL("docs-queries.tsv", import.meta.url)),
  "utf8",
)
  .split("\n")
  .filter((l) => l.trim() !== "" && !l.startsWith("#"))
  .map((l) => l.split("\t") as [string, string]);
for (const [q, expected] of QUERIES)
  void test(`search: "${q}" finds ${expected} in the top three`, () => {
    const want = expected.trim().split(/\s+/);
    const top = search(index, q, 10)
      .hits.slice(0, 3)
      .map((h) => h.href);
    assert.ok(
      top.some((h) =>
        want.some(
          (w) =>
            h === w ||
            h.startsWith(w.endsWith("/") || w.includes("#") ? w : `${w}#`) ||
            h.startsWith(`${w}/`),
        ),
      ),
      `top three: ${top.join(", ")}`,
    );
  });

void test("search text is a paragraph at a time: emphasis across a line break leaves no markers", () => {
  const md = index.records.filter(
    (r) => /\*\*[A-Za-z]/.test(r.t) && !r.t.includes("`"),
  );
  assert.ok(
    md.length < 10,
    md
      .slice(0, 3)
      .map((r) => r.t.slice(0, 80))
      .join(" | "),
  );
});

void test("a whole word outranks a prefix of a longer one", () => {
  const top = search(index, "PAT", 3).hits.map((h) => h.href);
  assert.ok(top[0]?.startsWith("/docs/using/access") === true, top.join(", "));
});

void test("search marks whole words in its snippets and says when nothing matches", () => {
  const r = search(index, "merge queue", 5);
  const marked = r.hits.flatMap((h) =>
    h.snippet.filter(([, m]) => m).map(([t]) => t.toLowerCase()),
  );
  assert.ok(
    marked.length > 0 && marked.every((t) => /^(merge|queue)\w*$/.test(t)),
    marked.join(", "),
  );
  assert.deepEqual(search(index, "zzqqxx", 5), {
    hits: [],
    total: 0,
    partial: false,
  });
});

void test("search's work is bounded: a query's words are looked up, then only sections holding them are scored", () => {
  // The index carries its vocabulary; a word no section holds scores nothing at all.
  assert.ok(
    index.vocab.length > 1000 && index.postings.length === index.vocab.length,
  );
  // CPU time, not wall time: a loaded machine stretches the clock, not the work.
  search(index, "warm up");
  const t0 = process.cpuUsage();
  for (let i = 0; i < 50; i++)
    search(index, "gh pr create merge queue webhook token");
  const { user, system } = process.cpuUsage(t0);
  const each = (user + system) / 1000 / 50;
  assert.ok(each < 50, `${each.toFixed(1)} ms of CPU a query`);
});

void test("every shot the docs name exists in light and dark (scripts/docs-shots.ts --check)", () => {
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("../../../scripts/docs-shots.ts", import.meta.url)),
      "--check",
    ],
    { stdio: "pipe" },
  );
});

/** A path's segments, a docs placeholder (`:name`, `<name>`, `{name}`, `…`) as null: it stands for a route's parameter. */
const segments = (path: string): (string | null)[] =>
  path
    .split("/")
    .filter(Boolean)
    .map((p) => (/^[:<{…]/.test(p) ? null : p));

/** Whether api serves `method path`, as the docs write it. A route's `*rest` takes one segment or more. */
const served = (method: string, path: string): boolean => {
  const said = segments(path);
  return API_ROUTES.some((route) => {
    if (route.method !== method) return false;
    const parts = route.path.split("/").filter(Boolean);
    const rest = parts.at(-1)?.startsWith("*") ?? false;
    if (rest ? said.length < parts.length : said.length !== parts.length)
      return false;
    return parts.every((part, i) => /^[:*]/.test(part) || said[i] === part);
  });
};

/** The routes under /api that docs/ names and api doesn't serve: `file<TAB>METHOD path`, sorted. */
const unserved = (): string[] => {
  const found = new Set<string>();
  const files = execFileSync("git", ["ls-files", "docs"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter((f) => f.endsWith(".md"));
  for (const file of files)
    for (const [, methods = "", path = ""] of readFileSync(
      root + file,
      "utf8",
    ).matchAll(
      /\b((?:(?:GET|POST|PUT|PATCH|DELETE)[|/])*(?:GET|POST|PUT|PATCH|DELETE)) `?(\/api\/[^\s`?)#"'\\,;[|]*)/g,
    )) {
      const said = path.replace(/[.:]$/, "");
      for (const method of methods.split(/[|/]/))
        if (!served(method, said)) found.add(`${file}\t${method} ${said}`);
    }
  return [...found].sort();
};

// An agent does what the docs say, so a route they name has to be there. docs-dead-routes.tsv lists
// the ones that were wrong when this test was written (2026-12-15), and it only gets shorter.
void test("every /api route the docs name is one api serves", () => {
  const known = readFileSync(
    new URL("docs-dead-routes.tsv", import.meta.url),
    "utf8",
  )
    .split("\n")
    .filter(Boolean);
  const now = unserved();
  assert.deepEqual(
    now.filter((r) => !known.includes(r)),
    [],
    "the docs name a route api doesn't serve: correct the page, or the route if it changed by mistake",
  );
  assert.deepEqual(
    known.filter((r) => !now.includes(r)),
    [],
    "these are right now: delete their lines from apps/web/test/docs-dead-routes.tsv",
  );
});

// A page's file name goes to the page: the footer names it, and people coming from GitHub write it.
void test("a docs page's file name goes to its page", () => {
  assert.equal(movedTo("/docs/using/mods.md"), "/docs/using/mods");
  assert.equal(movedTo("/docs/using/hooks.md"), "/docs/using/mods");
  assert.equal(movedTo("/docs/index.md"), "/docs");
  assert.equal(movedTo("/docs/selfhost/index.md"), "/docs/selfhost");
  assert.equal(movedTo("/docs/using/mcp.md"), "/docs/api/mcp");
  assert.equal(movedTo("/docs/using/agents"), undefined);
});
