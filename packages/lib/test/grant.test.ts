import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  choiceBeyond,
  excessOf,
  excessOfToken,
  meetEffort,
  meetModels,
  type Limits,
} from "../src/grant.ts";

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

void describe("the models and effort a grant lets its holder start agents on", () => {
  const limited: Limits = {
    ...held,
    models: ["claude-opus-5-5", "claude-sonnet-5-5"],
    effort: "high",
  };
  void it("is any when left out, as a grant from before them is", () => {
    assert.deepEqual(excessOf(held, limited), []);
    assert.deepEqual(
      excessOf(limited, {
        ...limited,
        models: ["claude-sonnet-5-5"],
        effort: "low",
      }),
      [],
    );
  });

  void it("names a model beyond it, any where it has a list, and a higher effort", () => {
    assert.deepEqual(
      excessOf(limited, {
        ...limited,
        models: ["claude-fable-5-2"],
        effort: "max",
      }),
      [
        "models: claude-fable-5-2 (yours: Opus 5.5 (claude-opus-5-5), Sonnet 5.5 (claude-sonnet-5-5))",
        "max_effort: max (yours: high)",
      ],
    );
    assert.deepEqual(excessOf(limited, held), [
      "models: any (yours: Opus 5.5 (claude-opus-5-5), Sonnet 5.5 (claude-sonnet-5-5))",
      "max_effort: any (yours: high)",
    ]);
    // A level no harness here names can't be placed under the most: refused, never let through.
    assert.deepEqual(excessOf(limited, { ...limited, effort: "hihg" }), [
      "max_effort: hihg (yours: high)",
    ]);
  });

  void it("narrows: what both allow, null taking the other side's", () => {
    assert.deepEqual(meetModels(null, ["a"]), ["a"]);
    assert.deepEqual(meetModels(undefined, undefined), null);
    assert.deepEqual(meetModels(["a", "b"], ["b", "c"]), ["b"]);
    assert.deepEqual(meetModels(["a"], ["c"]), []);
    assert.equal(meetEffort(null, "low"), "low");
    assert.equal(meetEffort("max", "medium"), "medium");
    assert.equal(meetEffort(undefined, null), null);
  });
});

void describe("choiceBeyond", () => {
  const limits = { models: ["claude-sonnet-5-5"], effort: "high" };
  void it("names what a start goes past, and lets nothing named through", () => {
    assert.deepEqual(
      choiceBeyond(limits, { model: "claude-sonnet-5-5", effort: "high" }),
      [],
    );
    assert.deepEqual(choiceBeyond(limits, { model: null, effort: null }), []);
    assert.deepEqual(choiceBeyond(limits, { model: "sonnet", effort: "max" }), [
      "model: sonnet (yours: Sonnet 5.5 (claude-sonnet-5-5))",
      "effort: max (yours: up to high)",
    ]);
    assert.deepEqual(choiceBeyond(limits, { model: null, effort: "hihg" }), [
      "effort: hihg (yours: up to high)",
    ]);
    assert.deepEqual(
      choiceBeyond({ models: [], effort: null }, { model: "x", effort: "max" }),
      ["model: x (yours: none)"],
    );
  });
  void it("is any where the limit is left out", () => {
    assert.deepEqual(choiceBeyond({}, { model: "x", effort: "hihg" }), []);
  });
});

void describe("meetEffort with a level that isn't one", () => {
  void it("narrows to it, never past it, whichever side it's on", () => {
    assert.equal(meetEffort("hihg", "max"), "hihg");
    assert.equal(meetEffort("max", "hihg"), "hihg");
    assert.equal(meetEffort("low", "high"), "low");
    assert.equal(meetEffort(null, "hihg"), "hihg");
    // And nothing is within it.
    assert.deepEqual(
      choiceBeyond({ effort: "hihg" }, { model: null, effort: "low" }),
      ["effort: low (yours: up to hihg)"],
    );
  });
});
