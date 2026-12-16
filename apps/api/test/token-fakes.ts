// auth's token routes at an account, as the fakes answer them (src/rest/tokens-ops.ts): one token,
// narrowed to acceptance/pin (501).
import type { Answer, Sent } from "./fakes.ts";

const TOKEN_ID = "00000000-0000-4000-8000-0000000000aa";

const TOKEN_VIEW = {
  accountId: 2 ** 40 + 1025,
  tokenId: TOKEN_ID,
  kind: "p",
  name: "ci",
  full: false,
  permissions: { contents: "write" },
  repositories: [501],
  refs: null,
  paths: null,
  agentsOrg: null,
  expiresAt: 2_000_000_000_000,
  lastUsedAt: null,
  revokedAt: null,
  createdAt: 1_700_000_000_000,
  madeBy: 101,
  madeWith: "signed-in",
};

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null
    ? Reflect.get(value, key)
    : undefined;

function tokenAccount(s: Sent): Answer | undefined {
  if (s.path === "/tokens" && s.method === "GET")
    return { status: 200, body: { tokens: [TOKEN_VIEW], more: true } };
  if (s.path === "/tokens" && s.method === "POST")
    return {
      status: 201,
      body: {
        token: "ghp_secret",
        // As it was asked: the organization whose agents it manages, and when it ends.
        view: {
          ...TOKEN_VIEW,
          name: "new",
          agentsOrg: field(s.body, "agentsOrg") ?? null,
          expiresAt:
            field(field(s.body, "expires"), "kind") === "never"
              ? null
              : TOKEN_VIEW.expiresAt,
        },
      },
    };
  if (s.path.split("?")[0] === "/tokens/" + TOKEN_ID + "/agents")
    return {
      status: 200,
      body: {
        agents: [
          { agentId: 2 ** 40 + 1025, at: 1_700_000_000_000 },
          { agentId: 2 ** 40 + 999_999, at: 1_700_000_000_001 },
        ],
        next: 2 ** 40 + 999_999,
      },
    };
  if (s.path.split("?")[0] === "/tokens/" + TOKEN_ID + "/runners")
    return {
      status: 200,
      body: {
        runners: [
          {
            ownerId: 101,
            runnerId: "0a",
            name: "laptop",
            at: 1_700_000_000_000,
          },
          {
            ownerId: 999_999,
            runnerId: "0b",
            name: "ci",
            at: 1_700_000_000_001,
          },
        ],
        next: "0b",
      },
    };
  if (s.path === "/tokens/" + TOKEN_ID && s.method === "DELETE")
    return { status: 204, body: null };
  return undefined;
}

export { TOKEN_ID, TOKEN_VIEW, tokenAccount };
