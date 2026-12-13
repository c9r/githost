// A decision file's body read for its parts (src/repo/decision-text.ts), as the web's decision page
// and the show_decision view lay it out: the reason, what each option means, the pages of text.
import { expect, it } from "vitest";
import {
  consequence,
  decisionParts,
  decisionText,
  firstSentence,
  plain,
} from "../src/repo/decision-text";

const BODY = `# Ship the launch on Friday?

The tiles are **warm**, the [battery](https://example.invalid/b) passed, and the docs are current.
Friday gives a quiet weekend.

Second paragraph of the intro.

## friday

Ship Friday at 10:00. planner watches the first hours.

## \`monday\`

- with everyone around
- the same morning

\`\`\`
## not a heading
\`\`\`

## Feedback

Make it Monday.
`;

it("the intro's first paragraph is the reason, in plain text", () => {
  expect(decisionText(BODY).intro).toBe(
    "The tiles are warm, the battery passed, and the docs are current. Friday gives a quiet weekend.",
  );
});

it("each option says what it means: its section's first sentence, matched as written or ignoring case and code marks", () => {
  const t = decisionText(BODY);
  expect(consequence(t, "friday")).toBe("Ship Friday at 10:00.");
  expect(consequence(t, "Friday")).toBe("Ship Friday at 10:00.");
  // A section that opens with a list has no sentence to show.
  expect(consequence(t, "monday")).toBeUndefined();
  expect(consequence(t, "after-the-freeze")).toBeUndefined();
});

it("headings inside code fences aren't sections", () => {
  expect(decisionParts(BODY).sections.map((s) => s.head)).toEqual([
    "friday",
    "monday",
    "Feedback",
  ]);
});

it("the parts page through the intro and each section, list items one each", () => {
  const p = decisionParts(BODY);
  expect(p.intro).toHaveLength(2);
  expect(p.sections[1]?.paragraphs).toEqual([
    "with everyone around",
    "the same morning",
  ]);
  expect(p.sections[2]?.paragraphs).toEqual(["Make it Monday."]);
});

it("a body with no title or sections is all intro", () => {
  expect(decisionText("Just a question.\n").intro).toBe("Just a question.");
  expect(decisionText("").intro).toBeUndefined();
  expect(decisionParts("One.\n\nTwo.").intro).toEqual(["One.", "Two."]);
});

it("plain text and first sentences", () => {
  expect(plain("a `b` *c* __d__ [e](f)")).toBe("a b c d e");
  expect(firstSentence("Ship at 10:00. Then wait.")).toBe("Ship at 10:00.");
  expect(firstSentence("No stop here")).toBe("No stop here");
});
