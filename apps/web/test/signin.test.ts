// Every code auth's sign-in endpoints can redirect with has a sentence on the page it lands on,
// so a person never sees a raw code or the generic fallback for a failure auth names.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLAIM_ERRORS as claimCodes,
  JOIN_ERRORS as joinCodes,
  SIGNIN_ERRORS as signinCodes,
} from "@githost/auth/service";
import {
  CLAIM_ERRORS,
  JOIN_ERRORS,
  SIGNIN_ERRORS,
  errorText,
} from "../src/lib/signin.ts";

const lists = [
  ["/signin", signinCodes, SIGNIN_ERRORS],
  ["the username page", joinCodes, JOIN_ERRORS],
  ["the claim page", claimCodes, CLAIM_ERRORS],
] as const;

void test("every error code auth redirects with has a sentence in web", () => {
  for (const [page, codes, sentences] of lists)
    for (const code of codes) {
      const s = sentences[code];
      assert.ok(
        typeof s === "string" && s.length > 0,
        `auth can send ${page} ?error=${code}, and lib/signin.ts has no sentence for it`,
      );
      assert.ok(
        /\.$/.test(s),
        `${page}'s sentence for ${code} ends a sentence`,
      );
    }
});

void test("web says nothing for a code auth doesn't send", () => {
  for (const [page, codes, sentences] of lists)
    for (const code of Object.keys(sentences))
      assert.ok(
        (codes as readonly string[]).includes(code),
        `lib/signin.ts has a sentence for ${page} ?error=${code}, which auth never sends`,
      );
});

void test("an unknown or empty code on /signin reads as a plain failure, never the code", () => {
  assert.equal(errorText(null), null);
  assert.equal(errorText(""), null);
  assert.equal(errorText("<b>x</b>"), "Signing in didn't work. Start again.");
});
