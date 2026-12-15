// Decisions asked of you across repositories (apps/gateway/src/repo/record-feed.ts,
// api/user-decisions.ts; docs/api/record.md "Decisions asked of you"), end to end through real git
// pushes on a real serve: asking a decision puts it in the Inbox of each login its `for:` names,
// answering it (or dropping someone from `for:`) takes it out, a reader who loses access sees
// nothing, and the list pages oldest asked first with a total. The route's subrequests are held by
// tests/api/audit.ts; the feed's queue invocations here, from serve's audit log.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Helpers } from "./types.ts";

interface Asked {
  repo: string;
  path: string;
  page: string;
  project: string;
  title: string;
  for: string[];
  asked_by: { login: string | null; name: string; at: string } | null;
  recommend: string | null;
  options: string[];
  updated: string;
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
  await ok("POST", "/api/repos", {
    body: { name: R, writers: [asker.name, da.name], readers: [db.name] },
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
    return l.items.filter((d) => d.repo === R);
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
        [ship.title, ship.project, ship.recommend, ship.options, ship.for],
        [
          "Ship on Friday?",
          "",
          "friday",
          ["friday", "monday"],
          [da.name, db.name],
        ],
        "the card",
      );
      eq(
        ship.asked_by?.login,
        asker.name,
        "asked by the adding commit's author",
      );
      expect(
        ship.page.endsWith(`/acceptance/${R}/decisions/decisions/ship.md`),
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
            `/api/v3/repos/acceptance/${R}/collaborators/${db.name}`,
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
      const all = [...first.items, ...second.items].filter((d) => d.repo === R);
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

  await check(
    "decisions feed: its deliveries stay within notify-deliver's bound (one Inbox call per message, ≤ 10)",
    async () => {
      const log = join(tmp, "serve.log");
      if (!existsSync(log)) return; // a host this run didn't start: its log isn't here
      let most = 0;
      let seen = false;
      for (const m of readFileSync(log, "utf8").matchAll(
        /audit queue githost-notify-deliver(?:-\d+)?(?:-preview)? (\S+) (\d+)/g,
      )) {
        const [, kinds = "", n = "0"] = m;
        if (!kinds.includes("githost.record_feed")) continue;
        seen = true;
        most = Math.max(most, Number(n));
      }
      expect(seen, "decision deliveries seen in the audit log");
      expect(most <= 10, `notify-deliver: ${most} subrequests, ceiling 10`);
    },
  );
}
