import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reads, type Reads } from "../src/d1.ts";
import {
  linkChoices,
  listedProjects,
  ownerTemplates,
} from "../src/project-reads.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");

// Repository 10 has Projects linked from acme (3, an org: two public, one private, one closed) and
// from bob (4: one private); repository 11 has one of its own. Ids and numbers per owner.
function fresh(): Reads {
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
  return reads(d1);
}

const stranger = { viewerId: undefined, insideOf: undefined };
const all = { query: "", closed: false, first: 30, after: undefined };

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
