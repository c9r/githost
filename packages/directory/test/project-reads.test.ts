import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  reads,
  type D1Like,
  type D1StatementLike,
  type Reads,
} from "../src/d1.ts";
import {
  linkChoices,
  listAfter,
  listCursor,
  listedProjects,
  NEWEST_NUMBER,
  ownerTemplates,
  type ListQuery,
  type ListScope,
  type ProjectsSeen,
} from "../src/project-reads.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { listedAnswer, type ListedRow } from "./fixtures/listed-fake.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");

// Repository 10 has Projects linked from acme (3, an org: two public, one private, one closed) and
// from bob (4: one private); repository 11 has one of its own. Ids and numbers per owner.
function fresh(): Reads {
  return reads(seeded());
}

function seeded(): SqliteD1 {
  const d1 = new SqliteD1();
  assert.equal(d1.migrate(MIGRATIONS), DIRECTORY_MIGRATIONS.length);
  d1.db.exec(
    "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES " +
      "(3, 'acme', 'acme', 'Organization', 1), (4, 'bob', 'bob', 'User', 1);" +
      "INSERT INTO projects (id, owner_id, number, title, title_lc, public, closed, folder, short_description, created_at, updated_at) VALUES " +
      "(1, 3, 1, 'Roadmap', 'roadmap', 1, 0, '10:projects/maps', 'What ships when', 1, 500), " +
      "(2, 3, 2, 'Launch', 'launch', 1, 0, NULL, NULL, 1, 700), " +
      "(3, 3, 3, 'Secret plans', 'secret plans', 0, 0, NULL, NULL, 1, 900), " +
      "(4, 3, 4, 'Old road', 'old road', 1, 1, NULL, NULL, 1, 800), " +
      "(5, 4, 1, 'Bob road', 'bob road', 0, 0, NULL, NULL, 1, 600), " +
      "(6, 3, 5, 'Elsewhere', 'elsewhere', 1, 0, NULL, NULL, 1, 999);" +
      "INSERT INTO project_links (project_id, repo_id, at) VALUES (1, 10, 1), (2, 10, 1), (3, 10, 1), (4, 10, 1), (5, 10, 1), (6, 11, 1);",
  );
  return d1;
}

const stranger = { viewerId: undefined, insideOf: undefined };
const all: ListQuery = {
  query: "",
  closed: false,
  first: 30,
  after: undefined,
};

void describe("a repository's linked Projects", () => {
  void it("lists the open ones a stranger may see, recently updated first, with both counts", async () => {
    const page = await listedProjects(fresh(), { repo: 10 }, stranger, all);
    assert.deepEqual(
      page.projects.map((p) => p.title),
      ["Launch", "Roadmap"],
    );
    assert.equal(page.open, 2);
    assert.equal(page.closed, 1);
    assert.equal(page.next, undefined);
    const roadmap = page.projects[1];
    assert.ok(roadmap !== undefined);
    assert.equal(roadmap.folder, "10:projects/maps");
    assert.equal(roadmap.shortDescription, "What ships when");
    assert.equal(roadmap.ownerLogin, "acme");
  });

  void it("shows private ones to their owner's people and to their own owner", async () => {
    const r = fresh();
    const inside = await listedProjects(
      r,
      { repo: 10 },
      { viewerId: undefined, insideOf: 3 },
      all,
    );
    assert.deepEqual(
      inside.projects.map((p) => p.title),
      ["Secret plans", "Launch", "Roadmap"],
    );
    const bob = await listedProjects(
      r,
      { repo: 10 },
      { viewerId: 4, insideOf: undefined },
      all,
    );
    assert.deepEqual(
      bob.projects.map((p) => p.title),
      ["Launch", "Bob road", "Roadmap"],
    );
    assert.equal(bob.open, 3);
  });

  void it("lists the closed ones, and searches titles in any case", async () => {
    const r = fresh();
    const closed = await listedProjects(r, { repo: 10 }, stranger, {
      ...all,
      closed: true,
    });
    assert.deepEqual(
      closed.projects.map((p) => p.title),
      ["Old road"],
    );
    const road = await listedProjects(r, { repo: 10 }, stranger, {
      ...all,
      query: "ROAD",
    });
    assert.deepEqual(
      road.projects.map((p) => p.title),
      ["Roadmap"],
    );
    assert.equal(road.open, 1);
    assert.equal(road.closed, 1);
    const none = await listedProjects(r, { repo: 10 }, stranger, {
      ...all,
      query: "100%_",
    });
    assert.equal(none.projects.length + none.open + none.closed, 0);
  });

  void it("pages by its cursor", async () => {
    const r = fresh();
    const seen = { viewerId: 4, insideOf: 3 };
    const one = await listedProjects(r, { repo: 10 }, seen, {
      ...all,
      first: 2,
    });
    assert.deepEqual(
      one.projects.map((p) => p.title),
      ["Secret plans", "Launch"],
    );
    assert.equal(one.next, 2);
    const two = await listedProjects(r, { repo: 10 }, seen, {
      ...all,
      first: 2,
      after: one.next,
    });
    assert.deepEqual(
      two.projects.map((p) => p.title),
      ["Bob road", "Roadmap"],
    );
    assert.equal(two.next, undefined);
  });
});

void describe("an owner's Projects", () => {
  void it("lists the owner's own, whatever they're linked to, with both counts", async () => {
    const r = fresh();
    const page = await listedProjects(r, { owner: 3 }, stranger, all);
    assert.deepEqual(
      page.projects.map((p) => p.title),
      ["Elsewhere", "Launch", "Roadmap"],
    );
    assert.equal(page.open, 3);
    assert.equal(page.closed, 1);
    const inside = await listedProjects(
      r,
      { owner: 3 },
      { viewerId: 4, insideOf: 3 },
      { ...all, visibility: "private" },
    );
    assert.deepEqual(
      inside.projects.map((p) => p.title),
      ["Secret plans"],
    );
    const pub = await listedProjects(
      r,
      { owner: 3 },
      { viewerId: 4, insideOf: 3 },
      { ...all, visibility: "public" },
    );
    assert.equal(pub.open, 3);
  });

  void it("sorts by title, by creation and by least recently updated, and pages in each order", async () => {
    const r = fresh();
    const seen = { viewerId: undefined, insideOf: 3 };
    const titles = async (
      sort: Parameters<typeof listedProjects>[3]["sort"],
    ) => {
      const out: string[] = [];
      let after: Parameters<typeof listedProjects>[3]["after"];
      for (let i = 0; i < 5; i++) {
        const page = await listedProjects(r, { owner: 3 }, seen, {
          ...all,
          sort,
          first: 1,
          after,
        });
        out.push(...page.projects.map((p) => p.title));
        if (page.next === undefined) break;
        after = page.next;
      }
      return out;
    };
    assert.deepEqual(await titles({ by: "title", dir: "asc" }), [
      "Elsewhere",
      "Launch",
      "Roadmap",
      "Secret plans",
    ]);
    assert.deepEqual(await titles({ by: "title", dir: "desc" }), [
      "Secret plans",
      "Roadmap",
      "Launch",
      "Elsewhere",
    ]);
    // Created together: the id breaks the tie, the same way each page.
    assert.deepEqual(await titles({ by: "created", dir: "desc" }), [
      "Elsewhere",
      "Secret plans",
      "Launch",
      "Roadmap",
    ]);
    assert.deepEqual(await titles({ by: "updated", dir: "asc" }), [
      "Roadmap",
      "Launch",
      "Secret plans",
      "Elsewhere",
    ]);
  });
});

void describe("what Link a project offers", () => {
  const repo = { id: 10, ownerId: 3 };
  const inside = { viewerId: undefined, insideOf: 3 };
  const found = async (
    r: Reads,
    seen: Parameters<typeof linkChoices>[2],
    query = "",
    first = 30,
  ) => {
    const { projects, more } = await linkChoices(r, repo, seen, {
      query,
      first,
    });
    return {
      titles: projects.map((p) => (p.linked ? "* " : "") + p.title),
      more,
    };
  };

  void it("the linked ones first, closed ones too, then the owner's other open ones", async () => {
    assert.deepEqual(await found(fresh(), inside), {
      titles: [
        "* Secret plans",
        "* Old road",
        "* Launch",
        "* Roadmap",
        "Elsewhere",
      ],
      more: false,
    });
  });

  void it("never a private one the caller can't see, linked or not", async () => {
    assert.deepEqual((await found(fresh(), stranger)).titles, [
      "* Old road",
      "* Launch",
      "* Roadmap",
      "Elsewhere",
    ]);
  });

  void it("by title, and says when there are more", async () => {
    const r = fresh();
    assert.deepEqual((await found(r, inside, "ELSE")).titles, ["Elsewhere"]);
    assert.deepEqual(await found(r, inside, "", 2), {
      titles: ["* Secret plans", "* Old road"],
      more: true,
    });
  });
});

void describe("an organization's templates", () => {
  void it("are its open ones the caller may see, by title; is:template lists them, closed ones too", async () => {
    const d1 = new SqliteD1();
    d1.migrate(MIGRATIONS);
    d1.db.exec(
      "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (3, 'acme', 'acme', 'Organization', 1);" +
        "INSERT INTO projects (id, owner_id, number, title, title_lc, public, closed, template, created_at, updated_at) VALUES " +
        "(1, 3, 1, 'Release', 'release', 1, 0, 1, 1, 1), " +
        "(2, 3, 2, 'Bug bash', 'bug bash', 0, 0, 1, 1, 2), " +
        "(3, 3, 3, 'Old way', 'old way', 1, 1, 1, 1, 3), " +
        "(4, 3, 4, 'Roadmap', 'roadmap', 1, 0, 0, 1, 4);",
    );
    const r = reads(d1);
    const inside = { viewerId: 9, insideOf: 3 };
    const titles = (ps: readonly { readonly title: string }[]) =>
      ps.map((p) => p.title);
    assert.deepEqual(titles(await ownerTemplates(r, 3, inside)), [
      "Bug bash",
      "Release",
    ]);
    assert.deepEqual(titles(await ownerTemplates(r, 3, stranger)), ["Release"]);
    const listed = await listedProjects(r, { owner: 3 }, inside, {
      ...all,
      template: true,
    });
    assert.deepEqual(titles(listed.projects), ["Bug bash", "Release"]);
    assert.deepEqual([listed.open, listed.closed], [2, 1]);
    assert.equal(listed.projects[0]?.template, true);
  });
});
void describe("the API's lists: open and closed in one, in number order", () => {
  const both: ListQuery = { ...all, closed: undefined, sort: NEWEST_NUMBER };
  const numbers = async (
    r: Reads,
    scope: ListScope,
    seen: ProjectsSeen,
    q: ListQuery,
  ) => {
    const out: number[] = [];
    let after: number | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await listedProjects(r, scope, seen, { ...q, after });
      out.push(...page.projects.map((p) => p.number));
      if (page.next === undefined) break;
      after = page.next;
    }
    return out;
  };

  void it("lists open and closed together, with both counts", async () => {
    const page = await listedProjects(fresh(), { owner: 3 }, stranger, both);
    assert.deepEqual(
      page.projects.map((p) => [p.number, p.closed]),
      [
        [5, false],
        [4, true],
        [2, false],
        [1, false],
      ],
    );
    assert.equal(page.open, 3);
    assert.equal(page.closed, 1);
    assert.equal(page.next, undefined);
  });

  void it("goes by number either way, and by title, paging with nothing repeated or lost", async () => {
    const r = fresh();
    const inside = { viewerId: undefined, insideOf: 3 };
    assert.deepEqual(
      await numbers(r, { owner: 3 }, inside, { ...both, first: 2 }),
      [5, 4, 3, 2, 1],
    );
    assert.deepEqual(
      await numbers(r, { owner: 3 }, inside, {
        ...both,
        first: 2,
        sort: { by: "number", dir: "asc" },
      }),
      [1, 2, 3, 4, 5],
    );
    assert.deepEqual(
      await numbers(r, { owner: 3 }, inside, {
        ...both,
        first: 3,
        sort: { by: "title", dir: "asc" },
      }),
      // Elsewhere, Launch, Old road, Roadmap, Secret plans.
      [5, 2, 4, 1, 3],
    );
    // A repository's mixes owners: bob's 1 beside acme's, the id breaking the tie.
    assert.deepEqual(
      await numbers(
        r,
        { repo: 10 },
        { viewerId: 4, insideOf: 3 },
        {
          ...both,
          first: 1,
          sort: { by: "number", dir: "desc" },
        },
      ),
      [4, 3, 2, 1, 1],
    );
  });

  void it("hides a private one from a stranger and shows it to its owner's people", async () => {
    const r = fresh();
    const seen = await numbers(r, { owner: 3 }, stranger, both);
    assert.deepEqual(seen, [5, 4, 2, 1]);
    assert.deepEqual(await numbers(r, { owner: 4 }, stranger, both), []);
    assert.deepEqual(
      await numbers(
        r,
        { owner: 4 },
        { viewerId: 4, insideOf: undefined },
        both,
      ),
      [1],
    );
  });

  void it("walks its order's index for an owner's page in any order, seeking to the cursor", async () => {
    const d1 = seeded();
    const plan = (sql: string): string =>
      d1.db
        .prepare("EXPLAIN QUERY PLAN " + sql)
        .all()
        .map((row) => String(row["detail"]))
        .join("\n");
    const statements: string[] = [];
    const spy: D1Like = {
      withSession: () => {
        const session = d1.withSession();
        return {
          ...session,
          prepare: (sql: string) => {
            statements.push(sql);
            return session.prepare(sql);
          },
        };
      },
    };
    const orders = [
      ["number", /projects_owner_number \(owner_id=\? AND number<\?\)/],
      ["updated", /projects_owner_updated \(owner_id=\? AND updated_at<\?\)/],
      ["created", /projects_owner_created \(owner_id=\? AND created_at<\?\)/],
      ["title", /projects_owner_title \(owner_id=\? AND title_lc<\?\)/],
    ] as const;
    for (const [by, index] of orders) {
      statements.length = 0;
      await listedProjects(reads(spy), { owner: 3 }, stranger, {
        ...both,
        sort: { by, dir: "desc" },
        after: 4,
      });
      const [counted, paged] = statements;
      assert.ok(counted !== undefined && paged !== undefined);
      assert.match(plan(paged), index, by);
      assert.doesNotMatch(plan(paged), /TEMP B-TREE/, by);
      // The counts are one aggregate row: no GROUP BY's b-tree.
      assert.doesNotMatch(plan(counted), /TEMP B-TREE/);
    }
  });

  void it("keeps an owner's counts on one row through every kind of change", async () => {
    const d1 = seeded();
    const r = reads(d1);
    const callers: ProjectsSeen[] = [
      stranger,
      { viewerId: 4, insideOf: undefined },
      { viewerId: 7, insideOf: 3 },
    ];
    const agrees = async (when: string) => {
      for (const owner of [3, 4, 5])
        for (const seen of callers)
          for (const visibility of [undefined, "public", "private"] as const) {
            const counted = d1.db
              .prepare(
                "SELECT count(*) AS n, coalesce(sum(closed), 0) AS closed FROM projects " +
                  "WHERE owner_id = ? AND (public = 1 OR owner_id = ? OR owner_id = ?)" +
                  (visibility === "public"
                    ? " AND public = 1"
                    : visibility === "private"
                      ? " AND public = 0"
                      : ""),
              )
              .get(owner, seen.viewerId ?? null, seen.insideOf ?? null);
            const page = await listedProjects(r, { owner }, seen, {
              ...both,
              visibility,
            });
            const n = Number(counted?.["n"]);
            const closed = Number(counted?.["closed"]);
            assert.deepEqual(
              { open: page.open, closed: page.closed },
              { open: n - closed, closed },
              `${when}: owner ${owner}, ${JSON.stringify(seen)}, ${visibility}`,
            );
          }
    };
    await agrees("as migrated");
    d1.db.exec(
      "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (5, 'cy', 'cy', 'User', 1);" +
        "INSERT INTO projects (id, owner_id, number, title, title_lc, public, closed, created_at, updated_at) VALUES " +
        "(7, 5, 1, 'New', 'new', 1, 1, 2, 2), (8, 3, 6, 'Hidden', 'hidden', 0, 1, 2, 2);",
    );
    await agrees("created");
    d1.db.exec("UPDATE projects SET closed = 1 WHERE id = 3");
    await agrees("closed");
    d1.db.exec("UPDATE projects SET closed = 0 WHERE id = 4");
    await agrees("reopened");
    d1.db.exec("UPDATE projects SET public = 1 WHERE id = 8");
    await agrees("made public");
    d1.db.exec("UPDATE projects SET public = 0, closed = 1 WHERE id = 1");
    await agrees("made private and closed at once");
    d1.db.exec("UPDATE projects SET owner_id = 4, number = 9 WHERE id = 2");
    await agrees("moved to another owner");
    d1.db.exec(
      "UPDATE projects SET title = 'Renamed', title_lc = 'renamed' WHERE id = 6",
    );
    await agrees("renamed");
    d1.db.exec("DELETE FROM projects WHERE id IN (3, 7)");
    await agrees("deleted");
  });

  void it("reads one row for an owner's counts, and searches still count what they match", async () => {
    const d1 = seeded();
    const statements: string[] = [];
    const spy: D1Like = {
      withSession: () => {
        const session = d1.withSession();
        return {
          ...session,
          prepare: (sql: string) => {
            statements.push(sql);
            return session.prepare(sql);
          },
        };
      },
    };
    await listedProjects(reads(spy), { owner: 3 }, stranger, both);
    assert.match(
      statements[0] ?? "",
      /FROM project_counts WHERE owner_id = \?/,
    );
    statements.length = 0;
    const found = await listedProjects(reads(spy), { owner: 3 }, stranger, {
      ...both,
      query: "road",
    });
    assert.match(statements[0] ?? "", /count\(\*\)/);
    assert.deepEqual(
      { open: found.open, closed: found.closed },
      { open: 1, closed: 1 },
    );
  });

  void it("names a page by an opaque cursor, and refuses an older list's", () => {
    const c = listCursor(1234);
    assert.doesNotMatch(c, /^\d+$/);
    assert.equal(listAfter(c), 1234);
    // REST's and mcp's bare Project number, and GraphQL's `P` and a number.
    assert.equal(listAfter("7"), "older");
    assert.equal(listAfter(btoa("P7").replace(/=+$/, "")), "older");
    assert.equal(listAfter("not a cursor!"), "invalid");
    assert.equal(listAfter(btoa("I0")), "invalid");
  });
});

void describe("the fakes' listedProjects (fixtures/listed-fake.ts)", () => {
  void it("answers as SQLite does, for each scope, caller, order, state and cursor", async () => {
    const d1 = seeded();
    const rows = d1.db
      .prepare(
        "SELECT p.id, p.owner_id, a.login, a.type, p.number, p.title, p.public, p.closed, p.template, p.folder, p.short_description, p.readme, p.items, p.fields, p.created_at, p.updated_at, " +
          "(SELECT json_group_array(repo_id) FROM project_links WHERE project_id = p.id) AS repos FROM projects p JOIN accounts a ON a.id = p.owner_id",
      )
      .all()
      .map((row): ListedRow => ({
        ...(row as Omit<ListedRow, "repos">),
        repos: JSON.parse(String(row["repos"])) as number[],
      }));
    const sqlite = reads(d1);
    const fake = reads(fakeD1(rows));
    for (const scope of [{ owner: 3 }, { repo: 10 }] as const)
      for (const seen of [stranger, { viewerId: 4, insideOf: 3 }])
        for (const sort of [
          NEWEST_NUMBER,
          { by: "title", dir: "asc" },
          { by: "updated", dir: "desc" },
        ] as const)
          for (const closed of [undefined, false, true])
            for (const after of [undefined, 2]) {
              const q: ListQuery = { ...all, closed, sort, first: 2, after };
              assert.deepEqual(
                await listedProjects(fake, scope, seen, q),
                await listedProjects(sqlite, scope, seen, q),
                JSON.stringify([scope, seen, q]),
              );
            }
  });
});

/** A D1 that answers listedProjects' statements from listedAnswer alone. */
function fakeD1(rows: readonly ListedRow[]): D1Like {
  const answer = (st: D1StatementLike): unknown[] => {
    if (!(st instanceof FakeStatement)) throw new Error("not a fake statement");
    return listedAnswer(st.sql, st.params, rows) ?? [];
  };
  return {
    withSession: () => ({
      prepare: (sql: string) => new FakeStatement(sql, [], answer),
      batch: (statements: D1StatementLike[]) =>
        Promise.resolve(
          statements.map((st) => ({ results: answer(st), meta: {} })),
        ),
      getBookmark: () => null,
    }),
  };
}

class FakeStatement implements D1StatementLike {
  readonly sql: string;
  readonly params: readonly unknown[];
  private readonly answer: (st: D1StatementLike) => unknown[];
  constructor(
    sql: string,
    params: readonly unknown[],
    answer: (st: D1StatementLike) => unknown[],
  ) {
    this.sql = sql;
    this.params = params;
    this.answer = answer;
  }
  bind(...values: unknown[]): D1StatementLike {
    return new FakeStatement(this.sql, values, this.answer);
  }
  all<T>(): Promise<{ results: T[] }> {
    return Promise.resolve({ results: this.answer(this) as T[] });
  }
}
