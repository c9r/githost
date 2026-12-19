// The administrator who starts a restore across its accounts step (githost/githost#300): a backup
// that names them, as another person, not a site administrator, revoked, with identities and a plan,
// changes nothing about them. restoreAccounts takes an account whose login is taken as it is, and
// every step after "create" goes only to the accounts this run made.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  restoreAccounts,
  restoreSignin,
  type Client,
} from "../../scripts/backup.ts";

const STARTER = "ada";

/** A client that records each call, answers 409 to making the starter (who exists) and 201 to the rest. */
function recording(): { c: Client; calls: string[] } {
  const calls: string[] = [];
  const req = (method: string, path: string, opts?: { body?: unknown }) => {
    calls.push(`${method} ${path} ${JSON.stringify(opts?.body ?? null)}`);
    const body = opts?.body as { name?: string } | undefined;
    const taken =
      method === "POST" && path === "/api/principals" && body?.name === STARTER;
    return Promise.resolve(
      taken
        ? new Response("{}", { status: 409 })
        : Response.json({}, { status: method === "POST" ? 201 : 200 }),
    );
  };
  return {
    calls,
    c: {
      base: "http://githost.internal",
      req,
      json: async <T>(
        method: string,
        path: string,
        opts?: { body?: unknown },
      ) => (await (await req(method, path, opts)).json()) as T,
    },
  };
}

void test("the administrator who starts a restore keeps their id and site role", async () => {
  const dir = mkdtempSync(join(tmpdir(), "restore-accounts-"));
  try {
    const file = join(dir, "accounts.jsonl");
    const lines = [
      {
        format: 2,
        signin: {
          name: "old",
          join: "open",
          domains: [],
          verifiedEmail: false,
          invites: [],
        },
      },
      {
        login: STARTER,
        type: "User",
        siteAdmin: false,
        revoked: true,
        name: "Someone else",
        plan: { plan: "free" },
        rateLimit: 1,
        identities: [{ provider: "github", issuer: "x", subject: "1" }],
      },
      { login: "bob", type: "User", siteAdmin: true, revoked: true },
    ];
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const { c, calls } = recording();
    const out = await restoreAccounts(c, file);
    assert.deepEqual(out.existing, [STARTER]);
    assert.deepEqual(out.made, ["bob"]);
    const aboutStarter = calls.filter((l) => l.includes(STARTER));
    // One call names them: the create, refused as taken. No token revoked, no identity, no plan.
    assert.equal(aboutStarter.length, 1, aboutStarter.join("\n"));
    assert.match(aboutStarter[0] ?? "", /^POST \/api\/principals /);
    // The account the run made gets its steps, as the backup has them.
    assert.ok(calls.includes("DELETE /api/principals/bob/token null"));
    // The accounts step leaves who may join alone: that's the restore's last step (restoreSignin).
    assert.ok(!calls.some((l) => l.includes("/api/admin/signin")));
    const signin = recording();
    assert.deepEqual(await restoreSignin(signin.c, file), []);
    assert.ok(signin.calls.some((l) => l.startsWith("PUT /api/admin/signin ")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
