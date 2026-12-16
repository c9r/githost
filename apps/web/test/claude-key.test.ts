// The Claude key's refusals (src/lib/account/claude-key.ts) in the person's words: each of auth's
// types beside the field, Anthropic being away apart from a fault, and anything else let through.
import { ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "@githost/lib/http-error";
import { claudeRefusal } from "../src/lib/account/claude-key.ts";

const refused = (status: number, type: string, message = "") =>
  new HttpError({ status, type, message });
const me = { login: "ines", org: false };

void test("each of auth's refusals is said, and only Anthropic being away is no fault", () => {
  const said = (e: HttpError) => claudeRefusal(e, me);
  ok(
    said(refused(422, "subscription-token"))?.why.includes("subscription") ===
      true,
  );
  ok(
    said(refused(422, "key-refused"))?.why.startsWith(
      "Anthropic doesn’t accept",
    ) === true,
  );
  const away = said(refused(503, "anthropic-away"));
  strictEqual(away?.away, true);
  ok(away.why.includes("wasn’t saved"));
  for (const type of [
    "subscription-token",
    "key-refused",
    "invalid",
    "no-containers",
  ])
    strictEqual(said(refused(422, type))?.away, false, type);
});

void test("a stand-in's refusal names what it takes; any other shape asks for an API key", () => {
  ok(
    claudeRefusal(
      refused(422, "invalid", "key: … starting sk-ant-stand-in-"),
      me,
    )?.why.includes("sk-ant-stand-in-") === true,
  );
  ok(
    claudeRefusal(
      refused(422, "invalid", "key: an Anthropic API key"),
      me,
    )?.why.includes("start sk-ant-") === true,
  );
});

void test("someone who may not give it is told who may; anything else isn't a refusal", () => {
  ok(
    claudeRefusal(refused(403, "forbidden"), {
      login: "geo",
      org: true,
    })?.why.includes("geo’s owners") === true,
  );
  strictEqual(claudeRefusal(refused(500, "internal"), me), undefined);
  strictEqual(claudeRefusal(new Error("not an HttpError"), me), undefined);
});
