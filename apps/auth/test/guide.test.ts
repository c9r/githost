// A role's guide as it's assembled (src/guide/guide.ts): `.githost/config` parsed as config.rs
// parses it, the roles folder and the transcripts it says, CLAUDE.md's imports, and the cut at
// GUIDE_MAX on a line.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  GUIDE_MAX,
  assemble,
  capped,
  importsOf,
  parseConfig,
  rolesOf,
  transcriptsOf,
} from "../src/guide/guide.ts";
import { PLATFORM_GUIDE } from "../src/guide/platform-guide.ts";

void describe("the config", () => {
  void it("reads keys, lists, quotes, comments and one nested level, as config.rs does", () => {
    assert.deepEqual(
      parseConfig(
        '# Places\n---\nstatus: [STATUS.md, README.md]\nissues:\n  - issues/\n  - "tasks/" # two\nprojects:\n  include: ["**"]\n  exclude:\n    - design/system\nroles: \'crew\'\n',
      ),
      {
        keys: {
          status: ["STATUS.md", "README.md"],
          issues: ["issues/", "tasks/"],
          projects: { include: ["**"], exclude: ["design/system"] },
          roles: "crew",
        },
      },
    );
  });

  void it("refuses what it doesn't read, naming the line", () => {
    for (const [text, error] of [
      ["status: a\nstatus: b\n", "line 2: status is given twice"],
      ["status: *anchor\n", "line 1: a value can't start with * (quote it)"],
      ["a: x\n---\nb: y\n", "line 2: one document only"],
      [
        "  nested: x\n",
        "line 1: only projects:, board: and builtins: have nested keys",
      ],
      ["just words\n", "line 1: expected `key: value`"],
      ["issues: [a/, b/\n", "line 1: a list closes with ] on the same line"],
    ] as const)
      assert.deepEqual(parseConfig(text), { error });
  });

  void it("keeps roles in `roles` unless it names a plain relative folder", () => {
    assert.equal(rolesOf({ keys: {} }), "roles");
    assert.equal(rolesOf(parseConfig("roles: ./crew/\n")), "crew");
    assert.equal(rolesOf(parseConfig("roles: team/roles\n")), "team/roles");
    for (const bad of ["roles: ../up\n", "roles: /abs\n", "roles: [a, b]\n"])
      assert.equal(rolesOf(parseConfig(bad)), "roles", bad);
    assert.equal(rolesOf(parseConfig("roles: a\nroles: b\n")), "roles");
  });
});

void describe("transcripts", () => {
  void it("are kept unless `transcripts: off`, for `transcripts_days` whole days at most 3650", () => {
    const of = (text: string) => transcriptsOf(parseConfig(text));
    assert.deepEqual(transcriptsOf({ keys: {} }), { keep: true, days: null });
    assert.deepEqual(of("transcripts: off\n"), { keep: false, days: null });
    assert.deepEqual(of("transcripts: keep\ntranscripts_days: 7\n"), {
      keep: true,
      days: 7,
    });
    assert.deepEqual(of("transcripts_days: '30'\n"), { keep: true, days: 30 });
    assert.deepEqual(of("transcripts_days: 99999\n"), {
      keep: true,
      days: 3650,
    });
    for (const bad of ["0", "-1", "1.5", "soon"])
      assert.deepEqual(of("transcripts_days: " + bad + "\n"), {
        keep: true,
        days: null,
      });
    // A config that doesn't parse says nothing, `off` included.
    assert.deepEqual(of("transcripts: off\ntranscripts: off\n"), {
      keep: true,
      days: null,
    });
  });
});

void describe("the guide", () => {
  void it("takes CLAUDE.md's root-relative imports outside fences, at most 4", () => {
    assert.deepEqual(
      importsOf(
        "@a.md\n```\n@fenced.md\n```\n  @./b.md  \n@../up.md\n@/abs.md\n@a.md\nsee @c.md\n@d.md\n@e.md\n@f.md\n",
      ),
      ["a.md", "b.md", "d.md", "e.md"],
    );
  });

  void it("is the role, githost's section, then CLAUDE.md with its imports in place", () => {
    const guide = assemble({
      role: "lead",
      program: "mona/program",
      commit: "1".repeat(40),
      rolePath: "roles/lead.md",
      roleText: "# Lead\n\n",
      claude: "# Program\n@notes.md\n@missing.md\n",
      imports: new Map([
        ["notes.md", "Notes.\n"],
        ["missing.md", null],
      ]),
    });
    assert.equal(
      guide.text,
      "# Lead\n\n" +
        PLATFORM_GUIDE.trimEnd() +
        "\n\n# Program\nNotes.\n@missing.md\n",
    );
    assert.deepEqual(guide.files, ["roles/lead.md", "CLAUDE.md", "notes.md"]);
    assert.equal(guide.cut, false);
  });

  void it("is cut on a line at GUIDE_MAX, saying where the rest is", () => {
    const guide = assemble({
      role: "lead",
      program: "mona/program",
      commit: "1".repeat(40),
      rolePath: "roles/lead.md",
      roleText: "line\n".repeat(GUIDE_MAX / 4),
      claude: null,
      imports: new Map(),
    });
    assert.equal(guide.cut, true);
    assert.ok(new TextEncoder().encode(guide.text).length <= GUIDE_MAX);
    assert.match(
      guide.text,
      /line\n\n\[githost: this guide was cut at 64 KB\. The rest is in mona\/program at 111111111111: roles\/lead\.md\.\]$/,
    );
    // A cut never leaves half a character.
    const { text } = capped("é".repeat(10), 10, "!");
    assert.equal(text.includes("�"), false);
  });
});
