// How much of a status is set strong (lib/status-lead.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { leadEnd } from "../src/lib/status-lead.ts";

const lead = (text: string) => text.slice(0, leadEnd(text));

void test("the first sentence, or the first line when that's shorter", () => {
  assert.equal(
    lead("Merged #801. Photos load at the size they're shown."),
    "Merged #801.",
  );
  assert.equal(
    lead("The 4 GB test push went through"),
    "The 4 GB test push went through",
  );
  assert.equal(
    lead(
      "Checkout works offline\n\nOrders wait on the phone. They send later.",
    ),
    "Checkout works offline",
  );
  assert.equal(lead("Is it faster? Yes."), "Is it faster?");
  assert.equal(
    lead('It says "try again." Nobody does.'),
    'It says "try again."',
  );
  assert.equal(lead(""), "");
});

void test("a stop inside a version, an abbreviation, a path or a link doesn't end it", () => {
  assert.equal(lead("v2.1 is out. Try it."), "v2.1 is out.");
  assert.equal(
    lead("Some stores, e.g. Utrecht, show old hours. Fixing."),
    "Some stores, e.g. Utrecht, show old hours.",
  );
  assert.equal(
    lead(
      "Moved it to notes/alt-text.md and https://shop.harbor.test/a.b?c=d. Next is photos.",
    ),
    "Moved it to notes/alt-text.md and https://shop.harbor.test/a.b?c=d.",
  );
  assert.equal(
    lead("Done in 1.1 seconds, down from 2.4 on tests/a.ts now"),
    "Done in 1.1 seconds, down from 2.4 on tests/a.ts now",
  );
});

void test("a list, a quote or code has none; a heading's line is one", () => {
  for (const t of [
    "- Prices: done\n- Tax: next",
    "1. Prices\n2. Tax",
    "> as asked\nDone.",
    "```\nok\n```",
  ])
    assert.equal(leadEnd(t), 0, t);
  assert.equal(lead("## Where it stands\nAll merged."), "## Where it stands");
});

void test("a first sentence that runs on stops at a clause, and at nothing when it has none", () => {
  const on = "and then the next thing ".repeat(12);
  assert.equal(
    lead(`Found a way to be charged twice on checkout: ${on}.`),
    "Found a way to be charged twice on checkout:",
  );
  assert.equal(leadEnd(`Done: ${on}.`), 0);
  assert.equal(leadEnd(on), 0);
});
