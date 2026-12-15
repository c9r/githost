// A page's Markdown bodies as HTML (src/bodies.ts): what each body might link, and the three calls
// at most that render a page of them, with the engine's own fixture as the render's answer.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CodeActions } from "@githost/engine/contract";
import MARKDOWN from "../../../apps/repo/test/fixtures/packs/code-markdown.json" with { type: "json" };
import {
  BOUNDS,
  SUGGESTION_MARK,
  bodiesHtml,
  candidates,
  suggestionSegments,
  type BodyPorts,
} from "../src/bodies.ts";
import { world } from "./fakes.ts";

type Params = CodeActions["markdown"]["params"];

/** Ports over rest's directory, with link facts and the render faked; every call recorded. */
function ports(
  exist: Record<number, boolean> = {},
  render: (p: Params) => string[] = (p) => p.docs.map((d) => `<p>${d}</p>`),
) {
  const w = world();
  const calls: { linkFacts: number[][]; markdown: Params[] } = {
    linkFacts: [],
    markdown: [],
  };
  const p: BodyPorts = {
    directory: w.deps.directory,
    linkFacts: (numbers) => {
      calls.linkFacts.push([...numbers]);
      return Promise.resolve({
        issues: numbers
          .filter((n) => n in exist)
          .map((n) => ({ number: n, pull: exist[n] ?? false })),
      });
    },
    markdown: (params) => {
      calls.markdown.push(params);
      return Promise.resolve({ html: render(params) });
    },
  };
  const made = () =>
    w.counts.d1 + calls.linkFacts.length + calls.markdown.length;
  return { p, calls, counts: w.counts, made };
}

const HERE = { full: "hubber/web" };

void describe("what a body might link", () => {
  void test("issue numbers here, logins and commit ids; code is not prose", () => {
    assert.deepEqual(
      candidates(
        "Fixes #3 and hubber/web#4, not other/repo#5; @mona. thanks, see abcdef1, ask @Mona/Helper. `#9 @x 1234567`\n```\n#10\n```",
        "hubber/web",
      ),
      {
        numbers: [3, 4],
        logins: ["mona", "Mona", "mona/helper", "hubber/mona", "hubber/Mona"],
        // `@Mona/Helper` tells the agent; `Mona` is there to link it to when there's no such agent.
        told: ["mona", "mona/helper", "hubber/mona"],
        teams: [],
        shas: ["abcdef1"],
      },
    );
  });

  void test("an email, a path and a word aren't mentions or references", () => {
    assert.deepEqual(
      candidates("me@example.com a/b#1 x#2 deadbeefcafe-x", "o/r"),
      { numbers: [], logins: [],
        told: [], teams: [], shas: [] },
    );
  });

  void test("the owner's teams: `@owner/slug` in any case, not another org's, not in code", () => {
    const c = candidates(
      "cc @Hubber/Core-Team. and @hubber/design, @other/core, `@hubber/ops`",
      "hubber/web",
    );
    assert.deepEqual(c.teams, ["core-team", "design"]);
    // The same text still offers them as agents' logins: the directory says which they are.
    assert.ok(c.logins.includes("hubber/core-team"));
  });

  void test("each kind is capped per text", () => {
    const many = Array.from({ length: 30 }, (_, i) => `#${i + 1} @u${i}`).join(
      " ",
    );
    const c = candidates(many, "o/r");
    assert.equal(c.numbers.length, 20);
    assert.equal(c.logins.length, 40);
  });

  void test("a suggestion block cuts a body; other fences stay whole", () => {
    assert.deepEqual(
      suggestionSegments("a\n```suggestion\nnew\n```\nb\n```ts\nx\n```\nc"),
      ["a", "b\n```ts\nx\n```\nc"],
    );
    assert.deepEqual(suggestionSegments("plain"), ["plain"]);
  });
});

void describe("a page of bodies", () => {
  void test("all empty: no call at all", async () => {
    const w = ports();
    assert.deepEqual(await bodiesHtml(w.p, HERE, ["", null, undefined, " "]), [
      "",
      "",
      "",
      "",
    ]);
    assert.equal(w.made(), 0);
  });

  void test("nothing to look up: the render alone", async () => {
    const w = ports();
    assert.deepEqual(await bodiesHtml(w.p, HERE, ["hello", null]), [
      "<p>hello</p>",
      "<p></p>",
    ]);
    assert.deepEqual([w.calls.linkFacts, w.counts.d1], [[], 0]);
    assert.deepEqual(w.calls.markdown, [
      { docs: ["hello", ""], refs: { issues: {}, accounts: {} } },
    ]);
  });

  void test("every body's references in one of each call, within the bound", async () => {
    const w = ports({ 3: false, 4: true });
    await bodiesHtml(w.p, HERE, [
      "Fixes #3, thanks @mona and @octo-org, @mona/helper and @MONA/old",
      "See #4 and #5, and abcdef1; @nobody",
      "again #3 @MONA",
    ]);
    assert.ok(w.made() <= BOUNDS.bodiesHtml);
    assert.equal(w.made(), 3);
    assert.deepEqual(w.calls.linkFacts, [[3, 4, 5]]);
    assert.deepEqual(
      w.calls.markdown.map((m) => [m.refs, m.shas]),
      [
        [
          {
            issues: { "3": false, "4": true },
            accounts: {
              mona: "User",
              "octo-org": "Organization",
              "mona/helper": "Bot",
            },
          },
          ["abcdef1"],
        ],
      ],
    );
  });

  void test("the engine's fixture: the call web makes is the one repo replays", async () => {
    const req = MARKDOWN.request.params;
    const w = ports({ 12: false }, () => MARKDOWN.response.value.html);
    // The fixture's repository and its one person, as this world's directory has them.
    const html = await bodiesHtml(
      w.p,
      { full: "hubber/web" },
      req.docs.map((d: string) => d.replace("@rhea", "@mona")),
    );
    assert.deepEqual(html, MARKDOWN.response.value.html);
    assert.deepEqual(
      w.calls.markdown.map((m) => [m.shas, m.refs?.issues]),
      [[req.shas, req.refs.issues]],
    );
  });

  void test("a bare @name in its owner's repository is looked up as the owner's agent too", async () => {
    const w = ports();
    await bodiesHtml(w.p, { full: "mona/kiosk" }, ["ask @helper"]);
    assert.deepEqual(
      w.calls.markdown.map((m) => m.refs?.accounts),
      [{ "mona/helper": "Bot" }],
    );
    assert.equal(w.counts.d1, 1);
  });

  void test("suggestion segments render in the one call and come back joined by the mark", async () => {
    const w = ports();
    const html = await bodiesHtml(w.p, HERE, [
      "before\n```suggestion\nx\n```\nafter",
      "plain",
    ]);
    assert.deepEqual(
      w.calls.markdown.map((m) => m.docs),
      [["before", "after", "plain"]],
    );
    assert.deepEqual(html, [
      `<p>before</p>${SUGGESTION_MARK}<p>after</p>`,
      "<p>plain</p>",
    ]);
  });

  void test("a body past what the render answers is undefined, for the page to show as text", async () => {
    const w = ports({}, (p) => p.docs.slice(0, 1).map(() => "<p>1</p>"));
    assert.deepEqual(await bodiesHtml(w.p, HERE, ["one", "two"]), [
      "<p>1</p>",
      undefined,
    ]);
  });

  void test("a refusal is thrown as it came, so a front's grant retry sees it", async () => {
    const w = ports();
    const refused = new Error("grant-pending");
    w.p.markdown = () => Promise.reject(refused);
    await assert.rejects(bodiesHtml(w.p, HERE, ["x"]), refused);
  });
});
