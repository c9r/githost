import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import type { Checked } from "./live-check.ts";
import {
  checkSealed,
  checkSignedIn,
  guardSignIn,
  witnessed,
  rollBack,
  afterPartial,
  rollbackArgs,
  rolledBackWhy,
  staysWarnings,
  wayBack,
} from "./token-guard.ts";

const pass: Checked = {
  name: "GET /api/v3/user",
  ok: true,
  detail: "200, signed in as githost/live-ops",
};
const fail: Checked = {
  name: "GET /api/v3/user",
  ok: false,
  detail: "HTTP 401",
};

/** Runs the guard over `answers` on a clock that moves only when it waits. */
async function guard(forMs: number, ...answers: Checked[]) {
  let clock = 0;
  let asked = 0;
  const failing = await guardSignIn(
    {
      probe: () => {
        asked += 1;
        return Promise.resolve(answers.shift() ?? pass);
      },
      say: () => undefined,
      now: () => clock,
      wait: (ms) => {
        clock += ms;
        return Promise.resolve();
      },
    },
    { forMs, everyMs: 10 },
  );
  return { failing: failing?.detail, asked };
}

void test("a spent request limit counts neither way, so it can't roll a deploy back", async () => {
  const limited: Checked = {
    name: "GET /api/v3/user",
    ok: false,
    detail: "HTTP 429: slow down",
  };
  assert.deepEqual(await guard(0, limited, fail, limited, pass), {
    failing: undefined,
    asked: 4,
  });
  assert.deepEqual(await guard(0, fail, limited, fail), {
    failing: fail.detail,
    asked: 3,
  });
  assert.deepEqual(
    await guard(0, ...Array.from({ length: 20 }, () => limited)),
    {
      failing: undefined,
      asked: 8,
    },
  );
});

void test("December 17's fault, every token answered 404, still fails it", async () => {
  const gone: Checked = {
    name: "GET /api/v3/user",
    ok: false,
    detail: 'HTTP 404: {"message":"Not Found"}',
  };
  assert.equal((await guard(0, gone, gone)).failing, gone.detail);
});

void test("a pass right after an upload is enough", async () => {
  assert.deepEqual(await guard(0, pass), { failing: undefined, asked: 1 });
});

void test("one failure is asked again, and a pass then holds", async () => {
  assert.deepEqual(await guard(0, fail, pass), {
    failing: undefined,
    asked: 2,
  });
});

void test("two failures in a row fail it", async () => {
  assert.deepEqual(await guard(0, fail, fail), {
    failing: "HTTP 401",
    asked: 2,
  });
});

void test("through the changeover it keeps asking, and a late pair of failures fails it", async () => {
  assert.deepEqual(await guard(100, pass, pass, pass, fail, fail), {
    failing: "HTTP 401",
    asked: 5,
  });
});

void test("failures that never come two in a row hold through the window", async () => {
  assert.deepEqual(await guard(40, fail, pass, fail, pass, pass), {
    failing: undefined,
    asked: 5,
  });
});

void test("rolling back goes the last first, and says what it couldn't", async () => {
  const ran: string[][] = [];
  const { lines, wentBack, stayed } = await rollBack(
    [
      { worker: "w1", version: "v1" },
      { worker: "w2", version: undefined },
      { worker: "w3", version: "v3" },
    ],
    (args) => {
      ran.push(args);
      return Promise.resolve(
        args.includes("w1")
          ? { code: 1, said: "[10000] refused" }
          : { code: 0, said: "" },
      );
    },
  );
  assert.deepEqual(ran, [rollbackArgs("w3", "v3"), rollbackArgs("w1", "v1")]);
  assert.deepEqual(wentBack, ["w3"]);
  assert.deepEqual(stayed, ["w2", "w1"]);
  assert.equal(lines[0], "w3: back on v3");
  assert.match(
    lines[1]!,
    /w2: NOT rolled back, still on this deploy: .*served two when the deploy began, or wasn't live\..*deployments list --worker w2/,
  );
  assert.match(
    lines[2]!,
    /w1: NOT rolled back \(\[10000\] refused\); do it by hand/,
  );
});

void test("the way back is the whole earlier version, its objects at once", () => {
  const args = rollbackArgs("gh-auth", "ffd34183");
  assert.deepEqual(JSON.parse(args[args.indexOf("--versions") + 1]!), [
    { version_id: "ffd34183", percentage: 100 },
  ]);
  assert.equal(
    args[args.indexOf("--durable-objects-code-update-mode") + 1],
    "immediate",
  );
});

void test("a Worker whose migrations the code before can't follow stays, and the others go back", async () => {
  const ran: string[][] = [];
  const back = await rollBack(
    [
      { worker: "gh-auth", version: "v1" },
      { worker: "gh-repo", version: "v2" },
    ],
    (args) => {
      ran.push(args);
      return Promise.resolve({ code: 0, said: "" });
    },
    new Map([["gh-repo", ["apps/repo/migrations/x/0002-gone.sql"]]]),
  );
  assert.deepEqual(ran, [rollbackArgs("gh-auth", "v1")]);
  assert.deepEqual(back.wentBack, ["gh-auth"]);
  assert.deepEqual(back.stayed, ["gh-repo"]);
  assert.match(back.lines[0]!, /^gh-repo: NOT rolled back.*x\/0002-gone\.sql/);
  assert.match(
    (await afterPartial(back, () => Promise.resolve(undefined))) ?? "",
    /^Sign-in works again, with gh-repo still on this deploy/,
  );
  assert.match(
    (await afterPartial(back, () => Promise.resolve(fail))) ?? "",
    /SIGN-IN IS STILL BROKEN .*HTTP 401[\s\S]*Fix forward/,
  );
  assert.equal(
    await afterPartial({ stayed: [] }, () => assert.fail("asked")),
    undefined,
  );
});

void describe("rolledBackWhy", () => {
  void it("says what went back when all of it did", () => {
    assert.equal(
      rolledBackWhy("Sign-in failed", { wentBack: ["b", "a"], stayed: [] }),
      "Sign-in failed, so b, a went back.",
    );
  });
  void it("names what stayed first, and claims no more than went back", () => {
    assert.equal(
      rolledBackWhy("Sign-in failed", { wentBack: ["b"], stayed: ["a"] }),
      "NOT rolled back, still on this deploy: a. Sign-in failed, so b went back.",
    );
    assert.equal(
      rolledBackWhy("Sign-in failed", { wentBack: [], stayed: ["a"] }),
      "NOT rolled back, still on this deploy: a. Sign-in failed.",
    );
  });
});

void describe("wayBack", () => {
  void it("gives the commands last uploaded first, and names each Worker without one earlier version", () => {
    assert.deepEqual(
      wayBack([
        { worker: "gh-auth", version: "v1" },
        { worker: "gh-repo", version: undefined },
        { worker: "gh-web", version: "v2" },
      ]),
      {
        goBack: [rollbackArgs("gh-web", "v2"), rollbackArgs("gh-auth", "v1")],
        leftOut: ["gh-repo"],
      },
    );
  });
});

void describe("checkSealed", () => {
  void it("names the first sealed call refused", async () => {
    const refusedRead = await checkSealed("h", "t", {
      tool: (_h, _t, name) =>
        Promise.resolve(
          name === "read_file"
            ? { ok: false, detail: "The seal's signature doesn't verify" }
            : { ok: true, text: "{}" },
        ),
      lsRemote: () => Promise.resolve({ ok: true, detail: "" }),
    });
    assert.deepEqual(
      [refusedRead.ok, refusedRead.name],
      [false, "MCP read_file githost/program"],
    );
    const refusedGit = await checkSealed("h", "t", {
      tool: () => Promise.resolve({ ok: true, text: "{}" }),
      lsRemote: () => Promise.resolve({ ok: false, detail: "401" }),
    });
    assert.deepEqual(
      [refusedGit.ok, refusedGit.name],
      [false, "git ls-remote githost/program"],
    );
  });
});

void describe("checkSignedIn", () => {
  const ok = (name: string): Promise<Checked> =>
    Promise.resolve({ name, ok: true, detail: "" });
  const bad = (name: string): Promise<Checked> =>
    Promise.resolve({ name, ok: false, detail: "HTTP 401" });
  void it("asks the sealed call only once sign-in answers", async () => {
    const asked: string[] = [];
    const c = await checkSignedIn("h", "t", {
      user: () => {
        asked.push("user");
        return bad("GET /api/v3/user");
      },
      sealed: () => {
        asked.push("sealed");
        return ok("MCP whoami");
      },
    });
    assert.deepEqual(asked, ["user"]);
    assert.equal(c.name, "GET /api/v3/user");
  });
  void it("fails on a refused seal when sign-in holds", async () => {
    const c = await checkSignedIn("h", "t", {
      user: () => ok("GET /api/v3/user"),
      sealed: () => bad("MCP whoami"),
    });
    assert.deepEqual([c.name, c.ok], ["MCP whoami", false]);
  });
});

void describe("witnessed", () => {
  const gone: Checked = {
    name: "GET /api/v3/user",
    ok: false,
    detail: 'HTTP 404: {"message":"Not Found"}',
  };
  const asking = (answer: Checked) => {
    const asked = { n: 0 };
    return {
      asked,
      ask: () => {
        asked.n += 1;
        return Promise.resolve(answer);
      },
    };
  };

  void it("one account in trouble, the witness signing in, counts neither way", async () => {
    const w = asking(pass);
    const probe = witnessed(() => Promise.resolve(gone), w.ask);
    assert.equal(
      (await guard(0, ...(await Promise.all([probe(), probe()])))).failing,
      undefined,
    );
    assert.equal(w.asked.n, 2);
  });

  void it("December 17, every account refused, the witness too, still fails it", async () => {
    const probe = witnessed(
      () => Promise.resolve(gone),
      () => Promise.resolve(gone),
    );
    assert.equal(
      (await guard(0, await probe(), await probe())).failing,
      gone.detail,
    );
  });

  void it("asks the witness only when the deploying account fails, and without one changes nothing", async () => {
    const w = asking(pass);
    assert.equal(
      (await witnessed(() => Promise.resolve(pass), w.ask)()).ok,
      true,
    );
    assert.equal(w.asked.n, 0);
    assert.deepEqual(
      await witnessed(() => Promise.resolve(gone), undefined)(),
      gone,
    );
  });
});

const migration = "apps/auth/migrations/agents/0099-x.sql";

void test("staysWarnings: says nothing when every Worker can go back", () => {
  assert.deepEqual(staysWarnings(new Map(), "gh-auth"), []);
});

void test("staysWarnings: says sign-in can't be mended by going back when the auth Worker stays", () => {
  const lines = staysWarnings(new Map([["gh-auth", [migration]]]), "gh-auth");
  assert.equal(lines.length, 2);
  assert.match(
    lines[0] ?? "",
    /^!! gh-auth can't go back once it's uploaded: it applies apps\/auth/,
  );
  assert.match(
    lines[1] ?? "",
    /^!! gh-auth is where sign-in lives, and nothing will put it back/,
  );
  assert.match(lines[1] ?? "", /readable/);
});

void test("staysWarnings: says the others go back by themselves when only other Workers stay", () => {
  const lines = staysWarnings(
    new Map([["gh-repo", ["apps/repo/migrations/x/0001-y.sql"]]]),
    "gh-auth",
  );
  assert.equal(lines.length, 2);
  assert.match(lines[1] ?? "", /only the other Workers go back by themselves/);
});
