// A pull request's turns are ordered by `at` (pulls/store.ts waitingOn, MAX(at) across comments,
// verdicts and revisions). A Worker's clock doesn't move within synchronous work, so two turns
// in one millisecond would tie; pulls/turns.ts turnAt stamps each one past the pull's last.
// That holds only while every insert of a turn goes through it: this reads the gateway's sources
// and names any insert into those tables whose call doesn't.
import { describe, expect, it } from "vitest";

const sources = import.meta.glob<string>("../src/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});

/** The turn tables' inserts, each with the text of the call it's made in. */
function inserts(): { at: string; call: string }[] {
  const out: { at: string; call: string }[] = [];
  const insert =
    /INSERT(?:\s+OR\s+[A-Z]+)?\s+INTO\s+(?:comments|verdicts|revisions)\b/g;
  for (const [path, text] of Object.entries(sources)) {
    if (path.endsWith(".test.ts")) continue;
    for (const m of text.matchAll(insert)) {
      // The call the SQL is the first argument of: from its `(` to the one that closes it.
      const open = text.lastIndexOf("(", m.index);
      let depth = 0;
      let end = open;
      for (; end < text.length; end++) {
        if (text[end] === "(") depth++;
        else if (text[end] === ")" && --depth === 0) break;
      }
      const line = text.slice(0, m.index).split("\n").length;
      out.push({
        at: `${path.replace(/^\.\.\/src\//, "")}:${line}`,
        call: text.slice(open, end + 1),
      });
    }
  }
  return out;
}

describe("turn order", () => {
  it("every insert of a turn stamps its time with turnAt", () => {
    const all = inserts();
    // The scan finds what it guards: the four turn inserts and revision 1's.
    expect(all.length).toBeGreaterThanOrEqual(5);
    // Revision 1 is the pull request's opening, not a turn: waitingOn counts revisions after it.
    const turns = all.filter(
      (i) => !/INSERT INTO revisions VALUES \(\?, 1,/.test(i.call),
    );
    expect(turns.length).toBe(all.length - 1);
    expect(
      turns.filter((i) => !i.call.includes("turnAt(")).map((i) => i.at),
    ).toEqual([]);
  });
});
