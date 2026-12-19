// What the credential register.ts was landed with lets its hooks do (pushhooks-landing.ts).
import { describe, expect, it } from "vitest";
import * as Acts from "../src/acts/acts.ts";
import * as PushHooksLanding from "../src/pushhooks/pushhooks-landing.ts";
import { actOf } from "./fixtures/acts.ts";

describe("starting an agent", () => {
  const OWNER = 11;
  const landed = actOf(OWNER);

  it("takes a credential that could start one by hand, whoever landed the file", () => {
    const why = (
      credential: Partial<Acts.Credential>,
      over: Partial<Acts.Def> = {},
    ): string | null =>
      PushHooksLanding.cannotStart({
        ...landed,
        credential: { ...landed.credential, ...credential },
        ...over,
      });
    const agent = { ownerId: OWNER, chain: [OWNER] };
    const grant = { scopes: { contents: "write" } } as const;
    // Their own, whole; an agent's grant isn't its token's limit.
    expect([
      why({}),
      why({ kind: "token", id: "t", limited: false }),
      why({ kind: "token", id: "t", limited: false, ...grant }, agent),
      why({ kind: "session", ...grant }, agent),
      // Recorded before githost kept `limited`: nothing narrowed it, so the token didn't.
      why({ kind: "token", id: "t" }),
    ]).toEqual([null, null, null, null, null]);
    expect([
      why({ kind: "token", id: "t", limited: true, ...grant }),
      why({ kind: "token", id: "t", ...grant }),
      why({ kind: "token", id: "t", ...grant }, agent),
      why({ kind: "connector", id: "app" }),
      why({ kind: "job" }),
      PushHooksLanding.cannotStart(Acts.nobody),
    ]).toEqual([
      expect.stringContaining("a fine-grained token"),
      expect.stringContaining("a fine-grained token"),
      expect.stringContaining("didn't record whether the token"),
      expect.stringContaining("a connected app"),
      expect.stringContaining("no one's own credential"),
      expect.stringContaining("doesn't know who put register.ts in place"),
    ]);
  });
});
