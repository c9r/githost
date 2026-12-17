// An agent's timeline over REST (docs/api/statuses.md, "Timeline"): what it said (statuses), was
// told and told others (messages, whole) and pushed, and what was done to it (acts), one list newest
// first.
//
//   GET /api/v3/users/:agent/timeline           one agent's; ?with=<login> narrows to its messages with one account
//   GET /api/v3/users/:login/timeline/agents    an agent's agents (those it made), or every agent a person or organization owns, together
//
// ?kinds=message,status,push,act,session, ?told=steering, ?before=<next>, ?per_page= (30; at most
// 100). The answer is {events, next}: `next` is the next page's `before`, null at the end. One
// agent's whole read (no `with`) also says how many steering notes it hasn't heard
// (`unread_steering`), and whether the caller may send it one (`viewer.can_steer`).
//
// The stream (`kinds=status,message,session&told=steering`): what the agent said beside the notes
// that steer it, from a person or an agent above it in its chain, each with when and in which
// session it heard it (`read_at`, `read_in`), placed against its sessions' moments.
//
// The agent's home Tenant decides who reads (tenant/timeline/timeline-ops.ts): the agent, its chain
// and its home's owners; the account named in `with`, only that conversation. Pushes are the
// agent's own acts wherever it acted, so the page leaves out repositories the caller doesn't read,
// as activity does. Calls past the caller's: the logins (1, or 2 with `with`), the Tenant (1), the
// names (1), the repositories (1, only when the page has pushes).
import {
  accountsByLogins,
  agentsByLogins,
  reads,
} from "@githost/directory/read";
import { readable } from "@githost/repo/reads";
import * as TenantClient from "@githost/repo/tenant";
import type { Timeline } from "@githost/repo/tenant";
import { json } from "./rest-http.ts";
import { depsFor, type RestCall } from "./rest-ops.ts";
import {
  fail,
  find,
  loginsOf,
  signedIn,
  statusOut,
  tenant,
  type Found,
  type SignedIn,
} from "./statuses-ops.ts";

const PAGE = 30;
const KINDS: readonly Timeline.Kind[] = [
  "message",
  "status",
  "push",
  "act",
  "session",
];

const iso = (ms: number): string => new Date(ms).toISOString();

/** `kinds`, `told`, `before` and `per_page`. */
function askOf(url: URL): Omit<Timeline.Query, "of" | "with"> {
  const told = url.searchParams.get("told");
  if (told !== null && told !== "steering")
    throw fail(422, "told is steering, or not given");
  const kinds = (url.searchParams.get("kinds") ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter((k) => k !== "");
  const known = kinds.filter((k): k is Timeline.Kind =>
    KINDS.some((t) => t === k),
  );
  if (known.length !== kinds.length)
    throw fail(422, "kinds are " + KINDS.join(", "));
  const what = (url.searchParams.get("what") ?? "")
    .split(",")
    .map((w) => w.trim())
    .filter((w) => w !== "");
  if (what.length > 8 || what.some((w) => !/^[a-z][a-z-]{0,31}$/.test(w)))
    throw fail(422, "what is up to 8 comma-separated act kinds");
  const per = Number(url.searchParams.get("per_page") ?? PAGE);
  return {
    kinds: known,
    what,
    steering: told === "steering",
    before: url.searchParams.get("before"),
    limit: Number.isInteger(per) && per > 0 ? Math.min(per, 100) : PAGE,
  };
}

/** The account named in `with`: a person or an agent; 404 when there's none. */
async function withOf(call: RestCall): Promise<number | null> {
  const given = call.url.searchParams.get("with");
  if (given === null || given === "") return null;
  const directory = reads(call.env.directory);
  const key = given.toLowerCase();
  const found = given.includes("/")
    ? (await agentsByLogins(directory, [given])).get(key)
    : (await accountsByLogins(directory, [given])).get(key);
  if (found === undefined) throw fail(404, "Not Found");
  return found.id;
}

const typeOf = (kind: Timeline.AccountKind): "User" | "Bot" =>
  kind === "agent" ? "Bot" : "User";

async function page(
  call: RestCall,
  caller: SignedIn,
  who: Found,
  of: Timeline.Of,
  withId: number | null,
): Promise<Response> {
  const answer = await TenantClient.agentTimeline(
    tenant(call, caller),
    { tenantId: who.tenantId },
    {
      ...(of.kind === "agent"
        ? { accountId: of.accountId }
        : of.kind === "creator"
          ? { creatorId: of.accountId }
          : { all: true }),
      with: withId,
      ...askOf(call.url),
    },
  );
  const repoIds = [
    ...new Set(
      answer.events.flatMap((e) => (e.kind === "push" ? [e.repoId] : [])),
    ),
  ];
  const repos = new Map<number, string>();
  if (repoIds.length > 0) {
    const { found } = await readable((await depsFor(call, caller)).reads, {
      names: [],
      ids: repoIds,
    });
    for (const f of found) repos.set(f.repo.repoId, f.asked);
  }
  const ids = answer.events.flatMap((e) =>
    e.kind === "message"
      ? [e.agentId, e.fromId, e.toId]
      : e.kind === "status" && e.status.removed !== null
        ? [e.agentId, e.status.removed.by]
        : (e.kind === "act" || e.kind === "visit") && e.by !== null
          ? [e.agentId, e.by.id]
          : e.kind === "session" && e.by !== null
            ? [e.agentId, e.by]
            : [e.agentId],
  );
  const login = await loginsOf(call, ids);
  const party = (id: number, kind: Timeline.AccountKind) => ({
    login: login(id),
    type: typeOf(kind),
    avatar_url: call.url.origin + "/avatars/" + login(id),
  });
  const events = answer.events.flatMap((e): Record<string, unknown>[] => {
    const base = { id: e.id, at: iso(e.at), agent: login(e.agentId) };
    switch (e.kind) {
      case "message":
        return [
          {
            ...base,
            kind: "message",
            direction: e.direction,
            from: party(e.fromId, e.fromKind),
            to: party(e.toId, e.toKind),
            text: e.text,
            session: e.session,
            ...(e.direction === "received"
              ? {
                  steering: e.steering,
                  read_at: e.heard === null ? null : iso(e.heard.at),
                  read_in:
                    e.heard === null || e.heard.session === null
                      ? null
                      : { session: e.heard.session, at: iso(e.heard.at) },
                }
              : {}),
          },
        ];
      case "status":
        return [
          {
            ...base,
            kind: "status",
            status: statusOut(e.status, base.agent, login),
          },
        ];
      case "push": {
        const repository = repos.get(e.repoId);
        return repository === undefined
          ? []
          : [
              {
                ...base,
                kind: "push",
                repository,
                ref: e.ref,
                before: e.before,
                after: e.after,
              },
            ];
      }
      case "session":
        return [
          {
            ...base,
            kind: "session",
            session: e.session,
            moment: e.moment,
            why: e.why,
            until: e.until === null ? null : iso(e.until),
            detail: e.detail,
            // Who stopped or retired it. An agent's login is always owner/name.
            by:
              e.by === null
                ? null
                : {
                    login: login(e.by),
                    type: login(e.by).includes("/") ? "Bot" : "User",
                  },
          },
        ];
      case "act":
        return [
          {
            ...base,
            kind: "act",
            act: e.act,
            what: e.what,
            by:
              e.by === null
                ? null
                : {
                    login: login(e.by.id),
                    type: e.by.kind === "agent" ? "Bot" : "User",
                  },
            admin: e.admin,
            session: e.session,
            why: e.why,
            before: e.before,
            after: e.after,
          },
        ];
      case "visit":
        return [
          {
            ...base,
            kind: "visit",
            by:
              e.by === null
                ? null
                : {
                    login: login(e.by.id),
                    type: e.by.kind === "agent" ? "Bot" : "User",
                  },
            from: iso(e.from),
            to: iso(e.to),
            session: e.session,
            shell: e.shell,
            took: e.took,
            put: e.put,
          },
        ];
    }
  });
  return json({
    events,
    next: answer.next,
    ...(answer.unheard === null
      ? {}
      : {
          unread_steering: answer.unheard,
          // Whoever reads its whole timeline answers for it (its chain, its owner, its home's
          // owners), and its Inbox takes their messages; the agent itself doesn't steer itself.
          viewer: {
            can_steer:
              of.kind === "agent" && caller.principal.id !== of.accountId,
          },
        }),
  });
}

/** @route GET /api/v3/users/:agent/timeline */
async function getTimeline(call: RestCall, login: string): Promise<Response> {
  const caller = await signedIn(call, false);
  const who = await find(call, login);
  if (!who.agent) throw fail(404, "Not Found");
  return await page(
    call,
    caller,
    who,
    { kind: "agent", accountId: who.id },
    await withOf(call),
  );
}

/** @route GET /api/v3/users/:login/timeline/agents */
async function getAgentsTimeline(
  call: RestCall,
  login: string,
): Promise<Response> {
  const caller = await signedIn(call, false);
  const who = await find(call, login);
  if (call.url.searchParams.has("with"))
    throw fail(422, "with is for one agent's timeline");
  return await page(
    call,
    caller,
    who,
    who.agent ? { kind: "creator", accountId: who.id } : { kind: "all" },
    null,
  );
}

export { getAgentsTimeline, getTimeline };
