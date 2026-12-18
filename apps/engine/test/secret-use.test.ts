// A held-back codespace secret at the key door (secret-use.ts): asked once per 10 s per machine and secret, each
// request judged against the place githost gave, and a refusal or a revocation from githost applied at the next
// ask.
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type * as KeyEgress from "../src/key-egress.ts";
import * as SecretUse from "../src/secret-use.ts";

const OF = { runnerId: "runner-a", ownerId: 101, agentId: 7 };
const PLACE = {
  hosts: ["api.cloudflare.com"],
  headers: [{ header: "authorization", how: "bearer" as const }],
  calls: null,
};
const question = (
  over: Partial<KeyEgress.Question> = {},
): KeyEgress.Question => ({
  key: "a101:CLOUDFLARE_API_TOKEN",
  host: "api.cloudflare.com",
  method: "GET",
  path: "/client/v4/user",
  headers: [{ header: "authorization", how: "bearer" }],
  ...over,
});

beforeEach(() => {
  SecretUse.forget();
});

void describe("secret-use", () => {
  void it("tells a held-back secret's stand-in id from a saved key's, and binds its box to its level and name", () => {
    assert.equal(SecretUse.isSecretId("a101:CLOUDFLARE_API_TOKEN"), true);
    assert.equal(SecretUse.isSecretId("r7:DEPLOY"), true);
    assert.equal(SecretUse.isSecretId("r12.7"), false);
    assert.equal(SecretUse.isSecretId("a101:lower"), false);
    assert.equal(
      SecretUse.boxContextOf("r7:DEPLOY"),
      "codespace-secret r7 DEPLOY",
    );
    assert.equal(SecretUse.boxContextOf("r12.7"), undefined);
  });

  void it("asks once per machine and secret within 10 s, and judges each request against the place", async () => {
    let asked = 0;
    const call = async (secret: string): Promise<unknown> => {
      asked += 1;
      assert.equal(secret, "a101:CLOUDFLARE_API_TOKEN");
      return { may: true, box: "b1.box", place: PLACE };
    };
    const t = 1_000_000;
    const yes = await SecretUse.askSecretUse(OF, question(), call, t);
    assert.deepEqual(yes, {
      may: true,
      box: "b1.box",
      where: { hosts: PLACE.hosts, headers: PLACE.headers },
    });
    // The same machine, a second later: no ask.
    await SecretUse.askSecretUse(OF, question(), call, t + 1_000);
    assert.equal(asked, 1);
    // Another host, from the same cached answer: refused here, still no ask.
    const elsewhere = await SecretUse.askSecretUse(
      OF,
      question({ host: "other.example.com", path: "/v1/files?after=3" }),
      call,
      t + 2_000,
    );
    assert.deepEqual(elsewhere, {
      may: false,
      message:
        "CLOUDFLARE_API_TOKEN isn't held back for this host: GET other.example.com/v1/files. " +
        "Whoever sets this secret can let it go there with its `held_back`.",
    });
    assert.equal(asked, 1);
    // Another machine asks for itself.
    await SecretUse.askSecretUse(
      { ...OF, agentId: 8 },
      question(),
      call,
      t + 2_000,
    );
    assert.equal(asked, 2);
    // Past 10 s: asked again.
    await SecretUse.askSecretUse(
      OF,
      question(),
      call,
      t + SecretUse.CACHE_MS + 1,
    );
    assert.equal(asked, 3);
  });

  void it("opens a restored secret's box as the repository it was sealed in, and takes no other form", async () => {
    const answer = async (sealedAs: unknown): Promise<unknown> => ({
      may: true,
      box: "b1.box",
      place: PLACE,
      sealedAs,
    });
    const q = question({ key: "r7:DEPLOY" });
    const got = await SecretUse.askSecretUse(OF, q, () => answer("r3"), 1);
    assert.equal(got.may && got.sealedAs, "r3:DEPLOY");
    assert.equal(
      SecretUse.boxContextOf("r3:DEPLOY"),
      "codespace-secret r3 DEPLOY",
    );
    // An account's is never restored, so it's no answer at all.
    for (const bad of ["a3", "r3:OTHER", 3]) {
      SecretUse.forget();
      await assert.rejects(SecretUse.askSecretUse(OF, q, () => answer(bad), 1));
    }
  });

  void it("applies a revocation at the next ask, within 10 s", async () => {
    let revoked = false;
    const call = async (): Promise<unknown> =>
      revoked
        ? {
            may: false,
            message:
              "CLOUDFLARE_API_TOKEN isn't given to this machine any more",
          }
        : { may: true, box: "b1.box", place: PLACE };
    const t = 2_000_000;
    assert.equal(
      (await SecretUse.askSecretUse(OF, question(), call, t)).may,
      true,
    );
    revoked = true;
    // Within the window the door still holds the yes it was given…
    assert.equal(
      (await SecretUse.askSecretUse(OF, question(), call, t + 5_000)).may,
      true,
    );
    // …and from the next ask, it's refused, in githost's words.
    const no = await SecretUse.askSecretUse(
      OF,
      question(),
      call,
      t + SecretUse.CACHE_MS + 1,
    );
    assert.deepEqual(no, {
      may: false,
      message: "CLOUDFLARE_API_TOKEN isn't given to this machine any more",
    });
  });

  void it("throws on an answer of no known form, so the door refuses and asks again", async () => {
    await assert.rejects(
      SecretUse.askSecretUse(
        OF,
        question(),
        async () => ({ may: true }),
        3_000_000,
      ),
    );
    let asked = 0;
    await SecretUse.askSecretUse(
      OF,
      question(),
      async () => {
        asked += 1;
        return { may: true, box: "b", place: PLACE };
      },
      3_000_001,
    );
    assert.equal(asked, 1);
  });
});
