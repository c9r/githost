// auth's typed clients against the contract: every route has a client, and every fixture, sent
// through its route's client, makes exactly the fixture's request and decodes its answer (or throws
// its error as HttpError).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import * as Account from "../src/account/account.ts";
import * as Routes from "../src/routes.ts";
import { CALLS } from "./client-calls.ts";
import { TOKEN, type Sent } from "./client-replay.ts";
import { ACCOUNT_FIXTURES } from "./fixtures/account.ts";
import { AGENTS_FIXTURES } from "./fixtures/agents.ts";
import { CREDENTIAL_FIXTURES } from "./fixtures/credential.ts";
import { ACCOUNTS } from "./fixtures/fixture.ts";
import { RATELIMIT_FIXTURES } from "./fixtures/ratelimit.ts";
import { SERVICE_FIXTURES } from "./fixtures/service.ts";
import { SESSION_FIXTURES } from "./fixtures/session.ts";

const FIXTURES = [
  ...ACCOUNT_FIXTURES,
  ...CREDENTIAL_FIXTURES,
  ...RATELIMIT_FIXTURES,
  ...SERVICE_FIXTURES,
  ...AGENTS_FIXTURES,
  ...SESSION_FIXTURES,
];

const key = (r: { readonly method: string; readonly path: string }): string =>
  r.method + " " + r.path;

void describe("auth's clients", () => {
  void it("cover every route, and only the routes", () => {
    const routes = [...Routes.ACCOUNT_ROUTES, ...Routes.SERVICE_ROUTES].map(
      key,
    );
    assert.deepEqual([...Object.keys(CALLS)].sort(), [...routes].sort());
  });

  for (const f of FIXTURES)
    void it(f.name, async () => {
      const call = CALLS[f.method + " " + f.route];
      assert.ok(call !== undefined, f.method + " " + f.route);
      const sent: Sent[] = [];
      let answer: unknown;
      let error: unknown;
      try {
        answer = await call(f, sent);
      } catch (e) {
        error = e;
      }
      assert.equal(sent.length, 1);
      const [request] = sent;
      assert.ok(request !== undefined);
      assert.equal(
        request.name,
        f.account === null
          ? null
          : Account.objectName({ accountId: ACCOUNTS[f.account] }),
      );
      assert.equal(request.method, f.method);
      assert.equal(request.path, f.path);
      assert.equal(request.authorization, "Bearer " + TOKEN);
      assert.deepEqual(request.body, f.body);
      if (f.status >= 200 && f.status < 300) {
        assert.equal(error, undefined);
        assert.deepEqual(answer ?? null, f.answer);
      } else {
        assert.ok(error instanceof HttpError, String(error));
        assert.equal(error.status, f.status);
      }
    });
});
