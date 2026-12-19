// POST /commits (commits-ops.ts): file edits made into one commit by commit.wasm, its pack stored
// through the engine, and the branch moved through RefsOps.apply in one transaction. Each refusal
// ends what it held (the reservation released, a stored pack garbage). The world is collab-world's.
import * as Acts from "../src/acts/acts.ts";
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actOf } from "./fixtures/acts.ts";
import type {
  CodeAction,
  CodeActions,
  CodeGranted,
} from "@githost/engine/contract";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { credentialHash } from "@githost/lib/claims-cache";
import { parseCommit } from "../src/commits/commits-http.ts";
import * as CommitsOps from "../src/commits/commits-ops.ts";
import * as CommitsSave from "../src/commits/commits-save.ts";
import * as CommitsStage from "../src/commits/commits-stage.ts";
import { blobPackBytes } from "../src/commits/blob-pack.ts";
import type * as Commits from "../src/commits/commits.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import { planClone } from "../src/packs/plan.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import * as RecordProjects from "../src/record/record-projects.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../src/repo/can.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import { pathGate, heldScope, type PathScope } from "../src/repo/path-gate.ts";
import type * as Repo from "../src/repo/repo.ts";
import type { HooksService } from "@githost/hooks/client";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Claims } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import {
  OTHER,
  OWNER,
  acting,
  eventTypes,
  withCollab,
} from "./fixtures/collab-world.ts";
import * as WatchesOps from "../src/watches/watches-ops.ts";

type Rows = [name: string, mode: number, oid: string][];

interface World {
  readonly access: Repo.ContextAccess;
  /** The engine's calls: `dirs <commit>` and `put <key>`. */
  readonly calls: string[];
  readonly tenant: string[];
  /** The root directory's rows by commit, as the engine would read them. */
  readonly roots: Map<string, Rows>;
  /** Commits stored that no tip of this repository reaches. */
  readonly strangers: Set<string>;
  /** Files by `<commit>:<path>`, as the engine's contents reads them. */
  readonly files: Map<string, { oid: string; mode: string; text: Uint8Array }>;
  /** The engine's merge3 answers, in turn, and what each was asked with. */
  readonly merges: CodeActions["merge3"]["answer"][];
  readonly merged: { params: Engine.Params; keys: readonly string[] }[];
}

function world(
  base: Repo.ContextAccess,
  onPut: (key: string) => void = () => undefined,
): World {
  const calls: string[] = [];
  const tenant: string[] = [];
  const roots = new Map<string, Rows>();
  const strangers = new Set<string>();
  const files: World["files"] = new Map();
  const merges: CodeActions["merge3"]["answer"][] = [];
  const merged: { params: Engine.Params; keys: readonly string[] }[] = [];
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(granted: CodeGranted, action: CodeAction, params: Engine.Params) {
      if (action === "contents") {
        const path = String(params["path"]);
        const f = files.get(String(params["commit"]) + ":" + path);
        return Promise.resolve(
          f === undefined
            ? { ok: false, status: 404, message: "no such path" }
            : {
                ok: true,
                value: {
                  type: "file",
                  oid: f.oid,
                  mode: f.mode,
                  content: btoa(String.fromCharCode(...f.text)),
                } as T,
              },
        );
      }
      if (action === "merge3") {
        merged.push({ params, keys: granted.scope.keys });
        const next = merges.shift();
        if (next === undefined)
          return Promise.reject(new Error("an unexpected merge"));
        return Promise.resolve({ ok: true, value: next as T });
      }
      if (action === "reach") {
        const oid = String(params["oid"]);
        const found: CodeActions["reach"]["answer"] = {
          kind: roots.has(oid) ? "commit" : null,
          known: !strangers.has(oid),
          forward: null,
        };
        return Promise.resolve({ ok: true, value: found as T });
      }
      if (action !== "dirs")
        return Promise.reject(new Error("unexpected engine call: " + action));
      const commit = String(params["commit"]);
      const asked = params["dirs"];
      const dirs = Array.isArray(asked) ? asked.map(String) : [];
      calls.push("dirs " + commit);
      const root = roots.get(commit);
      const answer: Engine.Answer<CodeActions["dirs"]["answer"]> =
        root === undefined
          ? { ok: false, status: 404, message: "commit not found" }
          : {
              ok: true,
              value: {
                dirs: Object.fromEntries(
                  // A folder below the root is `roots`' `<commit>:<folder>`, where a test sets one.
                  dirs.map((d) => [
                    d,
                    d === "" ? root : (roots.get(commit + ":" + d) ?? null),
                  ]),
                ),
              },
            };
      // The fake's answer is the engine's JSON for dirs, which the caller types.
      return Promise.resolve(answer as Engine.Answer<T>);
    },
    putPack(_granted, key, pack, index) {
      // Every commit's pack comes with its index: a version 2 index of as many objects, naming the
      // pack's own checksum (crates/commit checks it byte for byte against git index-pack's).
      const view = new DataView(
        index.buffer,
        index.byteOffset,
        index.byteLength,
      );
      const objects = new DataView(pack.buffer, pack.byteOffset).getUint32(8);
      const same = (a: Uint8Array, b: Uint8Array): boolean =>
        a.length === b.length && a.every((x, i) => x === b[i]);
      if (
        view.getUint32(0) !== 0xff744f63 ||
        view.getUint32(4) !== 2 ||
        view.getUint32(8 + 255 * 4) !== objects ||
        !same(
          index.subarray(index.length - 40, index.length - 20),
          pack.subarray(pack.length - 20),
        )
      )
        return Promise.reject(new Error("a pack put without its index"));
      calls.push("put " + key);
      onPut(key);
      return Promise.resolve();
    },
  };
  const { context } = base;
  return {
    calls,
    tenant,
    roots,
    strangers,
    files,
    merges,
    merged,
    access: {
      ...base,
      context: {
        ...context,
        ports: {
          ...context.ports,
          engine,
          tenant: {
            ...context.ports.tenant,
            reserve: async (_t, r) => {
              tenant.push("reserve " + String(r.bytes));
              return { ok: true, reservationId: "res-1", warnings: [] };
            },
          },
        },
      },
    },
  };
}

function owner(scopes: PathScope[] = []): CanAnswer {
  return {
    role: scopes.length > 0 ? "write" : "admin",
    inside: true,
    subject: {
      accountId: OWNER,
      ownerId: null,
      login: "octo",
      kind: "user",
      chain: [],
      app: null,
      via: null,
      viaApp: null,
    },
    pushes: true,
    withheld: [],
    bypass: null,
    skipped: [],
    act: actOf(OWNER, null, {
      login: "octo",
      role: scopes.length > 0 ? "write" : "admin",
    }),
    teams: [],
    on: () => null,
    refs: [],
    paths: pathGate(scopes),
  };
}

const enc = new TextEncoder();

const edit = (
  path: string,
  content: string | null,
  base?: string | null,
): Commits.Edit => ({
  path,
  content: content === null ? null : enc.encode(content),
  ...(base !== undefined ? { base } : {}),
});

/** Git's id for an object of `kind`: sha1 over `<kind> <length>\0` and the bytes. */
async function objectOid(kind: string, body: Uint8Array): Promise<string> {
  const head = enc.encode(kind + " " + String(body.length) + "\0");
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  const digest = await crypto.subtle.digest("SHA-1", all);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** A tree of one entry, as git writes it: `<mode in octal> <name>\0` and the id's 20 bytes. */
const treeOid = (mode: number, name: string, oid: string): Promise<string> => {
  const head = enc.encode(mode.toString(8) + " " + name + "\0");
  const id = Uint8Array.from(oid.match(/../g) ?? [], (h) => parseInt(h, 16));
  const body = new Uint8Array(head.length + id.length);
  body.set(head);
  body.set(id, head.length);
  return objectOid("tree", body);
};

async function refused(p: Promise<unknown>): Promise<{
  status: number;
  type: string | undefined;
  message: string;
}> {
  try {
    await p;
  } catch (error) {
    if (error instanceof HttpError)
      return { status: error.status, type: error.type, message: error.message };
    throw error;
  }
  throw new Error("expected a refusal");
}

const settles = (access: Repo.ContextAccess): number[] =>
  access.context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = 'packs/settle' ORDER BY messageId",
    )
    .toArray()
    .map((r) => (JSON.parse(r.payload) as { bytes: number }).bytes);

const tipOf = (
  access: Repo.ContextAccess,
  branch = "main",
): string | undefined =>
  RefsSql.select(access.context.sql, "refs/heads/" + branch)?.oid;

/** The first commit, of README.md, in an empty repository; its root's rows noted for the engine. */
async function first(w: World): Promise<Commits.Committed> {
  const c = await CommitsOps.commitFiles(w.access, owner(), {
    branch: "main",
    expect: null,
    message: "Start\n",
    edits: [edit("README.md", "# web\n")],
  });
  const blob = c.blobs["README.md"];
  if (blob === undefined) throw new Error("no blob for README.md");
  w.roots.set(c.commit, [["README.md", 0o100644, blob]]);
  return c;
}

describe("POST /commits", () => {
  it("secret scanning: a commit from files holding a githost credential, in a file or its message, is refused whole before anything is stored, and the holder's Account is sent its hash", async () => {
    // Made up: the shape of a token, no real one.
    const token = `ghp_${"A".repeat(43)}.1.${String(OTHER)}`;
    const sent: unknown[] = [];
    const spy = vi
      .spyOn(env.CredentialLeakedQueue, "sendBatch")
      .mockImplementation(async (messages) => {
        sent.push(...[...messages].map((m) => m.body));
        return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      });
    onTestFinished(() => spy.mockRestore());
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const inFile = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          expect: one.commit,
          message: "Config\n",
          edits: [edit("config/env.txt", `KEY=${token}\n`)],
        }),
      );
      const inMessage = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          expect: one.commit,
          message: `Config\n\nwith ${token}\n`,
          edits: [edit("config/env.txt", "KEY=\n")],
        }),
      );
      return { one, inFile, inMessage, tip: tipOf(w.access), calls: w.calls };
    });
    expect(out.inFile).toMatchObject({ status: 422, type: "credential-found" });
    expect(out.inFile.message).toContain("in config/env.txt");
    expect(out.inMessage.message).toContain("in its message");
    for (const r of [out.inFile, out.inMessage])
      expect(r.message).not.toContain(token);
    // Nothing stored after the first commit, and the branch where it was.
    expect(out.calls.filter((c) => c.startsWith("put "))).toHaveLength(1);
    expect(out.tip).toBe(out.one.commit);
    const hash = await credentialHash(token);
    expect(sent).toEqual([
      expect.objectContaining({
        kind: "credential-leaked",
        accountId: OTHER,
        hashes: [hash],
      }),
      expect.objectContaining({
        kind: "credential-leaked",
        accountId: OTHER,
        hashes: [hash],
      }),
    ]);
    expect(JSON.stringify(sent)).not.toContain(token);
  });

  it("makes an empty repository's first branch its default for an administrator, and for nobody else", async () => {
    const after = (by: ReturnType<typeof owner>) =>
      withCollab(async (base) => {
        const w = world(base);
        await CommitsOps.commitFiles(w.access, by, {
          branch: "trunk",
          expect: null,
          message: "Start\n",
          edits: [edit("README.md", "# web\n")],
        });
        return w.access.context.entity.defaultBranch;
      });
    expect(await after(owner())).toBe("trunk");
    expect(await after({ ...owner(), role: "write" })).toBe("main");
    expect(await after({ ...owner(), refs: [["refs/heads/trunk"]] })).toBe(
      "main",
    );
  });

  it("writes a commit can() let past its branch's rule to the audit log with it, and nothing for one it didn't", async () => {
    const caller: Claims = {
      kind: "user",
      id: OWNER,
      login: "octo",
      owner: null,
      chain: [],
      token: null,
      grantVersion: null,
      credential: { kind: "signed-in" },
      session: null,
    };
    const skips = (by: CanAnswer) =>
      withCollab(async (base) => {
        const w = world(base);
        const access = { ...w.access, claims: caller };
        await CommitsOps.commitFiles(access, by, {
          branch: "main",
          expect: null,
          message: "Start\n",
          edits: [edit("README.md", "# web\n")],
        });
        return AuditSql.selectAfter(access.context.sql, 0, 50)
          .map((e) => e.entry)
          .filter((e) => e.what === "bypass")
          .map((e) => [e.by?.id, e.after]);
      });
    const past = await skips({
      ...owner(),
      bypass: "refs/heads/main",
      skipped: ["pull_request"],
    });
    expect(past).toHaveLength(1);
    expect(past[0]?.[0]).toBe(OWNER);
    expect(past[0]?.[1]).toMatchObject({
      ref: "refs/heads/main",
      skipped: ["pull_request"],
      pull: null,
    });
    expect(await skips(owner())).toEqual([]);
  });

  it("makes the first commit of an empty repository, then one on it against the file's base", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const readme = one.blobs["README.md"];
      const two = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        message: "Edit README.md\n",
        edits: [edit("README.md", "# web\n\nMore.\n", readme)],
      });
      return {
        one,
        two,
        tip: tipOf(w.access),
        calls: w.calls,
        tenant: w.tenant,
        packs: w.access.context.sql
          .exec<{ key: string }>("SELECT key FROM packs ORDER BY at, key")
          .toArray().length,
        settles: settles(w.access),
        events: eventTypes(w.access).filter((t) => t === "refs.pushed"),
        // As a push: the payer's Tenant gets each commit on its feed, and pushed_at moves.
        feed: w.access.context.sql
          .exec<{ event: string }>(
            "SELECT event FROM replication_out WHERE dest LIKE 'tenant:%' ORDER BY seq",
          )
          .toArray()
          .map((r) => JSON.parse(r.event) as { type: string; kind?: string })
          .filter((e) => e.type === "feed/event" && e.kind === "refs.pushed")
          .length,
        pushedAt: w.access.context.sql
          .exec<{ pushedAt: number | null }>(
            "SELECT pushed_at AS pushedAt FROM repo",
          )
          .one().pushedAt,
        reasons: w.access.context.sql
          .exec<{ reason: string }>("SELECT reason FROM ref_log ORDER BY seq")
          .toArray()
          .map((r) => r.reason),
      };
    });
    expect(out.one.old).toBeNull();
    expect(out.one.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(out.two.old).toBe(out.one.commit);
    expect(out.tip).toBe(out.two.commit);
    expect(out.feed).toBe(2);
    expect(out.pushedAt).toBeGreaterThan(0);
    // The first has no parent to read; the second reads its root at the first.
    expect(out.calls.map((c) => c.split(" ")[0])).toEqual([
      "put",
      "dirs",
      "put",
    ]);
    expect(out.calls[1]).toBe("dirs " + out.one.commit);
    expect(out.tenant).toEqual(["reserve 6", "reserve 13"]);
    expect(out.packs).toBe(2);
    expect(out.settles.every((b) => b > 0)).toBe(true);
    expect(out.events).toHaveLength(2);
    expect(out.reasons).toEqual(["push", "push"]);
  });

  it("commits a file uploaded before it, by its staged id: the tree names its blob, its pack is recorded as the commit's and its bytes settled, once (#286)", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      const ctx = w.access.context;
      const big = enc.encode("a large upload\n".repeat(7_000));
      const blob = await objectOid("blob", big);
      const staged = await CommitsStage.stage(ctx, owner(), big.length);
      // Not yet named: no commit may take it.
      const early = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "Add\n",
          edits: [
            {
              path: "assets/big.txt",
              content: null,
              staged: staged.id,
              base: null,
            },
          ],
        }),
      );
      CommitsStage.stored(ctx, owner(), staged.id, blob);
      const again = await refused(
        Promise.resolve().then(() =>
          CommitsStage.stored(ctx, owner(), staged.id, blob),
        ),
      );
      const c = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        message: "Add assets/big.txt\n",
        edits: [
          {
            path: "assets/big.txt",
            content: null,
            staged: staged.id,
            base: null,
          },
        ],
      });
      const twice = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "Add it again\n",
          edits: [
            {
              path: "assets/copy.txt",
              content: null,
              staged: staged.id,
              base: null,
            },
          ],
        }),
      );
      const tooBig = await refused(
        CommitsStage.stage(ctx, owner(), CommitsStage.MAX_STAGED_BYTES + 1),
      );
      return {
        blob,
        staged,
        early,
        again,
        twice,
        tooBig,
        named: c.blobs["assets/big.txt"],
        packs: ctx.sql
          .exec<{ key: string; objects: number; bytes: number }>(
            "SELECT key, objects, bytes FROM packs WHERE key = ?",
            staged.key,
          )
          .toArray(),
        receives: ctx.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM receives WHERE id = ?",
            staged.id,
          )
          .one().n,
        tenant: w.tenant,
        settles: settles(w.access),
        size: big.length,
      };
    });
    expect(out.early).toMatchObject({ status: 409, type: "gone" });
    expect(out.again.status).toBe(409);
    expect(out.named).toBe(out.blob);
    expect(out.staged.bytes).toBe(blobPackBytes(out.size));
    expect(out.tenant).toContain("reserve " + String(out.staged.bytes));
    expect(out.packs).toEqual([
      { key: out.staged.key, objects: 1, bytes: out.staged.bytes },
    ]);
    expect(out.receives).toBe(0);
    expect(out.settles).toContain(out.staged.bytes);
    expect(out.twice).toMatchObject({ status: 409, type: "gone" });
    expect(out.tooBig.status).toBe(422);
  });

  it("refuses an upload in which secret scanning found a githost token: its receive ended and its pack garbage (#286)", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      const ctx = w.access.context;
      const staged = await CommitsStage.stage(ctx, owner(), 1_000);
      const error = await refused(
        CommitsStage.refuseLeaked(
          w.access,
          owner(),
          staged.id,
          [{ account: OTHER, hash: "a".repeat(64) }],
          false,
        ).then((e) => {
          throw e;
        }),
      );
      return {
        error,
        receives: ctx.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM receives WHERE id = ?",
            staged.id,
          )
          .one().n,
        garbage: ctx.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM pack_garbage WHERE key = ?",
            staged.key,
          )
          .one().n,
      };
    });
    expect(out.error.status).toBe(422);
    expect(out.error.message).toContain(
      "Secret scanning refused an upload: it holds a githost credential, and none of it was kept (in the uploaded file).",
    );
    expect(out.receives).toBe(0);
    expect(out.garbage).toBe(1);
  });

  it("marks a commit's pack as overlapping the listed ones, with the repack that clears it queued", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const { sql } = w.access.context;
      const one = await first(w);
      const repacks = (): number =>
        sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'packs/repack'")
          .toArray().length;
      const alone = { packs: PacksSql.select(sql), repacks: repacks() };
      // The same bytes at another path: the second pack holds README.md's blob again.
      await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        expect: one.commit,
        message: "Copy README.md\n",
        edits: [edit("COPY.md", "# web\n")],
      });
      const packs = PacksSql.select(sql);
      return { alone, packs, repacks: repacks(), stream: planClone(packs) };
    });
    // The first pack has nothing to overlap, so a clone streams it.
    expect(out.alone.packs.map((p) => p.duplicates)).toEqual([0]);
    expect(out.alone.repacks).toBe(0);
    expect(out.packs.map((p) => p.duplicates)).toEqual([0, 1]);
    expect(out.repacks).toBe(1);
    expect(out.stream).toBeUndefined();
  });

  it("refuses a file changed since its base, naming it, and releases the reservation without storing", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      const before = w.calls.length;
      const r = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "x\n",
          edits: [edit("README.md", "stale\n", "f".repeat(40))],
        }),
      );
      return {
        r,
        puts: w.calls.slice(before).filter((c) => c.startsWith("put")),
        settles: settles(w.access),
      };
    });
    expect(out.r.status).toBe(409);
    expect(out.r.type).toBe("changed");
    expect(out.r.message).toMatch(/README\.md/);
    expect(out.puts).toEqual([]);
    expect(out.settles.at(-1)).toBe(0);
  });

  it("judges the commit by the push hooks as a push of it: a refusal is 422 hooks, nothing moves, the run kept (G-395, A-545)", async () => {
    const judge = async (verdict: { refuse: string; by: string } | null) =>
      withCollab(async (base) => {
        const w = world(base);
        await first(w);
        PushHooksSql.writeRegistration(
          w.access.context.sql,
          {
            ref: "refs/heads/main",
            registration: {
              tree: "d".repeat(40),
              bundle: "e".repeat(40),
              permissions: null,
              hooks: [
                {
                  module: "register.ts",
                  name: "no-notes",
                  event: "pre-receive",
                  ref: null,
                  paths: ["**"],
                  content: false,
                  partial: false,
                  work: false,
                  catches: false,
                  from: null,
                },
              ],
            },
            code: "export default 1;",
          },
          {
            act: actOf(OWNER, null, { login: "octo" }),
            ref: "refs/heads/main",
            old: "0".repeat(40),
            new: "a".repeat(40),
            pull: null,
          },
          Date.now(),
        );
        const engine = w.access.context.ports.engine;
        const asked: string[] = [];
        const leaf: HooksService = {
          fetch: async (url) => {
            asked.push(new URL(url).pathname);
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ran: true,
                ms: 3,
                result: [
                  {
                    ref: "refs/heads/main",
                    verdict,
                    runs: [
                      {
                        hook: "no-notes",
                        outcome: verdict === null ? "pass" : "refuse",
                        message: null,
                        ms: 1,
                      },
                    ],
                    logs: [],
                  },
                ],
              }),
            };
          },
        };
        const access: Repo.ContextAccess = {
          ...w.access,
          context: {
            ...w.access.context,
            ports: {
              ...w.access.context.ports,
              hooks: leaf,
              engine: {
                ...engine,
                code<T>(
                  g: CodeGranted,
                  action: CodeAction,
                  params: Engine.Params,
                ) {
                  if (action !== "push-hooks")
                    return engine.code<T>(g, action, params);
                  asked.push(
                    "push-hooks " + JSON.stringify(params["commands"]),
                  );
                  return Promise.resolve({
                    ok: true,
                    value: {
                      refs: [
                        {
                          ref: "refs/heads/main",
                          changes: [{ path: "NOTES.md", status: "A", m: [0] }],
                        },
                      ],
                    },
                  } as Engine.Answer<T>);
                },
              },
            },
          },
        };
        const before = tipOf(access);
        const made = await CommitsOps.commitFiles(access, owner(), {
          branch: "main",
          message: "Notes\n",
          edits: [edit("NOTES.md", "n\n", null)],
        }).then(
          (c) => ({ ok: true as const, commit: c.commit }),
          (e: unknown) => {
            if (!(e instanceof HttpError)) throw e;
            return {
              ok: false as const,
              status: e.status,
              type: e.type,
              message: e.message,
            };
          },
        );
        return {
          made,
          asked,
          moved: tipOf(access) !== before,
          garbage: access.context.sql
            .exec<{ reason: string }>("SELECT reason FROM pack_garbage")
            .toArray()
            .map((r) => r.reason),
          runs: PushHooksSql.selectRuns(access.context.sql, 10, null, true).map(
            (r) => [r.hook, r.outcome],
          ),
        };
      });
    const no = await judge({ refuse: "no notes on Fridays", by: "no-notes" });
    expect(no.asked[0]).toMatch(/^push-hooks \[\["refs\/heads\/main",/);
    expect(no.asked[1]).toBe("/pre-receive");
    expect(no.made).toMatchObject({ ok: false, status: 422, type: "hooks" });
    expect(no.made.ok === false && no.made.message).toContain(
      "no notes on Fridays",
    );
    expect(no.moved).toBe(false);
    expect(no.garbage).toHaveLength(1);
    expect(no.runs).toEqual([["no-notes", "refuse"]]);
    const yes = await judge(null);
    expect(yes.made.ok).toBe(true);
    expect(yes.moved).toBe(true);
    expect(yes.runs).toEqual([["no-notes", "pass"]]);
  });

  it("tells watches each edited file's blob before and after, so an edit set back can settle as none", async () => {
    const rows = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      WatchesOps.put(
        w.access,
        acting(OTHER, "read"),
        "w",
        { ref: null, paths: ["**"] },
        Date.now(),
      );
      const two = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        expect: one.commit,
        message: "Edit\n",
        edits: [edit("README.md", "# web, edited\n"), edit("a.md", "a\n")],
      });
      return {
        one,
        two,
        pending: w.access.context.sql
          .exec<{ paths: string; oids: string | null }>(
            "SELECT paths, oids FROM watch_pending",
          )
          .toArray(),
      };
    });
    const zero = "0".repeat(40);
    expect(rows.pending).toEqual([
      {
        paths: JSON.stringify(["README.md", "a.md"]),
        oids: JSON.stringify([
          [rows.one.blobs["README.md"], rows.two.blobs["README.md"]],
          [zero, rows.two.blobs["a.md"]],
        ]),
      },
    ]);
  });

  it("names its author in the ref log, and as the pusher of the hooks it sets off", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const { sql } = w.access.context;
      PushHooksSql.writeRegistration(
        sql,
        {
          ref: "refs/heads/main",
          registration: {
            tree: "d".repeat(40),
            bundle: "e".repeat(40),
            permissions: null,
            hooks: [
              {
                module: "register.ts",
                name: "tell",
                event: "push",
                ref: null,
                paths: null,
                content: false,
                partial: false,
                work: false,
                catches: false,
                from: null,
              },
            ],
          },
          code: "export default 1;",
        },
        {
          act: actOf(OWNER, null, { login: "octo" }),
          ref: "refs/heads/main",
          old: "0".repeat(40),
          new: "a".repeat(40),
          pull: null,
        },
        Date.now(),
      );
      const two = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        expect: one.commit,
        message: "Notes\n",
        edits: [edit("notes.md", "# notes\n")],
      });
      const push = ProvenanceSql.selectCommitPushes(sql, [two.commit]).get(
        two.commit,
      );
      w.roots.set(two.commit, [
        ["README.md", 0o100644, one.blobs["README.md"] ?? ""],
        ["notes.md", 0o100644, two.blobs["notes.md"] ?? ""],
      ]);
      // An issue githost writes for someone who can't push: their commit, but not a push.
      const three = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        expect: two.commit,
        message: "Open it\n",
        edits: [edit("issues/it.md", "# It\n")],
        as: "issue",
        role: "triage",
      });
      const rows = ProvenanceSql.selectCommitPushes(sql, [
        two.commit,
        three.commit,
      ]);
      return {
        push: { agentId: push?.agentId, login: push?.act.login },
        marks: [two.commit, three.commit].map((c) => {
          const r = rows.get(c);
          return [r?.act.login, r?.as, r?.act.hook, r?.act.role];
        }),
        runs: sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM ci_dispatches")
          .one().n,
        log: sql
          .exec<{ login: string | null }>(
            "SELECT a.login FROM ref_log l JOIN acts a ON a.id = l.act ORDER BY l.seq",
          )
          .toArray()
          .map((r) => r.login),
        pushers: sql
          .exec<{ id: number; act: number }>(
            "SELECT e.actor_id AS id, q.payload ->> '$.act' AS act FROM actor_queue q JOIN repo_events e ON e.seq = q.payload ->> '$.seq' WHERE q.type = 'pushhooks/event'",
          )
          .toArray()
          .map((r) => [
            r.id,
            Acts.standingOf(ActsSql.select(sql, r.act), false),
          ]),
      };
    });
    expect(out.log).toEqual(["octo", "octo", "octo"]);
    // The notes set off the `push` hook and a run, as the first commit did its run. The issue sets off
    // the hook alone, as the act of someone who can't push.
    expect(out.pushers).toEqual([
      [OWNER, "writer"],
      [OWNER, "stranger"],
    ]);
    expect(out.runs).toBe(2);
    expect(out.marks).toEqual([
      ["octo", null, null, "admin"],
      ["octo", "issue", null, "triage"],
    ]);
    // Who pushed the commit, as a decision's page reads it.
    expect(out.push).toEqual({ agentId: OWNER, login: "octo" });
  });

  it("asked again for a commit it made (its answer lost), answers its tip as already there and writes nothing", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const ask = {
        branch: "main",
        message: "Edit README.md\n",
        edits: [edit("README.md", "# web\n\nMore.\n", one.blobs["README.md"])],
      };
      const two = await CommitsOps.commitFiles(w.access, owner(), ask);
      // The engine's root at the new tip: README.md at its new blob.
      w.roots.set(two.commit, [
        ["README.md", 0o100644, two.blobs["README.md"] ?? ""],
      ]);
      const before = w.calls.length;
      const again = await CommitsOps.commitFiles(w.access, owner(), ask);
      // Another content on the same stale base is still refused.
      const other = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          ...ask,
          edits: [
            edit("README.md", "# web\n\nOther.\n", one.blobs["README.md"]),
          ],
        }),
      );
      return {
        two,
        again,
        other,
        tip: tipOf(w.access),
        puts: w.calls.slice(before).filter((c) => c.startsWith("put")),
        settles: settles(w.access),
      };
    });
    expect(out.again).toEqual({
      commit: out.two.commit,
      tree: out.two.tree,
      old: out.two.commit,
      blobs: out.two.blobs,
      already: true,
    });
    expect(out.tip).toBe(out.two.commit);
    expect(out.puts).toEqual([]);
    expect(out.other.status).toBe(409);
    expect(out.settles.at(-1)).toBe(0);
  });

  it("refuses a delete of a file that isn't there as gone, naming it", async () => {
    const r = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      return refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "x\n",
          edits: [{ path: "MISSING.md", content: null, base: "f".repeat(40) }],
        }),
      );
    });
    expect(r.status).toBe(409);
    expect(r.type).toBe("gone");
    expect(r.message).toMatch(/MISSING\.md/);
  });

  it("without bases, the tip must be the one the caller read", async () => {
    const r = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      return refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          expect: "e".repeat(40),
          message: "x\n",
          edits: [edit("NOTES.md", "n\n")],
        }),
      );
    });
    expect(r.status).toBe(409);
    expect(r.message).toMatch(/has moved/);
  });

  it("refuses a commit whose rewritten directories hold more than MAX_DIR_ROWS entries, storing nothing", async () => {
    const r = await withCollab(async (base) => {
      const w = world(base);
      const c = await first(w);
      // The engine answers a root as wide as the cap allows, plus one.
      const wide: Rows = Array.from(
        { length: CommitsOps.MAX_DIR_ROWS + 1 },
        (_, i) => ["f" + String(i), 0o100644, "e".repeat(40)],
      );
      w.roots.set(c.commit, wide);
      const out = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          expect: c.commit,
          message: "x\n",
          edits: [edit("NOTES.md", "n\n")],
        }),
      );
      return { out, puts: w.calls.filter((x) => x.startsWith("put")).length };
    });
    expect(r.out.status).toBe(422);
    expect(r.out.message).toMatch(/20001 entries/);
    // Only the first commit's pack was stored.
    expect(r.puts).toBe(1);
  });

  it("marks the hidden packs only for a commit on a parent a clone mayn't reach already", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const { sql } = w.access.context;
      const one = await first(w);
      PacksSql.insert(
        sql,
        {
          key: "r1/hidden.pack",
          objects: 1,
          bytes: 100,
          agent: "octo",
          cut: null,
          merged: null,
          hidden: true,
        },
        PacksSql.UNCOUNTED,
        0,
      );
      const marked = () =>
        PacksSql.select(sql).find((p) => p.key === "r1/hidden.pack")?.stray ??
        [];
      // On main's tip: its files and the tip's trees alone.
      await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        message: "Edit\n",
        edits: [edit("a.md", "a\n", null)],
      });
      const onTip = marked();
      // At the first commit, which no ref is at any more: what it reaches may be set apart.
      await CommitsOps.commitFiles(w.access, owner(), {
        branch: "side",
        from: one.commit,
        message: "Side\n",
        edits: [edit("b.md", "b\n", null)],
      });
      return { onTip, onOld: marked() };
    });
    expect(out.onTip).toEqual([]);
    expect(out.onOld).toEqual([PacksSql.UNKNOWN_TIP]);
  });

  it("starts a new branch only with from, and from only while it doesn't exist", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const missing = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "docs",
          message: "x\n",
          edits: [edit("a.md", "a\n", null)],
        }),
      );
      const made = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "docs",
        from: "main",
        message: "Docs\n",
        edits: [edit("a.md", "a\n", null)],
      });
      const again = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "docs",
          from: "main",
          message: "x\n",
          edits: [edit("b.md", "b\n", null)],
        }),
      );
      return { one, missing, made, again, docs: tipOf(w.access, "docs") };
    });
    expect(out.missing.status).toBe(404);
    expect(out.made.old).toBeNull();
    expect(out.docs).toBe(out.made.commit);
    expect(out.again.status).toBe(422);
  });

  it("starts a path-limited caller's branch at a commit accepted here, never at any other", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      // A commit the repository holds that only a proposal names.
      const proposed = "7".repeat(40);
      w.roots.set(proposed, w.roots.get(one.commit) ?? []);
      const start = (branch: string, from: string, scopes?: PathScope[]) =>
        CommitsOps.commitFiles(w.access, owner(scopes), {
          branch,
          from,
          message: "Docs\n",
          edits: [edit("docs/a.md", "a\n", null)],
        });
      const docs = [{ source: "helper's grant", paths: ["docs/"] }];
      return {
        refused: await refused(start("a", proposed, docs)),
        a: tipOf(w.access, "a"),
        tip: (await start("b", one.commit, docs)).old,
        named: (await start("c", "main", docs)).old,
        unlimited: (await start("d", proposed)).old,
      };
    });
    expect(out.refused.status).toBe(403);
    expect(out.refused.message).toMatch(/start at a branch/);
    expect(out.a).toBeUndefined();
    expect([out.tip, out.named, out.unlimited]).toEqual([null, null, null]);
  });

  it("answers 404 when from names no branch, as docs/api/code.md says", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      await first(w);
      return refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "nowhere",
          from: "no-such-branch",
          message: "x\n",
          edits: [edit("a.md", "a\n", null)],
        }),
      );
    });
    expect(out.status).toBe(404);
    expect(out.message).toBe("from: no branch no-such-branch");
  });

  it("starts no branch at a commit only another repository of the network has", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const other = "6".repeat(40);
      w.roots.set(other, w.roots.get(one.commit) ?? []);
      w.strangers.add(other);
      const start = (from: string) =>
        refused(
          CommitsOps.commitFiles(w.access, owner(), {
            branch: "x",
            from,
            message: "x\n",
            edits: [edit("a.md", "a\n", null)],
          }),
        );
      const none = "5".repeat(40);
      return [
        (await start(other)).message.replace(other, "ID"),
        (await start(none)).message.replace(none, "ID"),
      ];
    });
    expect(out).toEqual(["from: no commit ID here", "from: no commit ID here"]);
  });

  it("a push that lands during the put makes the pack garbage and builds again on the new tip", async () => {
    const out = await withCollab(async (base) => {
      let w: World | undefined;
      let raced = false;
      w = world(base, () => {
        if (raced || w === undefined) return;
        raced = true;
        // Someone else's commit lands on main while this one's pack is stored: same tree, new id.
        const tip = tipOf(w.access) ?? "";
        const other = "9".repeat(40);
        w.roots.set(other, w.roots.get(tip) ?? []);
        w.access.context.sql.exec(
          "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
          other,
        );
      });
      const one = await first(w);
      raced = false;
      const two = await CommitsOps.commitFiles(w.access, owner(), {
        branch: "main",
        message: "Edit\n",
        edits: [edit("README.md", "# web 2\n", one.blobs["README.md"])],
      });
      return {
        two,
        puts: w.calls.filter((c) => c.startsWith("put")).length,
        garbage: w.access.context.sql
          .exec<{ reason: string }>("SELECT reason FROM pack_garbage")
          .toArray()
          .map((r) => r.reason),
      };
    });
    expect(out.two.old).toBe("9".repeat(40));
    // The first commit's put, the lost try's, and the one that landed.
    expect(out.puts).toBe(3);
    expect(out.garbage).toContain("branch moved");
  });

  it.each([
    { hooks: false, puts: 3 },
    { hooks: true, puts: 2 },
  ])(
    "gives up on a branch other pushes keep moving, saying so, within its calls (push hooks: $hooks)",
    async ({ hooks, puts }) => {
      const out = await withCollab(async (base) => {
        let w: World | undefined;
        let racing = false;
        let n = 0;
        w = world(base, () => {
          if (!racing || w === undefined) return;
          const other = String(n++).repeat(40);
          w.roots.set(other, w.roots.get(tipOf(w.access) ?? "") ?? []);
          w.access.context.sql.exec(
            "UPDATE refs SET oid = ? WHERE name = 'refs/heads/main'",
            other,
          );
        });
        await first(w);
        if (hooks)
          PushHooksSql.writeRegistration(
            w.access.context.sql,
            {
              ref: "refs/heads/main",
              registration: {
                tree: "d".repeat(40),
                bundle: "e".repeat(40),
                permissions: null,
                hooks: [
                  {
                    module: "register.ts",
                    name: "any",
                    event: "pre-receive",
                    ref: null,
                    paths: ["**"],
                    content: false,
                    partial: false,
                    work: false,
                    catches: false,
                    from: null,
                  },
                ],
              },
              code: "export default 1;",
            },
            {
              act: actOf(OWNER, null, { login: "octo" }),
              ref: "refs/heads/main",
              old: "0".repeat(40),
              new: "a".repeat(40),
              pull: null,
            },
            Date.now(),
          );
        const judged: string[] = [];
        const engine = w.access.context.ports.engine;
        const access: Repo.ContextAccess = {
          ...w.access,
          context: {
            ...w.access.context,
            ports: {
              ...w.access.context.ports,
              hooks: {
                fetch: async (url) => {
                  judged.push(new URL(url).pathname);
                  return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                      ran: true,
                      ms: 1,
                      result: [
                        {
                          ref: "refs/heads/main",
                          verdict: null,
                          runs: [],
                          logs: [],
                        },
                      ],
                    }),
                  };
                },
              },
              engine: {
                ...engine,
                code<T>(
                  g: CodeGranted,
                  action: CodeAction,
                  params: Engine.Params,
                ) {
                  if (action !== "push-hooks")
                    return engine.code<T>(g, action, params);
                  judged.push(action);
                  return Promise.resolve({
                    ok: true,
                    value: {
                      refs: [
                        {
                          ref: "refs/heads/main",
                          changes: [{ path: "NOTES.md", status: "A", m: [0] }],
                        },
                      ],
                    },
                  } as Engine.Answer<T>);
                },
              },
            },
          },
        };
        racing = true;
        const before = { calls: w.calls.length, tenant: w.tenant.length };
        const lost = await refused(
          CommitsOps.commitFiles(access, owner(), {
            branch: "main",
            message: "Notes\n",
            edits: [edit("NOTES.md", "n\n", null)],
          }),
        );
        const calls = w.calls.slice(before.calls);
        return {
          lost,
          puts: calls.filter((c) => c.startsWith("put")).length,
          judged,
          all: calls.length + judged.length + w.tenant.length - before.tenant,
          settles: settles(access),
        };
      });
      expect(out.lost).toEqual({
        status: 409,
        type: "conflict",
        message:
          "other pushes to main kept arriving first, so nothing was committed; try again",
      });
      expect(out.puts).toBe(puts);
      expect(out.judged).toEqual(
        hooks
          ? ["push-hooks", "/pre-receive", "push-hooks", "/pre-receive"]
          : [],
      );
      expect(out.all).toBeLessThanOrEqual(CommitsOps.COMMIT_CALLS);
      // Nothing is kept of it: the payer's reservation is settled at 0.
      expect(out.settles.at(-1)).toBe(0);
    },
  );

  it("lands every one of many commits to different files that arrive at once, each on the last", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const readme = one.blobs["README.md"];
      if (readme === undefined) throw new Error("no README.md");
      // Each commit's root, noted for the engine once it lands: the README and the files before it.
      const rows: Rows = [["README.md", 0o100644, readme]];
      const landed = await Promise.all(
        Array.from({ length: 8 }, async (_, i) => {
          const path = `n${String(i)}.md`;
          const c = await CommitsOps.commitFiles(w.access, owner(), {
            branch: "main",
            message: "Add " + path + "\n",
            edits: [edit(path, String(i) + "\n", null)],
          });
          const blob = c.blobs[path];
          if (blob === undefined) throw new Error("no blob for " + path);
          rows.push([path, 0o100644, blob]);
          w.roots.set(
            c.commit,
            rows.toSorted((a, b) => a[0].localeCompare(b[0])),
          );
          return c;
        }),
      );
      return { one, landed, tip: tipOf(w.access) };
    });
    // A chain: each on the one before it, from the first commit to the tip.
    const byOld = new Map(out.landed.map((c) => [c.old, c]));
    let at: string | null = out.one.commit;
    for (let i = 0; i < 8; i++) at = byOld.get(at)?.commit ?? null;
    expect(at).toBe(out.tip);
  });

  it("refuses a path-limited caller's file outside its grant, and a bad request, before anything is called", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const outside = await refused(
        CommitsOps.commitFiles(
          w.access,
          owner([{ source: "helper's grant", paths: ["docs/"] }]),
          {
            branch: "main",
            expect: null,
            message: "x\n",
            edits: [edit("src/x.ts", "x\n")],
          },
        ),
      );
      const dotdot = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "x\n",
          edits: [edit("../x", "x\n")],
        }),
      );
      const twice = await refused(
        CommitsOps.commitFiles(w.access, owner(), {
          branch: "main",
          message: "x\n",
          edits: [edit("a", "1"), edit("a", "2")],
        }),
      );
      return { outside, dotdot, twice, calls: w.calls, tenant: w.tenant };
    });
    expect(out.outside.status).toBe(403);
    expect(out.outside.message).toMatch(/src\/x\.ts/);
    expect(out.dotdot.status).toBe(422);
    expect(out.twice.status).toBe(422);
    expect(out.calls).toEqual([]);
    expect(out.tenant).toEqual([]);
  });

  it("refuses a token without workflows: write each path that runs with secrets, before anything is called, naming what it takes", async () => {
    const lacking = heldScope("workflows", "this token", "token");
    const out = await withCollab(async (base) => {
      const w = world(base);
      const told: (readonly [number, unknown, unknown])[] = [];
      for (const path of [
        ".github/workflows/x.yml",
        ".githost/workflows/x.yml",
        ".githost/register.ts",
      ])
        try {
          await CommitsOps.commitFiles(w.access, owner([lacking]), {
            branch: "main",
            expect: null,
            message: "x\n",
            edits: [edit("src/a.ts", "a\n"), edit(path, "x\n")],
          });
          told.push([200, null, null]);
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          told.push([error.status, error.code, error.accepted]);
        }
      return { told, calls: w.calls, tenant: w.tenant };
    });
    expect(out.told).toEqual([
      [403, "token_limit", "workflows=write"],
      [403, "token_limit", "workflows=write"],
      [403, "token_limit", "workflows=write"],
    ]);
    expect(out.calls).toEqual([]);
    expect(out.tenant).toEqual([]);
  });

  it("reads the body: one of content, contentBase64 or delete, and a default message", () => {
    const req = parseCommit(
      {
        branch: "main",
        edits: [
          { path: "a.txt", content: "hi" },
          { path: "b.bin", contentBase64: btoa("\u0000\u0001") },
          { path: "c.txt", delete: true, base: "a".repeat(40) },
        ],
      },
      () => "trunk",
    );
    expect(req.message).toBe("Edit 3 files\n");
    expect(req.edits.map((e) => e.content?.length ?? null)).toEqual([
      2,
      2,
      null,
    ]);
    expect(req.edits[2]?.base).toBe("a".repeat(40));
    expect(() =>
      parseCommit(
        {
          branch: "main",
          edits: [{ path: "a", content: "x", delete: true }],
        },
        () => "trunk",
      ),
    ).toThrow(/exactly one/);
    expect(
      parseCommit({ edits: [{ path: "a", content: "x" }] }, () => "trunk")
        .branch,
    ).toBe("trunk");
    expect(() => parseCommit({ branch: "", edits: [] }, () => "trunk")).toThrow(
      /branch must be/,
    );
  });
});

describe("POST /record/projects", () => {
  it("names a project's folder from its name, accents and punctuation aside", () => {
    expect(RecordProjects.projectSlug("Ünïcode Header: v2!")).toBe(
      "unicode-header-v2",
    );
    expect(RecordProjects.projectSlug("—")).toBe("");
    expect(RecordProjects.projectSlug("x".repeat(59) + " y")).toBe(
      "x".repeat(59),
    );
  });

  it("titles a project with its status heading only when its folder is named for that heading", () => {
    expect(RecordProjects.titleOf("coast-path", "Coast path")).toBe(
      "Coast path",
    );
    // The program's own status files: a heading that isn't the folder's name is no title.
    expect(RecordProjects.titleOf("design", "Design: status")).toBe(null);
    expect(RecordProjects.titleOf("design", "design")).toBe(null);
    expect(RecordProjects.titleOf("coast-path", null)).toBe(null);
  });

  it("refuses an empty repository, then commits <parent>/<slug>/STATUS.md on the default branch's tip", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const empty = await refused(
        RecordProjects.createProject(w.access, owner(), {
          name: "Web header",
          parent: "",
        }),
      );
      const start = await first(w);
      const made = await RecordProjects.createProject(w.access, owner(), {
        name: "Web header",
        parent: "projects",
      });
      const nameless = await refused(
        RecordProjects.createProject(w.access, owner(), {
          name: "!!",
          parent: "",
        }),
      );
      const tip = tipOf(w.access);
      // The engine's tree at the new tip, as git ids it: projects/web-header/STATUS.md beside
      // README.md, so the start below finds the file already as it would write it.
      const blob = await objectOid(
        "blob",
        enc.encode("# Web header\n\nJust started.\n"),
      );
      const header = await treeOid(0o100644, "STATUS.md", blob);
      const projects = await treeOid(0o40000, "web-header", header);
      w.roots.set(made.commit, [
        ...(w.roots.get(start.commit) ?? []),
        ["projects", 0o40000, projects],
      ]);
      w.roots.set(made.commit + ":projects", [["web-header", 0o40000, header]]);
      w.roots.set(made.commit + ":projects/web-header", [
        ["STATUS.md", 0o100644, blob],
      ]);
      // Started again with the same name, the file is already as start writes it: still refused.
      const again = await refused(
        RecordProjects.createProject(w.access, owner(), {
          name: "Web header",
          parent: "projects",
        }),
      );
      return { empty, start, made, tip, nameless, again };
    });
    expect(out.empty.status).toBe(409);
    expect(out.made.path).toBe("projects/web-header/STATUS.md");
    expect(out.made.commit).not.toBe(out.start.commit);
    expect(out.tip).toBe(out.made.commit);
    expect(out.nameless.status).toBe(422);
    expect(out.again.status).toBe(409);
    expect(out.again.message).toBe(
      "projects/web-header already holds a status file (projects/web-header/STATUS.md)",
    );
  });
});

describe("POST /commits/file: two people with one file open", () => {
  const b64 = (t: string): string => btoa(t);

  /** README.md as `one`, opened by both; then the other person's edit lands. */
  async function opened(base: Repo.ContextAccess, theirs: string | null) {
    const w = world(base);
    const one = await first(w);
    const blob = one.blobs["README.md"];
    if (blob === undefined) throw new Error("no blob for README.md");
    const two = await CommitsOps.commitFiles(w.access, owner(), {
      branch: "main",
      message: "Theirs\n",
      edits: [
        edit("README.md", theirs, blob),
        ...(theirs === null ? [edit("KEPT.md", "kept\n", null)] : []),
      ],
    });
    const now = two.blobs["README.md"];
    if (theirs !== null && now !== undefined) {
      w.roots.set(two.commit, [["README.md", 0o100644, now]]);
      w.files.set(two.commit + ":README.md", {
        oid: now,
        mode: "100644",
        text: enc.encode(theirs),
      });
    } else {
      const kept = two.blobs["KEPT.md"];
      if (kept === undefined) throw new Error("no blob for KEPT.md");
      w.roots.set(two.commit, [["KEPT.md", 0o100644, kept]]);
    }
    return { w, blob, two, now };
  }
  const save = (
    content: string,
    base: string | null,
    more: Partial<Commits.Save> = {},
  ): Commits.Save => ({
    branch: "main",
    path: "README.md",
    base,
    content: enc.encode(content),
    message: "Mine\n",
    ...more,
  });

  it("edits to different lines both land, merged under a grant that lists the other's pack", async () => {
    const out = await withCollab(async (base) => {
      const { w, blob, now } = await opened(base, "# web\ntheirs\n");
      w.merges.push({ merged: b64("mine\n# web\ntheirs\n") });
      const saved = await CommitsSave.saveFile(
        w.access,
        owner(),
        save("mine\n# web\n", blob),
      );
      const puts = w.calls
        .filter((c) => c.startsWith("put "))
        .map((c) => c.slice(4));
      return { saved, blob, now, puts, asked: w.merged, tip: tipOf(w.access) };
    });
    expect(out.saved).toMatchObject({ saved: true, merged: true });
    if (!out.saved.saved) throw new Error("not saved");
    expect(out.tip).toBe(out.saved.commit);
    expect(out.saved.blob).toBe(
      await objectOid("blob", enc.encode("mine\n# web\ntheirs\n")),
    );
    expect(out.asked).toHaveLength(1);
    expect(out.asked[0]?.params).toMatchObject({
      base: out.blob,
      theirs: out.now,
      ours: b64("mine\n# web\n"),
      // The base came from a browser: never read back unless this repository reaches it.
      readable: expect.anything() as unknown,
    });
    expect(out.asked[0]?.keys).toContain(out.puts[1]);
  });

  it("edits to the same lines write nothing, and answer both edits", async () => {
    const out = await withCollab(async (base) => {
      const { w, blob, two, now } = await opened(base, "# theirs\n");
      const passage = {
        line: 1,
        draftLine: 1,
        draftLines: 1,
        base: "# web\n",
        theirs: "# theirs\n",
        ours: "# mine\n",
      };
      w.merges.push({ draft: b64("# mine\n"), passages: [passage] });
      const saved = await CommitsSave.saveFile(
        w.access,
        owner(),
        save("# mine\n", blob),
      );
      return { saved, passage, now, theirs: two.commit, tip: tipOf(w.access) };
    });
    expect(out.tip).toBe(out.theirs);
    expect(out.saved).toEqual({
      saved: false,
      path: "README.md",
      reason: "changed",
      current: { blob: out.now, content: "# theirs\n" },
      draft: "# mine\n",
      passages: [out.passage],
    });
  });

  it("a file deleted while it was open, or no longer text, hands the text back and says which", async () => {
    const gone = await withCollab(async (base) => {
      const { w, blob, two } = await opened(base, null);
      const saved = await CommitsSave.saveFile(
        w.access,
        owner(),
        save("# mine\n", blob),
      );
      return { saved, same: tipOf(w.access) === two.commit };
    });
    expect(gone.same).toBe(true);
    expect(gone.saved).toMatchObject({
      saved: false,
      reason: "gone",
      current: null,
      draft: "# mine\n",
    });
    const binary = await withCollab(async (base) => {
      const { w, blob, two, now } = await opened(base, "# theirs\n");
      if (now === undefined) throw new Error("no blob");
      w.files.set(two.commit + ":README.md", {
        oid: now,
        mode: "100644",
        text: Uint8Array.of(0xff, 0xfe),
      });
      return CommitsSave.saveFile(w.access, owner(), save("# mine\n", blob));
    });
    expect(binary).toMatchObject({ saved: false, reason: "binary" });
  });

  it("a rename moves the file, and never lands on another one", async () => {
    const out = await withCollab(async (base) => {
      const w = world(base);
      const one = await first(w);
      const blob = one.blobs["README.md"];
      if (blob === undefined) throw new Error("no blob for README.md");
      const other = "c".repeat(40);
      w.roots.set(one.commit, [
        ["README.md", 0o100755, blob],
        ["TAKEN.md", 0o100644, other],
      ]);
      w.files.set(one.commit + ":README.md", {
        oid: blob,
        mode: "100755",
        text: enc.encode("# web\n"),
      });
      const onto = await refused(
        CommitsSave.saveFile(
          w.access,
          owner(),
          save("# web\n", blob, { path: "TAKEN.md", was: "README.md" }),
        ),
      );
      const still = tipOf(w.access) === one.commit;
      w.roots.set(one.commit, [["README.md", 0o100755, blob]]);
      const saved = await CommitsSave.saveFile(
        w.access,
        owner(),
        save("# web\n", blob, { path: "run.sh", was: "README.md" }),
      );
      return { onto, still, saved };
    });
    expect(out.onto).toMatchObject({ status: 409, type: "exists" });
    expect(out.still).toBe(true);
    expect(out.saved).toMatchObject({ saved: true, path: "run.sh" });
  });
});
