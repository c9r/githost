import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { excessOf, excessOfToken, type Limits } from "../src/grant.ts";

const held: Limits = {
  scopes: { contents: "write", issues: "read" },
  repos: [7, 9],
  refs: ["refs/heads/main"],
  paths: ["docs/"],
  expiresAt: 1_000,
  makesRepos: false,
};

void describe("what a grant allows beyond another", () => {
  void it("is nothing for the same grant or a narrower one", () => {
    assert.deepEqual(excessOf(held, held), []);
    assert.deepEqual(
      excessOf(held, {
        ...held,
        scopes: { contents: "read" },
        repos: [7],
        expiresAt: 999,
      }),
      [],
    );
  });

  void it("names each field that's wider", () => {
    assert.deepEqual(
      excessOf(held, {
        scopes: { issues: "write", secrets: "read" },
        repos: [7, 8],
        refs: ["refs/heads/dev"],
        paths: ["src/"],
        expiresAt: 1_001,
        makesRepos: true,
      }),
      [
        "issues: write (yours: read)",
        "secrets: read (yours: none)",
        "repos: 8",
        "refs: refs/heads/dev (yours: refs/heads/main)",
        "paths: src/ (yours: docs/)",
        "expires_at: 1970-01-01T00:00:01.001Z (yours: 1970-01-01T00:00:01.000Z)",
        "makesRepos: true",
      ],
    );
  });

  void it("fits a path inside a folder held, and no ref pattern but one held", () => {
    const inside = { ...held, paths: ["src/api/"], refs: held.refs };
    assert.deepEqual(excessOf({ ...held, paths: ["src/"] }, inside), []);
    assert.deepEqual(
      excessOf({ ...held, paths: ["src"] }, { ...held, paths: ["src-old/"] }),
      ["paths: src-old/ (yours: src)"],
    );
  });

  void it("counts every repository, every ref, every path and no end as wider than a list or a time", () => {
    assert.deepEqual(
      excessOf(held, {
        scopes: {},
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        makesRepos: false,
      }),
      [
        "repos: all",
        "refs: every ref (yours: refs/heads/main)",
        "paths: every path (yours: docs/)",
        "expires_at: never (yours: 1970-01-01T00:00:01.000Z)",
      ],
    );
  });

  void it("holds a grant to a token whenever either ends, and to everything else it lists", () => {
    const token = { ...held, agentsOrg: null, expiresAt: 1 };
    assert.deepEqual(excessOfToken(token, held), []);
    assert.deepEqual(excessOfToken(token, { ...held, expiresAt: null }), []);
    assert.deepEqual(
      excessOfToken(token, { ...held, repos: "all", expiresAt: null }),
      ["repos: all"],
    );
  });

  void it("lets a token give makesRepos only where it may make repositories itself, as GitHub's rule", () => {
    const making = { ...held, makesRepos: true };
    const token = { ...held, agentsOrg: null, expiresAt: null };
    assert.deepEqual(excessOfToken(token, making), ["makesRepos: true"]);
    assert.deepEqual(
      excessOfToken(
        {
          ...token,
          repos: "all",
          scopes: { ...held.scopes, administration: "write" },
        },
        making,
      ),
      [],
    );
  });

  void it("is only permissions where nothing else is limited", () => {
    const open: Limits = {
      scopes: { contents: "read" },
      repos: "all",
      refs: null,
      paths: null,
      expiresAt: null,
      makesRepos: false,
    };
    assert.deepEqual(excessOf(open, held), [
      "contents: write (yours: read)",
      "issues: read (yours: none)",
    ]);
  });
});

void describe("what a person's token may give", () => {
  const leads = { ...held, scopes: { agents: "write" } } as const;
  void it("includes agents: write only when it manages an organization's agents", () => {
    assert.deepEqual(excessOfToken({ ...held, agentsOrg: null }, leads), [
      "agents: write (yours: none)",
    ]);
    assert.deepEqual(excessOfToken({ ...held, agentsOrg: 5 }, leads), []);
  });
});
