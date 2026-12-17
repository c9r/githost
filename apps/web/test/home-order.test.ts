// Home's "What comes first" from a Project (lib/home/order.ts): its open items in the Project's own
// order, each with its Status by the Project's field, a draft leading to the Project, and what the
// viewer can't read left out.
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Projects from "@githost/repo/projects";
import { onCard, projectOrder } from "../src/lib/home/order-cards.ts";

const person = { id: 1, login: "ines", type: "User" as const };
const facts = (number: number, title: string, state: "open" | "closed") => ({
  repoId: 7,
  owner: "geo",
  repo: "orbit",
  number,
  isPull: false,
  title,
  body: "",
  state,
  stateReason: null,
  merged: false,
  type: null,
  author: person,
  assignees:
    number === 13
      ? [{ id: 2, login: "ines/builder-7", type: "Bot" as const }]
      : [],
  labels: [],
  milestone: null,
  parent: null,
  subIssues: { total: 0, completed: 0 },
  createdAt: 1,
  updatedAt: 1,
  closedAt: state === "closed" ? 1 : null,
});
const item = (
  itemId: number,
  position: number,
  content: Projects.ItemContent,
  todo: boolean,
): Projects.ItemVal => ({
  itemId,
  content,
  creator: person,
  position,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
  values: todo ? [{ fieldId: 9, kind: "option", optionId: "t" }] : [],
});

function framed(
  rows: Projects.ItemVal[],
  after: string | null,
): Projects.FramedItems {
  return {
    project: {
      id: 41,
      ownerId: 3,
      ownerLogin: "geo",
      ownerType: "Organization",
      number: 2,
      title: "Reverse geocoding",
      shortDescription: null,
      readme: null,
      public: false,
      closedAt: null,
      creator: person,
      baseRole: "none",
      folder: null,
      createdAt: 1,
      updatedAt: 1,
    },
    fields: [
      {
        fieldId: 9,
        name: "Status",
        dataType: "single_select",
        position: 1,
        options: [{ id: "t", name: "Todo", color: "GRAY", description: "" }],
        iteration: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    page: { rows, total: rows.length, after },
  } as Projects.FramedItems;
}

void test("a Project's first open items, in its order, with their Status and who's assigned", () => {
  const o = projectOrder(
    framed(
      [
        item(
          1,
          1,
          { type: "Issue", facts: facts(11, "Done already", "closed") },
          false,
        ),
        item(
          2,
          2,
          { type: "Issue", facts: facts(13, "Warm the tile cache", "open") },
          true,
        ),
        item(3, 3, { type: "Redacted" }, false),
        item(
          4,
          4,
          {
            type: "DraftIssue",
            draft: { title: "Price per thousand", body: "", assignees: [] },
          },
          false,
        ),
        item(
          5,
          5,
          { type: "Issue", facts: facts(15, "Radius past 2 km", "open") },
          false,
        ),
        item(
          6,
          6,
          { type: "Issue", facts: facts(17, "Billing cutover", "open") },
          false,
        ),
      ],
      null,
    ),
  );
  assert.ok(o !== undefined);
  assert.equal(o.name, "Reverse geocoding");
  assert.equal(o.href, "/orgs/geo/projects/2");
  assert.deepEqual(
    o.cards.map((c) => [c.title, c.state, c.href]),
    [
      ["Warm the tile cache", "Todo", "/geo/orbit/issues/13"],
      ["Price per thousand", undefined, "/orgs/geo/projects/2"],
      ["Radius past 2 km", undefined, "/geo/orbit/issues/15"],
    ],
  );
  assert.deepEqual(o.cards[0]?.assignees, ["ines/builder-7"]);
  // One more open past the three, and the page was the Project's whole.
  assert.equal(o.more, 1);
  // An agent whose words name #13 in geo/orbit is on the first card; a draft matches nobody.
  const said: Parameters<typeof onCard>[0] = {
    text: "",
    at: 1,
    issue: { repoId: 7, repo: "geo/orbit", number: 13 },
  };
  const first = o.cards.at(0);
  const second = o.cards.at(1);
  assert.ok(first !== undefined && second !== undefined);
  assert.equal(onCard(said, first), true);
  assert.equal(onCard(said, second), false);
});

void test("a Project longer than the page read doesn't say how many more; one with nothing open is no order", () => {
  const long = projectOrder(
    framed(
      [
        item(
          2,
          2,
          { type: "Issue", facts: facts(13, "Warm the tile cache", "open") },
          false,
        ),
      ],
      "c1",
    ),
  );
  assert.equal(long?.more, undefined);
  assert.equal(
    projectOrder(
      framed(
        [
          item(
            1,
            1,
            { type: "Issue", facts: facts(11, "Done", "closed") },
            false,
          ),
        ],
        null,
      ),
    ),
    undefined,
  );
});
