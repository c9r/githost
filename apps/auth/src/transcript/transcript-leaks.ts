// githost credentials in a transcript append (program projects/platform/issues/secret-scanning.md),
// scanned at the agent's own object before the bytes are stored, which is the only way a session's
// text reaches a reader. The append is scanned with the last LEAK_TAIL bytes stored before it, so a
// credential split across two appends is still found.
//
// - Every match's secret is written over with `*`, byte for byte, so offsets hold.
// - A credential of the agent or of an account in its chain (its person, its organization chain) is
//   redacted and nothing more: everyone who can read the transcript already answers for the agent,
//   and an agent that prints its environment doesn't lose its session mid-turn.
// - Anyone else's is ended at their account: one call each for at most MAX_REVOKE_NOW accounts, then
//   a transcript/leaked message each, on this object's queue.
// - A credential split across appends has its first half stored already, unredacted, so it's ended
//   whoever's it is: the agent's own here, at no call.
//
// Nothing is logged of a credential but its account and where it was: never its text or its hash.
import { credentialHash } from "@githost/lib/claims-cache";
import { HttpError } from "@githost/lib/http-error";
import { findLeaks, LEAK_TAIL, redact, type Leak } from "@githost/lib/leaked";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type * as Account from "../account/account.ts";
import * as AgentsSql from "../agents/agents-sql.ts";
import * as CredentialClient from "../credential/credential-client.ts";
import * as LeakedOps from "../credential/leaked-ops.ts";
import { signService } from "../sign.ts";
import * as StreamOps from "../stream/stream-ops.ts";
import type * as Transcript from "./transcript.ts";
import * as TranscriptSql from "./transcript-sql.ts";

/** Most other accounts one append calls: the rest are queued, a message each. */
const MAX_REVOKE_NOW = 4;

/** Ending another account's leaked credentials, off the append's request. */
interface TranscriptLeakedMessage {
  readonly type: "transcript/leaked";
  readonly accountId: number;
  readonly hashes: readonly string[];
  readonly where: string;
  /** For a computer's key, which isn't ended: what became of it here. */
  readonly note?: string;
}

/** An append's bytes as they're to be stored, and the tail to keep once it's recorded. */
interface Scanned {
  readonly stored: Uint8Array;
  readonly tail: Uint8Array;
}

/**
 * Scan `bytes`, appended at `start`, with the stored bytes before it: what to store (redacted), and
 * the tail to keep. Credentials outside the agent's chain are ended (answerLeaks).
 */
async function scanAppend(
  access: Account.ContextAccess,
  ref: Transcript.Ref,
  start: number,
  bytes: Uint8Array,
  now: number,
): Promise<Scanned> {
  const { context } = access;
  const before = TranscriptSql.selectTail(context.sql, ref, start);
  const joined = new Uint8Array(before.length + bytes.length);
  joined.set(before);
  joined.set(bytes, before.length);
  // What lies wholly in the tail was the last append's to find.
  const found = findLeaks(joined, Number.POSITIVE_INFINITY).leaks.filter(
    (l) => l.end > before.length,
  );
  if (found.length === 0) return { stored: bytes, tail: tailOf(joined) };
  await answerLeaks(
    context,
    access.rid,
    {
      session: ref.session,
      offset: start - before.length,
      stored: before.length,
    },
    found,
    now,
  );
  const redacted = redact(joined, found);
  return {
    stored: redacted.slice(before.length),
    tail: tailOf(redacted),
  };
}

/**
 * What's done with the credentials an append's scan found (the policy above); the caller writes
 * `*` over every one's secret.
 * `found` are offsets into what was scanned, whose byte 0 is the transcript's `offset` and whose
 * first `stored` bytes were stored before (a tail): a credential starting there is split. The agent's
 * chain's, whole, are only logged; the agent's own split ones are ended here (no call); anyone else's
 * at their account. A computer's key isn't ended, so its owner is told of it, in the chain or not. One
 * call each for at most MAX_REVOKE_NOW accounts, then a transcript/leaked message each. At most MAX_REVOKE_NOW calls, and 1 to deliver the agent's narrowed grant.
 */
async function answerLeaks(
  context: Account.Context,
  rid: string,
  where: {
    readonly session: string;
    readonly offset: number;
    readonly stored: number;
  },
  found: readonly Leak[],
  now: number,
): Promise<void> {
  const self = context.entity.accountId;
  const chain = chainOf(context);
  const own: string[] = [];
  const others = new Map<number, string[]>();
  const computers = new Map<number, { hashes: Set<string>; split: boolean }>();
  for (const l of found) {
    const split = l.start < where.stored;
    if (l.token.startsWith("ghn_")) {
      // A computer is a person's or an organization's, never this agent's.
      if (l.accountId === self) continue;
      const of = computers.get(l.accountId) ?? {
        hashes: new Set(),
        split: false,
      };
      of.hashes.add(await credentialHash(l.token));
      of.split ||= split;
      computers.set(l.accountId, of);
      continue;
    }
    if (chain.has(l.accountId) && !split) {
      console.log(
        JSON.stringify({
          event: "credential-redacted",
          accountId: self,
          of: l.accountId,
          session: where.session,
          offset: where.offset + l.start,
        }),
      );
      continue;
    }
    const hash = await credentialHash(l.token);
    if (l.accountId === self) own.push(hash);
    else others.set(l.accountId, [...(others.get(l.accountId) ?? []), hash]);
  }
  let grantChanged = false;
  for (let i = 0; i < own.length; i += LeakedOps.MAX_LEAKED_HASHES) {
    const ended = LeakedOps.revokeLeaked(
      context,
      {
        hashes: own.slice(i, i + LeakedOps.MAX_LEAKED_HASHES),
        where: whereFor(chain, self, where.session),
        note: null,
      },
      now,
    );
    grantChanged ||= ended.grantChanged;
  }
  // Once however many batches the scan held, so the declared bound holds (rev-auth). Its home hears
  // of the narrowed grant on the stream's own retries if not now.
  if (grantChanged) await StreamOps.deliverNow(context, rid);
  const told = [
    ...[...others].map(([accountId, hashes]) => ({
      accountId,
      hashes,
      words: { where: whereFor(chain, accountId, where.session) },
    })),
    ...[...computers].map(([accountId, { hashes, split }]) => ({
      accountId,
      hashes: [...hashes],
      words: {
        where: chain.has(accountId)
          ? `in a conversation of ${possessive(context.entity.login)}`
          : whereFor(chain, accountId, where.session),
        note: split
          ? "It came in two pieces, and the first was kept before githost could tell what it was."
          : "It was hidden before it was kept.",
      },
    })),
  ];
  let called = 0;
  for (const { accountId, hashes, words } of told)
    for (let i = 0; i < hashes.length; i += LeakedOps.MAX_LEAKED_HASHES) {
      const message: TranscriptLeakedMessage = {
        type: "transcript/leaked",
        accountId,
        hashes: hashes.slice(i, i + LeakedOps.MAX_LEAKED_HASHES),
        ...words,
      };
      if (called < MAX_REVOKE_NOW) {
        called += 1;
        if (await endElsewhere(context, message, rid)) continue;
      }
      QueueSql.enqueue(context.sql, message, {
        priority: Queue.PRIORITY_BACKGROUND,
      });
    }
}

/**
 * Where a credential was found, in words for its holder `accountId`: the agent's own people (its chain)
 * hear which session; anyone else hears only that it was an agent's transcript, never another owner's
 * session id or that the agent is theirs (rev-auth).
 */
function whereFor(
  chain: ReadonlySet<number>,
  accountId: number,
  session: string,
): string {
  return chain.has(accountId)
    ? `in a transcript of one of your agent's sessions (${session})`
    : "in an agent's session transcript on githost";
}

/** An agent's own name (`sam/scout`: "scout") as whose something is: "scout's", "price-tables'". */
function possessive(login: string): string {
  const name = login.slice(login.lastIndexOf("/") + 1);
  return name.endsWith("s") ? `${name}'` : `${name}'s`;
}

/** The accounts whose credentials only get redacted here: the agent, its person, its chain. */
function chainOf(context: Account.Context): ReadonlySet<number> {
  const { entity, sql } = context;
  const ids = new Set<number>([entity.accountId]);
  if (entity.type === "Bot") ids.add(entity.ownerId);
  for (const id of AgentsSql.selectTree(sql, entity.accountId)?.chain ?? [])
    ids.add(id);
  return ids;
}

function tailOf(bytes: Uint8Array): Uint8Array {
  return bytes.slice(Math.max(0, bytes.length - LEAK_TAIL));
}

/** End `message`'s credentials at their account (1): whether it answered. */
async function endElsewhere(
  context: Account.Context,
  message: TranscriptLeakedMessage,
  rid: string,
): Promise<boolean> {
  try {
    await CredentialClient.postLeaked(
      {
        AccountDomain: context.env.AccountDomain,
        token: await signService({
          keys: context.env.SERVICE_KEYS,
          purpose: "leaked",
          aud: ["auth"],
          acting: { for: message.accountId },
          rid,
        }),
      },
      { accountId: message.accountId },
      {
        hashes: message.hashes,
        where: message.where,
        note: message.note ?? null,
      },
    );
    return true;
  } catch (error) {
    // No such account here: a token of the right shape that names an account this instance never
    // made (one printed from another instance, or a test's), so there's nothing to end. Done.
    if (error instanceof HttpError && error.status === 404) {
      console.log(
        JSON.stringify({
          event: "credential-leaked-no-account",
          accountId: message.accountId,
        }),
      );
      return true;
    }
    console.error(
      JSON.stringify({
        event: "credential-leaked-failed",
        accountId: message.accountId,
        error: String(error),
      }),
    );
    return false;
  }
}

/** The queued end of another account's leaked credentials: throws to be retried. */
async function receiveLeaked(
  context: Account.Context,
  message: TranscriptLeakedMessage,
): Promise<void> {
  if (!(await endElsewhere(context, message, crypto.randomUUID())))
    throw new Error("leaked credentials not ended yet");
}

export type { TranscriptLeakedMessage as LeakedMessage, Scanned };
export { MAX_REVOKE_NOW, chainOf, receiveLeaked, scanAppend, tailOf, whereFor };
