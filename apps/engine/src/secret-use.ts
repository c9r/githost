// A held-back codespace secret at the key door (MECHANISMS.md §9; program projects/keys/notebooks/secrets-held.md):
// the machine holds only a stand-in, and a request carrying it toward one of the secret's hosts gets the value
// here, if githost says so now.
//
// - A held-back secret's stand-in id is `<scope>:<NAME>` (`a12:CLOUDFLARE_API_TOKEN`, `r7:DEPLOY_TOKEN`): the
//   level it's kept at and its name. A saved key's is `r12.7` (lib's KeyPlace.parseKeyId), so the two never meet.
// - Whether this machine may use it is asked of api's POST /api/runner/secrets/use, on the container's own claim,
//   which judges by the start's rule afresh: deleted, deselected for the repository or the agent, no longer held
//   back, or the agent stopped, and it's refused.
// - An answer is kept in this isolate's memory for CACHE_MS, so a machine making many calls asks once per
//   CACHE_MS and per secret, writing nothing (§9's "egress swap, cache hit: 0 R, 0 W"). That's the bound on
//   "revoked within seconds". Each request is still judged here against the place the answer gave (lib's
//   KeyPlace.judge: host, headers, and the calls it may go with), so a cached yes never covers another call.
//
// Subrequests: 0 on a cache hit; 1 on a miss.
import * as KeyPlace from "@githost/lib/key-place";
import type * as AgentGithost from "./agent-githost.ts";
import type * as KeyEgress from "./key-egress.ts";

/** How long an answer stands: the most a revocation waits at the door. */
const CACHE_MS = 10_000;
/** Most answers kept at once in an isolate: past it, the oldest go first. */
const MAX_CACHED = 1024;

const SECRET_ID = /^([ra][1-9]\d{0,15}):([A-Z_][A-Z0-9_]{0,254})$/;

/** Whether a stand-in's id is a held-back codespace secret's. */
const isSecretId = (key: string): boolean => SECRET_ID.test(key);

/** What a held-back secret's box is sealed for: repo's codespaces.ts boxContext, from the id alone. */
function boxContextOf(key: string): string | undefined {
  const [, scope, name] = SECRET_ID.exec(key) ?? [];
  return scope === undefined || name === undefined
    ? undefined
    : "codespace-secret " + scope + " " + name;
}

type Use =
  | {
      readonly may: true;
      readonly box: string;
      readonly place: KeyPlace.Place;
      /** The repository level the box was sealed for, when a restore brought it from there. */
      readonly sealedAs: string | undefined;
    }
  | { readonly may: false; readonly message: string };

/** How much of a refused call's path its refusal repeats. */
const MAX_PATH_SAID = 200;

interface Cached {
  readonly until: number;
  readonly use: Use;
}

/** Per isolate: the key door's entrypoints share it. Keyed by machine (the agent's container) and secret. */
const cache = new Map<string, Cached>();

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** api's answer, read with care: anything else is no answer, and the value isn't sent. */
function useOf(v: unknown): Use {
  if (isRecord(v) && v.may === false && typeof v.message === "string")
    return { may: false, message: v.message };
  if (!isRecord(v) || v.may !== true || typeof v.box !== "string")
    throw new Error("/api/runner/secrets/use: an answer of no known form");
  const place = KeyPlace.readPlace(v.place);
  if (typeof place === "string")
    throw new Error("/api/runner/secrets/use: " + place);
  const { sealedAs } = v;
  if (
    sealedAs !== undefined &&
    (typeof sealedAs !== "string" || !/^r[1-9]\d{0,15}$/.test(sealedAs))
  )
    throw new Error("/api/runner/secrets/use: an answer of no known form");
  return { may: true, box: v.box, place, sealedAs };
}

const SAYS: Readonly<Record<KeyPlace.Refusal, string>> = {
  host: "isn't held back for this host",
  header: "doesn't go in that header here",
  method: "doesn't go with this method here",
  path: "doesn't go with this call here",
};

/** Why not, the call it was, and who can change that: an agent has only these words to go by. */
function refusalOf(
  question: KeyEgress.Question,
  why: KeyPlace.Refusal,
): string {
  const path = question.path.replace(/[?#].*$/s, "").slice(0, MAX_PATH_SAID);
  return (
    `${question.key.slice(question.key.indexOf(":") + 1)} ${SAYS[why]}: ` +
    `${question.method} ${question.host}${path}. ` +
    "Whoever sets this secret can let it go there with its `held_back`."
  );
}

/** Kept for CACHE_MS, the oldest dropped past MAX_CACHED. */
function keep(id: string, use: Use, now: number): void {
  cache.delete(id);
  cache.set(id, { until: now + CACHE_MS, use });
  while (cache.size > MAX_CACHED) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * May the agent's machine `of` use this held-back secret for this call now: the key door's question (key-egress.ts),
 * answered from the cache or one call to githost. Throws when githost doesn't answer, which says nothing about
 * the secret: the door refuses the call, and asks again on the next.
 */
async function askSecretUse(
  of: AgentGithost.Of,
  question: KeyEgress.Question,
  call: (secret: string) => Promise<unknown>,
  now: number = Date.now(),
): Promise<KeyEgress.Answer> {
  const id = "agent/" + String(of.agentId) + "/" + question.key;
  const had = cache.get(id);
  let use: Use;
  if (had !== undefined && had.until > now) use = had.use;
  else {
    use = useOf(await call(question.key));
    keep(id, use, now);
  }
  if (!use.may) return { may: false, message: use.message };
  const verdict = KeyPlace.judge(use.place, question);
  if (!verdict.may)
    return {
      may: false,
      message: refusalOf(question, verdict.why),
    };
  return {
    may: true,
    box: use.box,
    where: { hosts: use.place.hosts, headers: use.place.headers },
    ...(use.sealedAs === undefined
      ? {}
      : {
          sealedAs:
            use.sealedAs + question.key.slice(question.key.indexOf(":")),
        }),
  };
}

/** For tests: forget every answer. */
const forget = (): void => {
  cache.clear();
};

export { CACHE_MS, askSecretUse, boxContextOf, forget, isSecretId };
