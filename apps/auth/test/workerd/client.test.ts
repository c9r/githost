// auth's typed clients against the contract: every route has a client, and every fixture, sent
// through its route's client, makes exactly the fixture's request and decodes its answer (or throws
// its error as HttpError). It runs in workerd so the fakes answer with Workers' own Response.

import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it } from "vitest";
import * as Account from "../../src/account/account.ts";
import * as Routes from "../../src/routes.ts";
import { ACCOUNTS } from "../fixtures/fixture.ts";
import { CALLS } from "./client-calls.ts";
import { CASES } from "./client-cases.ts";
import { TOKEN, type Sent } from "./client-replay.ts";

const key = (r: { readonly method: string; readonly path: string }): string =>
  r.method + " " + r.path;

describe("auth's clients", () => {
  it("cover every route, and only the routes", () => {
    const routes = [...Routes.ACCOUNT_ROUTES, ...Routes.SERVICE_ROUTES].map(
      key,
    );
    expect([...Object.keys(CALLS)].sort()).toEqual([...routes].sort());
  });

  for (const { f, call } of CASES)
    it(f.name, async () => {
      const sent: Sent[] = [];
      let answer: unknown;
      let error: unknown;
      try {
        answer = await call(sent);
      } catch (e) {
        error = e;
      }
      expect(sent).toHaveLength(1);
      const [request] = sent;
      if (request === undefined) throw new Error("nothing sent");
      expect(request.name).toBe(
        f.account === null
          ? null
          : Account.objectName({ accountId: ACCOUNTS[f.account] }),
      );
      expect(request.method).toBe(f.method);
      expect(request.path).toBe(f.path);
      expect(request.authorization).toBe("Bearer " + TOKEN);
      expect(request.body).toEqual(f.body);
      if (f.status >= 200 && f.status < 300) {
        expect(error).toBeUndefined();
        expect(answer ?? null).toEqual(f.answer);
      } else {
        expect(error).toBeInstanceOf(HttpError);
        expect(error).toMatchObject({ status: f.status });
      }
    });
});
