// The Container's egress (egress.ts): which writes a call's token allows. A read's token writes
// only the tmp/ objects it builds; a push's, a job's or a merge's writes the repository's packs.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mintEgress } from "../src/egress-auth.ts";
import { egress, type EgressContext } from "../src/egress.ts";

const ring = ["k1:aaaa"];
const NOW = 1_800_000_000_000;
const ARCHIVE = `r7/archive-${"a".repeat(40)}-${"b".repeat(16)}.tar.gz`;

/** A bucket that records each call's key; only `put` and `delete` are reached here. */
function bucket(): { packs: EgressContext["packs"]; keys: string[] } {
  const keys: string[] = [];
  const never = (): never => {
    throw new Error("not reached");
  };
  return {
    keys,
    packs: {
      get: never,
      put: (key: string) => {
        keys.push(key);
        return Promise.resolve(null);
      },
      delete: (key: string) => {
        keys.push(key);
        return Promise.resolve();
      },
      createMultipartUpload: never,
      resumeMultipartUpload: never,
    },
  };
}

async function call(
  writes: boolean,
  method: "PUT" | "DELETE" | "POST",
  path: string,
): Promise<{ status: number; keys: string[] }> {
  const e = await mintEgress(ring, "r7", [], writes, NOW);
  assert.ok(e !== undefined);
  const b = bucket();
  const res = await egress(
    new Request(`http://egress${path}`, {
      method,
      headers: { "x-githost-egress": e.token, "content-length": "1" },
      ...(method === "PUT" ? { body: "x" } : {}),
    }),
    { packs: b.packs, secrets: ring, repo: "r7", now: NOW },
  );
  return { status: res.status, keys: b.keys };
}

void describe("egress", () => {
  void it("lets a read's token write only the tmp/ objects it builds", async () => {
    assert.deepEqual(await call(false, "PUT", "/internal/packs/r7/1-x.pack"), {
      status: 403,
      keys: [],
    });
    assert.equal(
      (await call(false, "DELETE", "/internal/packs/r7/1-x.pack")).status,
      403,
    );
    assert.equal(
      (await call(false, "POST", "/internal/packs/r7/1-x.pack/uploads")).status,
      403,
    );
    assert.deepEqual(await call(false, "PUT", `/internal/packs/${ARCHIVE}`), {
      status: 201,
      keys: [`tmp/${ARCHIVE}`],
    });
    assert.deepEqual(
      await call(false, "PUT", "/internal/packs/r7/fetch-1.pack"),
      { status: 201, keys: ["tmp/r7/fetch-1.pack"] },
    );
  });

  void it("lets a writing token store the repository's packs, and only its own", async () => {
    assert.deepEqual(await call(true, "PUT", "/internal/packs/r7/1-x.pack"), {
      status: 201,
      keys: ["packs/r7/1-x.pack"],
    });
    assert.equal(
      (await call(true, "PUT", "/internal/packs/r8/1-x.pack")).status,
      403,
    );
  });
});
