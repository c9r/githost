import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { stripeCredentials } from "./secrets.ts";

const dir = mkdtempSync(join(tmpdir(), "githost-secrets-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** An auth env file holding `body`. */
const file = (name: string, body: string): string => {
  const f = join(dir, name);
  writeFileSync(f, body);
  return f;
};

void test("no Stripe secrets, or no file at all, leaves billing off", () => {
  assert.deepEqual(
    stripeCredentials(file("signin-only.env", "GITHUB_CLIENT_ID=a\n")),
    { values: {} },
  );
  assert.deepEqual(stripeCredentials(join(dir, "missing.env")), {
    values: {},
  });
  assert.deepEqual(
    stripeCredentials(file("empty.env", "STRIPE_SECRET_KEY=\n")),
    { values: {} },
  );
});

void test("both secrets are given, and nothing else from the file", () => {
  assert.deepEqual(
    stripeCredentials(
      file(
        "both.env",
        "GITHUB_CLIENT_ID=a\nSTRIPE_SECRET_KEY=rk_live_x\nSTRIPE_WEBHOOK_SECRET='whsec_y'\n",
      ),
    ),
    {
      values: {
        STRIPE_SECRET_KEY: "rk_live_x",
        STRIPE_WEBHOOK_SECRET: "whsec_y",
      },
    },
  );
});

void test("one without the other is refused, naming both and the file, never the value", () => {
  const f = file("half.env", "STRIPE_SECRET_KEY=sk_live_secretvalue\n");
  const r = stripeCredentials(f);
  assert.ok("error" in r);
  assert.match(r.error, /has STRIPE_SECRET_KEY but not STRIPE_WEBHOOK_SECRET/);
  assert.ok(r.error.includes(f));
  assert.ok(!r.error.includes("sk_live_secretvalue"));
  const g = stripeCredentials(
    file("other-half.env", "STRIPE_WEBHOOK_SECRET=whsec_z\n"),
  );
  assert.ok("error" in g);
  assert.match(g.error, /has STRIPE_WEBHOOK_SECRET but not STRIPE_SECRET_KEY/);
});
