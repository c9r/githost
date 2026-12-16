// Decisions asked of you across repositories (docs/api/decisions.md, GET /api/user/decisions), end
// to end through real git pushes on serve:system: asking a decision puts it in the Inbox of each
// login its `for:` names, answering it (or dropping someone from `for:`) takes it out, a reader who
// loses access sees nothing, and the list pages oldest asked first with a total. (The gateway's
// bound on the notify queue's subrequests read its audit log; serve:system has none, so it's retired.)
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Helpers } from "./types.ts";

interface Asked {
  repo: string;
  path: string;
  page: string;
  project: string;
  title: string;
  kind: string;
  askedBy: { accountId: number | null; name: string } | null;
  recommend: string | null;
  options: string[];
  updatedAt: number | null;
}
interface List {
  items: Asked[];
  total: number;
  incomplete_results: boolean;
}

export async function run(t: Helpers) {
  const { check, ok, call, git, eq, bearer, remote, mk, tmp, R: base } = t;
  const expect: Helpers["expect"] = t.expect;
  const R = `df-${base}`;
  const as = (a: { token: string }) => ({ auth: bearer(a) });
  const poll = async <T>(
    f: () => Promise<T>,
    done: (v: T) => boolean,
    what: string,
    ms = 60_000,
  ): Promise<T> => {
    const t0 = Date.now();
    for (;;) {
      const v = await f();
      if (done(v)) return v;
      if (Date.now() - t0 > ms)
        throw new Error(
          `${what}: not after ${ms / 1000} s: ${JSON.stringify(v).slice(0, 600)}`,
        );
      await new Promise((r) => setTimeout(r, 250));
    }
  };

  const asker = await mk("df-ask");
  const da = await mk("df-a");
  const db = await mk("df-b");
  const outsider = await mk("df-o");
  // The repository's admin removes a reader's access later; the site administrator has no role here.
  const keeper = await mk("df-keep");
  await t.mkRepo(R, {
    admins: [keeper.name],
    writers: [asker.name, da.name],
    readers: [db.name],
  });
  const work = join(tmp, "df");
  await git(tmp, "init", "-q", "-b", "main", work);
  const put = (f: string, s: string) => {
    mkdirSync(join(work, f, ".."), { recursive: true });
    writeFileSync(join(work, f), s);
  };
  const decision = (front: string, title: string) =>
    `---\n${front}\n---\n# ${title}\n`;
  const author = `${asker.name} <${asker.name}@agents.invalid>`;
  // Author times a minute apart (git keeps seconds): the order asked is the order written.
  let at = Math.floor(Date.now() / 1000) - 600;
  const push = async (msg: string) => {
    at += 60;
    await git(work, "add", ".");
    await git(
      work,
      "commit",
      "-qm",
      msg,
      `--author=${author}`,
      `--date=@${at}`,
    );
    await git(work, "push", "-q", remote(R, asker), "main");
  };
  const list = (a: { token: string }, q = "") =>
    ok<List>("GET", `/api/user/decisions?state=open${q}`, as(a));
  const mine = (l: List) => {
    // Every repository holding a decision asked of the caller was looked in (Inbox.decisionRepos).
    if (l.incomplete_results)
      throw new Error("incomplete_results with a handful of repositories");
    return l.items.filter((d) => d.repo === `acceptance/${R}`);
  };

  // A decision folder belongs to a project: the root is one once it has a status.
  put(".githost/config", "status: STATUS.md\ndecisions: decisions/\n");
  put("STATUS.md", "# Status\n");
  put(
    "decisions/ship.md",
    decision(
      `options: [friday, monday]\nrecommend: friday\nfor: [${da.name}, ${db.name}]`,
      "Ship on Friday?",
    ),
  );
  put("decisions/anyone.md", decision("options: [yes, no]", "Anyone's call"));
  await push("ask: ship");
  // A second, asked later, for da alone.
  put(
    "decisions/name.md",
    decision(`options: [gauge, meter]\nfor: ${da.name}`, "Name the part"),
  );
  await push("ask: name");

  await check(
    "decisions feed: asking puts a decision in each named login's list, oldest asked first, with its page; no `for:`, no one's",
    async () => {
      const l = await poll(
        () => list(da),
        (x) => mine(x).length === 2,
        "da's two decisions",
      );
      eq(
        mine(l).map((d) => d.path),
        ["decisions/ship.md", "decisions/name.md"],
        "oldest asked first",
      );
      const [ship] = mine(l);
      expect(ship !== undefined, "ship");
      eq(
        [ship.title, ship.project, ship.recommend, ship.options],
        ["Ship on Friday?", "", "friday", ["friday", "monday"]],
        "the card (the system's items don't echo `for:`: who is asked is the list's own membership)",
      );
      eq(ship.askedBy?.name, asker.name, "asked by the adding commit's author");
      expect(
        // The page is <owner>/<repo>/decisions/<path>, less the folder's own root `decisions/`.
        ship.page.endsWith(`/acceptance/${R}/decisions/ship.md`),
        `page: ${ship.page}`,
      );
      expect(l.total >= 2, `total: ${l.total}`);
      eq(
        mine(
          await poll(
            () => list(db),
            (x) => mine(x).length === 1,
            "the reader's",
          ),
        ).map((d) => d.path),
        ["decisions/ship.md"],
        "a reader named in `for:` is asked too",
      );
      eq(mine(await list(asker)), [], "the asker isn't asked");
      eq(mine(await list(outsider)), [], "nor is anyone else");
    },
  );

  await check(
    "decisions feed: answering takes it out of every list; dropping someone from `for:` takes it out of theirs",
    async () => {
      put(
        "decisions/ship.md",
        decision(
          `options: [friday, monday]\nrecommend: friday\nfor: [${da.name}, ${db.name}]\ndecided: friday`,
          "Ship on Friday?",
        ),
      );
      put(
        "decisions/name.md",
        decision(`options: [gauge, meter]\nfor: ${db.name}`, "Name the part"),
      );
      await push("answer ship; hand name to db");
      eq(
        mine(
          await poll(
            () => list(da),
            (x) => mine(x).length === 0,
            "da's list empties",
          ),
        ),
        [],
        "da: nothing left",
      );
      eq(
        mine(
          await poll(
            () => list(db),
            (x) =>
              mine(x).length === 1 && mine(x)[0]?.path === "decisions/name.md",
            "db's list: name only",
          ),
        ).map((d) => d.title),
        ["Name the part"],
        "db: the one handed to it",
      );
    },
  );

  await check(
    "decisions feed: a reader who loses access sees nothing, though the decision still names it",
    async () => {
      eq(
        (
          await call(
            "DELETE",
            `/api/v3/repos/acceptance/${R}/collaborators/${encodeURIComponent(db.name)}`,
            as(keeper),
          )
        ).status,
        204,
        "db's read access removed",
      );
      // Readability is decided at the read, and the removal reached db's index in its own
      // request: the first read after the 204 already shows nothing.
      eq(mine(await list(db)), [], "nothing from a repository db can't read");
    },
  );

  await check(
    "decisions feed: the list pages (per_page, page) over a stable order, with the total across pages",
    async () => {
      for (let i = 0; i < 34; i++)
        put(
          `decisions/many/${String(i).padStart(2, "0")}.md`,
          decision(`for: ${da.name}`, `Question ${i}`),
        );
      await push("ask 34");
      const first = await poll(
        () => list(da, "&per_page=30"),
        (x) => mine(x).length === 30 && x.total >= 34,
        "34 for da",
      );
      const second = await list(da, "&per_page=30&page=2");
      const all = [...first.items, ...second.items].filter(
        (d) => d.repo === `acceptance/${R}`,
      );
      eq(all.length, 34, "every one, across two pages");
      eq(new Set(all.map((d) => d.path)).size, 34, "none twice");
      eq(second.total, first.total, "the same total on each page");
      eq(
        all.map((d) => d.path),
        [...all.map((d) => d.path)].sort(),
        "asked together: by path",
      );
      eq(
        (await list(da, "&per_page=5")).items.length,
        5,
        "per_page bounds a page",
      );
    },
  );

  await check(
    "decisions feed: refuses what it can't answer (another state, no credential)",
    async () => {
      eq(
        (await call("GET", "/api/user/decisions?state=closed", as(da))).status,
        422,
        "state=closed",
      );
      eq(
        (await call("GET", "/api/user/decisions", { auth: "" })).status,
        401,
        "anonymous",
      );
    },
  );
}
