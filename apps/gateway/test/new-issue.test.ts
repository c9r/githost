// A new issue file's placement (src/conversations/new-issue.ts): `state` must be one of the
// project's columns and `parent` an issue the index holds, each refused with its reason; given,
// they're written under the schema's own keys, the parent from the repository's top.
import { describe, expect, it } from "vitest";
import { parentPath, placementFront } from "../src/conversations/new-issue";
import { issueText } from "../src/conversations/shape";

const at = {
  column: "state",
  states: ["todo", "doing", "done"],
  opened: "todo",
  parent: "parent",
  parents: ["projects/web/issues/launch.md"],
};

const refusal = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return "no refusal";
};

describe("placementFront", () => {
  it("puts a new issue in the schema's first column unless a column is asked", () => {
    expect(placementFront({}, at)).toEqual({ state: "todo" });
    expect(placementFront({ state: "doing" }, at)).toEqual({ state: "doing" });
  });

  it("names its parent from the repository's top, under the schema's key", () => {
    expect(
      placementFront(
        { parent: "projects/web/issues/launch.md" },
        { ...at, parent: "epic" },
      ),
    ).toEqual({ state: "todo", epic: "/projects/web/issues/launch.md" });
  });

  it("refuses a state the schema doesn't list, naming its columns", () => {
    expect(refusal(() => placementFront({ state: "blocked" }, at))).toBe(
      "state must be one of this project's columns: todo, doing, done",
    );
    expect(
      refusal(() =>
        placementFront({ state: "todo" }, { ...at, states: [], opened: null }),
      ),
    ).toBe("state can't be set: this project's schema lists no columns");
  });

  it("refuses a parent the index holds no issue at", () => {
    expect(
      refusal(() =>
        placementFront({ parent: "projects/web/issues/nope.md" }, at),
      ),
    ).toBe(
      "no issue at projects/web/issues/nope.md: parent must be an issue file's path in this repository",
    );
  });

  it("writes a front matter the record pass reads back", () => {
    const text = issueText(
      "Ship it",
      "",
      placementFront(
        { state: "doing", parent: "projects/web/issues/launch.md" },
        at,
      ),
    );
    expect(text).toContain("state: doing");
    expect(text).toContain("parent: /projects/web/issues/launch.md");
  });
});

describe("parentPath", () => {
  it("reads a path from the top, a leading / and . or .. resolved", () => {
    expect(parentPath("projects/web/issues/launch.md")).toBe(
      "projects/web/issues/launch.md",
    );
    expect(parentPath("/projects/web/./issues/../issues/launch.md")).toBe(
      "projects/web/issues/launch.md",
    );
  });

  it("refuses what can't be an issue file", () => {
    for (const v of ["projects/web", "../x.md", "https://x/y.md", ""])
      expect(
        refusal(() => parentPath(v)),
        v,
      ).toMatch(/^parent must be/);
  });
});
