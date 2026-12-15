// An issue folder's schema (src/repo/issue-schema.ts): the nearest file up the project tree that
// reads, else an old `board:`, else the default.
import { constructed } from "./construct";
import type { SqlStorage } from "@cloudflare/workers-types";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import {
  columnDetails,
  type ColumnDetails,
  DEFAULT_SCHEMA_TEXT,
  effectiveSchema,
  parseSchema,
  resolveParent,
  withStates,
} from "../src/repo/issue-schema";

const file = (sql: SqlStorage, path: string, project: string, body: string) =>
  sql.exec(
    `INSERT OR REPLACE INTO record_issues (path, project, title, front, at, sha, kind, known, body)
     VALUES (?, ?, '', '{}', 0, 'x', 'issue_schema', 1, ?)`,
    path,
    project,
    body,
  );
const project = (sql: SqlStorage, path: string, parent: string | null) =>
  sql.exec(
    "INSERT OR REPLACE INTO record_projects (path, parent, last_at, body, doc) VALUES (?, ?, NULL, '{}', NULL)",
    path,
    parent,
  );

describe("issue schemas", () => {
  // That the docs show these bytes is tests/api/record.ts's check (it reads docs/api/record.md).
  it("the default reads as JSON Schema 2020-12", () => {
    const r = parseSchema("schema.yaml", DEFAULT_SCHEMA_TEXT);
    expect("schema" in r && r.schema["$schema"]).toBe(
      "https://json-schema.org/draft/2020-12/schema",
    );
  });

  it("takes the nearest file up the project tree, whole; a malformed one falls through with a warning", async () => {
    const stub = await constructed(repoStub(env, `issue-schema-${Date.now()}`));
    await stub.state();
    await runInDurableObject(stub, (_: Repo, s) => {
      const sql = s.storage.sql;
      project(sql, "", null);
      project(sql, "projects/web", "");
      project(sql, "projects/web/ui", "projects/web");
      // No file anywhere: the default.
      const d = effectiveSchema(sql, "projects/web/ui", "issues", undefined);
      expect([d.source, d.state, d.rank, d.write_to, d.text]).toEqual([
        "default",
        { key: "state", values: ["todo", "doing", "done"], closed: "done" },
        "rank",
        "projects/web/ui/issues/schema.yaml",
        DEFAULT_SCHEMA_TEXT,
      ]);
      // The root's file applies below it, through a project with none (the tree, not directories).
      file(
        sql,
        "issues/schema.yaml",
        "",
        "x-githost: {state: status, rank: priority, parent: epic}\nproperties:\n  status:\n    enum: [open, review, shipped]\n",
      );
      const root = effectiveSchema(sql, "projects/web/ui", "issues", undefined);
      expect([root.source, root.state, root.rank, root.parent]).toEqual([
        "issues/schema.yaml",
        {
          key: "status",
          values: ["open", "review", "shipped"],
          closed: "shipped",
        },
        "priority",
        "epic",
      ]);
      // A nearer file wins whole: no merging with the root's.
      file(
        sql,
        "projects/web/issues/schema.json",
        "projects/web",
        '{"properties": {"state": {"enum": ["new", "done"]}}}',
      );
      const web = effectiveSchema(sql, "projects/web/ui", "issues", undefined);
      expect([web.source, web.state.key, web.state.values, web.rank]).toEqual([
        "projects/web/issues/schema.json",
        "state",
        ["new", "done"],
        "rank",
      ]);
      // Two files in one folder: schema.yaml is read, the other flagged.
      file(
        sql,
        "projects/web/issues/schema.yaml",
        "projects/web",
        "properties:\n  state:\n    enum: [a, b]\n",
      );
      const two = effectiveSchema(sql, "projects/web", "issues", undefined);
      expect([two.source, two.state.values]).toEqual([
        "projects/web/issues/schema.yaml",
        ["a", "b"],
      ]);
      expect(two.warnings[0]).toContain("schema.json ignored");
      // A file that doesn't read: a warning, and the next one up (the root's), never an error.
      file(
        sql,
        "projects/web/issues/schema.yaml",
        "projects/web",
        "state: [unclosed\n",
      );
      file(sql, "projects/web/issues/schema.json", "projects/web", "{not json");
      const bad = effectiveSchema(sql, "projects/web", "issues", undefined);
      expect(bad.source).toBe("issues/schema.yaml");
      expect(bad.warnings.some((w) => w.includes("doesn't read"))).toBe(true);
    });
  });

  it("reads an old board: until v0.8.0 only where no file applies", async () => {
    const stub = await constructed(
      repoStub(env, `issue-schema-board-${Date.now()}`),
    );
    await stub.state();
    await runInDurableObject(stub, (_: Repo, s) => {
      const sql = s.storage.sql;
      project(sql, "", null);
      const board = {
        column: "stage",
        order: "pos",
        columns: ["new", "wip", "shipped"],
      };
      const old = effectiveSchema(sql, "", "issues", board);
      expect([old.source, old.state, old.rank]).toEqual([
        ".githost/config (deprecated)",
        { key: "stage", values: ["new", "wip", "shipped"], closed: "shipped" },
        "pos",
      ]);
      // Written out, it keeps those columns.
      const back = parseSchema("schema.yaml", old.text);
      expect("schema" in back && back.schema["x-githost"]).toEqual({
        state: "stage",
        rank: "pos",
      });
      file(
        sql,
        "issues/schema.yaml",
        "",
        "properties:\n  state:\n    enum: [x]\n",
      );
      expect(effectiveSchema(sql, "", "issues", board).source).toBe(
        "issues/schema.yaml",
      );
    });
  });
});

describe("a parent, resolved like a Markdown link (resolveParent)", () => {
  it("from the file's folder, the root with a leading /, . and .. followed", () => {
    expect(resolveParent("issues/a.md", "b.md")).toBe("issues/b.md");
    expect(resolveParent("issues/a.md", "./b.md#done-when")).toBe(
      "issues/b.md",
    );
    expect(
      resolveParent("projects/x/issues/a.md", "../../../issues/b.md"),
    ).toBe("issues/b.md");
    expect(resolveParent("projects/x/issues/a.md", "/issues/b.md")).toBe(
      "issues/b.md",
    );
  });
  it("names nothing when it leaves the repository, isn't Markdown, or is a URL", () => {
    expect(resolveParent("issues/a.md", "../../b.md")).toBeUndefined();
    expect(resolveParent("issues/a.md", "b")).toBeUndefined();
    expect(resolveParent("issues/a.md", "https://x/b.md")).toBeUndefined();
    expect(resolveParent("issues/a.md", "")).toBeUndefined();
  });
});

describe("withStates: a board's columns written into a schema file", () => {
  it("changes only the state's enum line of the default, comments kept", () => {
    expect(
      withStates("schema.yaml", DEFAULT_SCHEMA_TEXT, "state", [
        "todo",
        "doing",
        "review",
        "done",
      ]),
    ).toBe(
      DEFAULT_SCHEMA_TEXT.replace(
        "enum: [todo, doing, done]",
        "enum: [todo, doing, review, done]",
      ),
    );
  });
  it("adds the enum where a file has none, under a renamed key", () => {
    const out = withStates(
      "schema.yaml",
      "# mine\ntype: object\nx-githost:\n  state: phase\n",
      "phase",
      ["plan", "ship"],
    );
    expect(out?.startsWith("# mine\n")).toBe(true);
    const r = parseSchema("schema.yaml", out ?? "");
    expect("schema" in r && r.schema["properties"]).toEqual({
      phase: { enum: ["plan", "ship"] },
    });
  });
  it("rewrites JSON, other keywords kept; undefined for a file that doesn't read", () => {
    const out = withStates(
      "schema.json",
      '{"type":"object","properties":{"state":{"enum":["a"],"description":"d"}}}',
      "state",
      ["a", "b"],
    );
    expect(JSON.parse(out ?? "")).toEqual({
      type: "object",
      properties: { state: { enum: ["a", "b"], description: "d" } },
    });
    expect(withStates("schema.yaml", "a: [", "state", ["a"])).toBeUndefined();
  });
});

describe("columnDetails and withStates: a column's color, description and limit", () => {
  const blue: ColumnDetails = {
    color: "blue",
    description: "Someone's on it",
    limit: 3,
  };
  it("writes each column's details on one line under the enum, the rest of the file as it was", () => {
    const out =
      withStates(
        "schema.yaml",
        DEFAULT_SCHEMA_TEXT,
        "state",
        ["todo", "doing", "done"],
        new Map([["doing", blue]]),
      ) ?? "";
    expect(out).toBe(
      DEFAULT_SCHEMA_TEXT.replace(
        "enum: [todo, doing, done]\n",
        "enum: [todo, doing, done]\n    x-columns:\n      doing: {color: blue, description: Someone's on it, limit: 3}\n",
      ),
    );
    const r = parseSchema("schema.yaml", out);
    expect("schema" in r && columnDetails(r.schema, "state")).toEqual(
      new Map([["doing", blue]]),
    );
  });
  it("leaves out columns gone from the enum and empty details, and x-columns when none is left", () => {
    const one = withStates(
      "schema.yaml",
      DEFAULT_SCHEMA_TEXT,
      "state",
      ["todo", "done"],
      new Map([
        ["doing", blue],
        ["todo", { color: null, description: null, limit: null }],
      ]),
    );
    expect(one).toBe(
      DEFAULT_SCHEMA_TEXT.replace(
        "enum: [todo, doing, done]",
        "enum: [todo, done]",
      ),
    );
  });
  it("keeps x-columns as written when only the values change", () => {
    const text = DEFAULT_SCHEMA_TEXT.replace(
      "enum: [todo, doing, done]\n",
      "enum: [todo, doing, done]\n    x-columns:\n      todo: {color: gray}\n",
    );
    const out = withStates("schema.yaml", text, "state", [
      "todo",
      "doing",
      "review",
      "done",
    ]);
    expect(out).toBe(text.replace("doing, done]", "doing, review, done]"));
  });
  it("reads only what it can use: a known color, a one-line description, a positive whole limit", () => {
    expect(
      columnDetails(
        {
          properties: {
            state: {
              enum: ["a", "b", "c"],
              "x-columns": {
                a: { color: "teal", description: "  two\n lines ", limit: 2.5 },
                b: { color: "red", limit: 0 },
                c: "nothing",
              },
            },
          },
        },
        "state",
      ),
    ).toEqual(
      new Map([
        ["a", { color: null, description: "two lines", limit: null }],
        ["b", { color: "red", description: null, limit: null }],
      ]),
    );
  });
  it("writes JSON's x-columns too", () => {
    const out = withStates(
      "schema.json",
      '{"properties":{"state":{"enum":["a"]}}}',
      "state",
      ["a"],
      new Map([["a", { color: "green", description: null, limit: 4 }]]),
    );
    expect(JSON.parse(out ?? "")).toEqual({
      properties: {
        state: {
          enum: ["a"],
          "x-columns": { a: { color: "green", limit: 4 } },
        },
      },
    });
  });
});
