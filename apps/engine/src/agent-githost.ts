// githost, as the runner of one agent's container: the engine Worker's calls to api's /api/runner, for
// the container (agent-egress.ts) and about it (container-domain.ts). There's no credential for that
// runner anywhere. Each call is signed here with the engine's own key, for a minute, and names the
// agent: auth reads what it may do from the agent's container's row every time (auth's
// runner-ops.ts verifyContainer). Sent to the instance's public origin, like a computer's, because this
// Worker binds nothing of the platform's.
import { CLAIMS_MS } from "@githost/lib/claims";
import { importSigningKey, signClaims } from "@githost/lib/claims-sign";
import { openBox } from "@githost/lib/sealed-box";
import type * as ClaudeUsage from "./claude-usage.ts";

/** Whose container it is. From repo's seal and row at boot, never from anything the container says. */
interface AgentOf {
  /** The container's runner, which is this object's name and its folder's prefix. */
  readonly runnerId: string;
  readonly ownerId: number;
  readonly agentId: number;
}

interface AgentGithost {
  /** The instance's public origin (RUNNER_GATEWAY). */
  readonly origin: string;
  /** The engine's service ring (SERVICE_KEYS). */
  readonly serviceKeys: string;
  /** What opens a Claude key (CLAUDE_KEYS). */
  readonly claudeKeys: string;
  /** Claude's API's origin (CLAUDE_API). */
  readonly claudeApi: string;
  /** The operator's own token and the one account it's for (CLAUDE_TOKEN). */
  readonly claudeToken: {
    readonly account: string;
    readonly token: string | undefined;
  };
  /**
   * The keys ring codespace secrets are sealed to: what opens the owner's Claude credential and a person's Remote
   * Control login (KEYS_PRIVATE_KEYS), and what seals a refreshed login back (KEYS_PUBLIC_KEYS, the same value repo
   * has). Either "" or undefined: no codespace secret opens here.
   */
  readonly keys: {
    readonly open: string | undefined;
    readonly seal: string;
  };
  readonly send: (request: Request) => Promise<Response>;
}

/**
 * May the agent call Claude: with this API key, or the operator's own token; or not, and why, in words
 * its person can act on.
 */
type AgentSpend =
  | {
      readonly may: true;
      readonly kind: "key" | "token";
      readonly key: string;
      /** The agent whose budget let the call go, and takes what it used; undefined: githost said none. */
      readonly budgetId?: number | undefined;
    }
  | { readonly may: false; readonly message: string };

/** What a call to Claude used, as its answer said. */
interface AgentUsed {
  /** The engine's id for it: a retry counts once. */
  readonly call: string;
  /** The budget that let it go; undefined: githost works it out. */
  readonly budgetId: number | undefined;
  readonly at: number;
  readonly usage: ClaudeUsage.Used;
}

/** The headers a call for this agent's container carries: the claim, and the account to ask. */
async function claimOf(
  githost: AgentGithost,
  of: AgentOf,
): Promise<Readonly<Record<string, string>>> {
  const key = await importSigningKey(githost.serviceKeys, {
    iss: "engine",
    ring: "service",
  });
  const now = Date.now();
  const claim = await signClaims(
    key,
    {
      sub: { kind: "service", purpose: "container", for: of.agentId },
      aud: ["auth"],
      exp: now + CLAIMS_MS,
      rid: crypto.randomUUID(),
    },
    now,
  );
  return {
    authorization: "Bearer " + claim,
    "x-githost-owner": String(of.ownerId),
  };
}

/** One call as the container's runner. */
async function callAs(
  githost: AgentGithost,
  of: AgentOf,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<Response> {
  return await githost.send(
    new Request(new URL(path, githost.origin), {
      method,
      headers: {
        ...(await claimOf(githost, of)),
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual",
    }),
  );
}

/**
 * What one call to Claude used, as Claude's answer said, told to the agent's record: the agent's
 * spend (claude-usage.ts). One call. Throws when githost doesn't take it.
 */
async function used(
  githost: AgentGithost,
  of: AgentOf,
  what: AgentUsed,
): Promise<void> {
  const response = await callAs(
    githost,
    of,
    "POST",
    "/api/runner/claude/used",
    { agent: of.agentId, ...what },
  );
  await response.body?.cancel();
  if (!response.ok)
    throw new Error("githost answered " + String(response.status));
}

/** What an account's codespace secret is bound to: as repo's Codespaces.boxContext, at an account's level. */
const secretContext = (accountId: number, name: string): string =>
  "codespace-secret a" + String(accountId) + " " + name;

/** What a key's box is bound to: as auth's claude.ts boxContext. */
const boxContext = (ownerId: number): string =>
  "claude-key a" + String(ownerId);

const ANTHROPIC = "https://api.anthropic.com";
/** A key or token nobody could take for a real one. */
const MADE_UP = /^(?:sk-ant-(?:oat01-)?)?stand-in-/;
/**
 * A Claude subscription's token (`claude setup-token`), which only a site administrator may give
 * (auth's claude.ts): Claude Code takes it as CLAUDE_CODE_OAUTH_TOKEN, and Anthropic as a bearer.
 */
const SUBSCRIPTION_TOKEN = /^sk-ant-o[ar]t/;

/**
 * `spend`, unless it would send a real key somewhere that isn't Anthropic: a test instance's CLAUDE_API
 * names a stand-in, and one left there would be handed every key and the operator's token.
 */
function onlyToAnthropic(githost: AgentGithost, spend: AgentSpend): AgentSpend {
  if (!spend.may || githost.claudeApi === ANTHROPIC || MADE_UP.test(spend.key))
    return spend;
  console.error(
    JSON.stringify({
      event: "claude-api",
      message:
        "CLAUDE_API isn't " +
        ANTHROPIC +
        ", so only a made-up key (stand-in-…) is sent there. This one wasn't",
      kind: spend.kind,
    }),
  );
  return {
    may: false,
    message:
      "This githost is set to call a stand-in for Claude, so it won't send a real key",
  };
}

/** Which credential a spend answer gives: its source and name, never a value. */
type CredentialSource =
  | "codespace:CLAUDE_CODE_OAUTH_TOKEN"
  | "codespace:ANTHROPIC_API_KEY"
  | "operator-token"
  | "claude-key";

/**
 * `spend`, with which credential it gives said in the log (source and name only, never a value), so whoever
 * reads the engine's logs can tell an owner's codespace secret from the fallbacks (keys-lead, cs-2).
 */
function said(
  of: AgentOf,
  source: CredentialSource,
  spend: AgentSpend,
): AgentSpend {
  if (spend.may)
    console.log(
      JSON.stringify({
        event: "claude-credential",
        agent: of.agentId,
        owner: of.ownerId,
        source,
      }),
    );
  return spend;
}

/**
 * May this agent call Claude now, and with what key: asked before every call (`call`: a message's id,
 * which its budget is asked for) and every start, and
 * kept by nobody, so a key removed or an agent revoked stops at the next. Throws when githost doesn't
 * answer, which is no answer about the key.
 */
async function spendOf(
  githost: AgentGithost,
  of: AgentOf,
  call?: string,
): Promise<AgentSpend> {
  const response = await callAs(
    githost,
    of,
    "POST",
    "/api/runner/claude",
    call === undefined ? undefined : { call },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("githost answered " + String(response.status));
  }
  const answer: unknown = await response.json();
  const part = (name: string): unknown => Reflect.get(Object(answer), name);
  if (part("may") !== true) {
    const message = part("message");
    return {
      may: false,
      message:
        typeof message === "string"
          ? message
          : "This agent may not call Claude",
    };
  }
  const budgetId = part("budgetId");
  const from = (spend: AgentSpend): AgentSpend =>
    spend.may && typeof budgetId === "number" ? { ...spend, budgetId } : spend;
  const box = part("box");
  const name = part("name");
  if (name === "CLAUDE_CODE_OAUTH_TOKEN" || name === "ANTHROPIC_API_KEY") {
    // The owner's own codespace secret (program projects/keys/notebooks/codespace-secrets.md), opened in memory
    // for this call only. A value pasted with a trailing newline is the same token.
    const opened =
      typeof box === "string" && githost.keys.open !== undefined
        ? (
            await openBox(
              githost.keys.open,
              secretContext(of.ownerId, name),
              box,
            )
          )?.trim()
        : undefined;
    return opened === undefined || opened === ""
      ? {
          may: false,
          message:
            "githost can't open this agent's " +
            name +
            " codespace secret: set it again",
        }
      : said(
          of,
          name === "CLAUDE_CODE_OAUTH_TOKEN"
            ? "codespace:CLAUDE_CODE_OAUTH_TOKEN"
            : "codespace:ANTHROPIC_API_KEY",
          from(
            onlyToAnthropic(githost, {
              may: true,
              kind:
                name === "CLAUDE_CODE_OAUTH_TOKEN" ||
                SUBSCRIPTION_TOKEN.test(opened)
                  ? "token"
                  : "key",
              key: opened,
            }),
          ),
        );
  }
  if (box === null) {
    // auth said whose agent it is, from its own record. Checked against this Worker's setting too, so
    // neither one alone gives the token to an account.
    const { account, token } = githost.claudeToken;
    return token !== undefined &&
      token !== "" &&
      account === String(of.ownerId) &&
      part("ownerId") === of.ownerId
      ? said(
          of,
          "operator-token",
          from(
            onlyToAnthropic(githost, { may: true, kind: "token", key: token }),
          ),
        )
      : {
          may: false,
          message: "This githost has no Claude token for this account's agents",
        };
  }
  const key =
    typeof box === "string"
      ? await openBox(githost.claudeKeys, boxContext(of.ownerId), box)
      : undefined;
  return key === undefined
    ? {
        may: false,
        message:
          "githost can't open the Claude key it was given: give it again",
      }
    : said(
        of,
        "claude-key",
        from(
          onlyToAnthropic(githost, {
            may: true,
            kind: SUBSCRIPTION_TOKEN.test(key) ? "token" : "key",
            key,
          }),
        ),
      );
}

/**
 * Whether Anthropic still takes the key (GET /v1/models, which costs nothing), asked as a container
 * starts: a key withdrawn since it was given refuses the start in Anthropic's words, rather than
 * starting a container whose every call fails. undefined when it takes the key, or doesn't answer
 * well, which is no word about the key. Only for an API key, sent only where spendOf allowed it.
 */
async function keyRefused(
  githost: AgentGithost,
  spend: AgentSpend,
): Promise<string | undefined> {
  if (!spend.may || spend.kind !== "key") return undefined;
  let response: Response;
  try {
    response = await githost.send(
      new Request(githost.claudeApi + "/v1/models?limit=1", {
        headers: { "x-api-key": spend.key, "anthropic-version": "2023-06-01" },
        redirect: "manual",
      }),
    );
  } catch {
    return undefined;
  }
  if (response.status !== 401 && response.status !== 403) {
    await response.body?.cancel();
    return undefined;
  }
  const answer: unknown = await response.json().catch(() => null);
  const said: unknown = Reflect.get(
    Object(Reflect.get(Object(answer), "error")),
    "message",
  );
  return (
    "Anthropic refused this agent's Claude key: " +
    (typeof said === "string"
      ? said.split(spend.key).join("[the key]").slice(0, 300)
      : "give githost another")
  );
}

export type {
  AgentGithost as Githost,
  AgentOf as Of,
  AgentSpend as Spend,
  AgentUsed as Used,
};
export {
  boxContext,
  callAs,
  claimOf,
  keyRefused,
  secretContext,
  spendOf,
  used,
};
