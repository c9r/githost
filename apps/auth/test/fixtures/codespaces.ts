// The codespaces aspect's contract fixtures: who may read or change an account's Codespaces secrets, and
// the claim auth signs for its keys object. No secret's value is ever here.
import type * as CodespacesOps from "../../src/codespaces/codespaces-ops.ts";
import { ACCOUNTS, type Fixture } from "./fixture.ts";

const claim = {
  name: "a person may read their own codespace secrets, and is given the claim to",
  method: "POST",
  route: "/codespaces/claim",
  path: "/codespaces/claim",
  account: "person",
  caller: { kind: "seal", as: "person", token: "session" },
  body: { write: false },
  status: 200,
  answer: { token: "", by: ACCOUNTS.person },
  match: ["by"],
} satisfies Fixture<CodespacesOps.ClaimBody, CodespacesOps.ClaimAnswer>;

const claimElsewhere = {
  name: "someone else may not read my codespace secrets",
  method: "POST",
  route: "/codespaces/claim",
  path: "/codespaces/claim",
  account: "person",
  caller: { kind: "seal", as: "stranger", token: "session" },
  body: { write: false },
  status: 403,
  answer: { type: "forbidden", message: "Not allowed" },
  match: ["type"],
} satisfies Fixture<CodespacesOps.ClaimBody, CodespacesOps.ClaimAnswer>;

const CODESPACES_FIXTURES = { claim, claimElsewhere };

export { CODESPACES_FIXTURES };
