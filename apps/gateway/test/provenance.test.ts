// Provenance's blame join (src/code/routes.ts withBlameProvenance): one Repo DO call over at
// most MAX_JOIN distinct commits; past it, `provenance_truncated`.
import { constructed } from "./construct";
import { describe, expect, it } from "vitest";
import { withBlameProvenance } from "../src/code/routes";
import { env, runInDurableObject } from "cloudflare:test";
import { repoStub } from "../src/env";
import type { Repo } from "../src/repo";
import {
  MAX_JOIN,
  PULL_AGENTS_FROM,
  PULL_AGENTS_LATEST,
  PULL_AGENTS_SCAN,
  type ProvRow,
  actorSession,
  provenanceRows,
} from "../src/provenance/store";

const oid = (i: number) => i.toString(16).padStart(40, "0");
const row = (i: number): ProvRow => ({
  agent: `a${i}`,
  agent_id: i,
  kind: "agent",
  owner: "o",
  owner_id: 1,
  session: null,
  session_via: null,
  origin: null,
  at: 0,
  seq: i,
  chain: null,
  ref: null,
});

function blame(n: number) {
  const commits: Record<string, { sessions?: string[] }> = {};
  for (let i = 0; i < n; i++)
    commits[oid(i)] = i === 0 ? { sessions: ["https://agents.example/s"] } : {};
  return { commits, ranges: [] };
}

function stub() {
  const calls: string[][] = [];
  return {
    calls,
    stub: {
      provenance: async (oids: string[]) => (
        calls.push(oids),
        Object.fromEntries(oids.map((o) => [o, row(parseInt(o, 16))]))
      ),
    },
  };
}

describe("blame provenance join", () => {
  it("joins every commit at the cap, in one call", async () => {
    const s = stub();
    const out = await withBlameProvenance(s.stub as never, blame(MAX_JOIN));
    expect(MAX_JOIN).toBe(2000);
    expect(s.calls.length).toBe(1);
    expect(s.calls[0]?.length).toBe(2000);
    expect("provenance_truncated" in out).toBe(false);
    const first = out.commits[oid(0)] as Record<string, unknown>;
    expect(first.sessions).toBeUndefined();
    expect(first.provenance).toEqual({
      pushed_by: { login: "a0", id: 0, type: "Bot", kind: "agent" },
      on_behalf_of: { login: "o", id: 1 },
      chain: [],
      sessions: [{ url: "https://agents.example/s", via: "trailer" }],
    });
  });
  it("one past the cap: still one call of 2000, and provenance_truncated", async () => {
    const s = stub();
    const out = await withBlameProvenance(s.stub as never, blame(MAX_JOIN + 1));
    expect(s.calls.length).toBe(1);
    expect(s.calls[0]?.length).toBe(2000);
    expect(out.provenance_truncated).toBe(true);
    const past = out.commits[oid(MAX_JOIN)] as Record<string, unknown>;
    expect(past.provenance).toBeUndefined();
    expect(past.sessions).toBeUndefined();
  });
});

describe("a pull's agents read its head branch through ref_log(ref, seq), a bounded number of rows", () => {
  it("uses the index in both forms", async () => {
    const stub = await constructed(repoStub(env, `prov-unit-${Date.now()}`));
    await stub.state(); // schema
    await runInDurableObject(stub, (_: Repo, s) => {
      for (const q of [PULL_AGENTS_FROM, PULL_AGENTS_LATEST]) {
        const plan = s.storage.sql
          .exec<{ detail: string }>(
            `EXPLAIN QUERY PLAN ${q}`,
            ...(q === PULL_AGENTS_FROM
              ? ["refs/heads/x", 1, 20]
              : ["refs/heads/x", 20]),
          )
          .toArray()
          .map((r) => r.detail)
          .join("; ");
        expect(plan).toMatch(/ref_log USING INDEX ref_log_ref/);
        expect(q).toContain(`LIMIT ${PULL_AGENTS_SCAN}`);
      }
    });
  });
});

describe("an actor's recorded session", () => {
  const agent = {
    repo: "o/r",
    name: "ada/scribe",
    kind: "agent" as const,
    chain: [],
  };
  it("a session token's bare id becomes the session's run page; a push option's URL stays", () => {
    expect(
      actorSession(
        { ...agent, session: "6de23c2b7b26bd92099d" },
        "https://git.example.com",
      ),
    ).toBe(
      "https://git.example.com/agents/ada/scribe/sessions/6de23c2b7b26bd92099d",
    );
    expect(
      actorSession(
        { ...agent, session: "https://agents.example/s" },
        "https://git.example.com",
      ),
    ).toBe("https://agents.example/s");
    expect(actorSession(agent, "https://git.example.com")).toBeNull();
    // No origin to build a link on: nothing, rather than an id that links nowhere.
    expect(
      actorSession({ ...agent, session: "6de23c2b7b26bd92099d" }, undefined),
    ).toBeNull();
  });
});

describe("the ref that carried a commit, read from what's stored (commit-push-ref)", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const M = "d".repeat(40);
  const ZERO = "0".repeat(40);

  it("names a one-ref push's ref and a landed pull's target, and nothing for a push of several refs", async () => {
    const stub = await constructed(repoStub(env, `prov-ref-${Date.now()}`));
    await stub.state(); // schema
    const { review } = await stub.propose(
      { repo: "pr", name: "ana", kind: "user" },
      {
        target: "refs/heads/main",
        topic: "",
        head: B,
        title: "t",
        description: null,
        reason: "api",
      },
    );
    const refs = await runInDurableObject(stub, (_: Repo, s) => {
      const sql = s.storage.sql;
      const log = (ref: string, n: string, at: number, agent: string) =>
        sql
          .exec<{ seq: number }>(
            "INSERT INTO ref_log (agent, ref, old, new, at, kind, reason) VALUES (?, ?, ?, ?, ?, 'user', 'push') RETURNING seq",
            agent,
            ref,
            ZERO,
            n,
            at,
          )
          .one().seq;
      const pushed = (oid: string, seq: number | null) =>
        sql.exec(
          "INSERT INTO commit_pushes (oid, agent, seq, at) VALUES (?, 'ana', ?, 1)",
          oid,
          seq,
        );
      // One push, one ref: A came in on topic.
      pushed(A, log("refs/heads/topic", A, 100, "ana"));
      // One push, two refs (one time, one agent): B's ref isn't certain.
      log("refs/heads/one", B, 200, "ana");
      pushed(B, log("refs/heads/two", B, 200, "ana"));
      // A merge's commit, recorded with its pack (no seq), landed as the pull on main.
      pushed(M, null);
      sql.exec("UPDATE reviews SET merged_oid = ? WHERE id = ?", M, review.id);
      const rows = provenanceRows(sql, [A, B, M]);
      return [A, B, M].map((o) => {
        const row = rows[o];
        return row === undefined ? "absent" : row.ref;
      });
    });
    expect(refs).toEqual(["refs/heads/topic", null, "refs/heads/main"]);
  });
});
