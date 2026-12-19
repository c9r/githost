// The git aspect's service routes (RepoService, no Domain entered until the name resolves): what git
// calls with S(git, fetch|push). RepoService checks the claim, resolves `owner/name` in D1's
// directory, and forwards to the repository's RepoDomain with the same claim, which decides.
//
// - `POST /git/refs`: 2 subrequests (D1, RepoDomain).
// - `POST /git/fetch`: at most 4 (D1, RepoDomain's plan, then one of: EngineService concat; a
//   reader's upload-pack, and its second choice when the first is busy (readers.ts); or, with no
//   readers or a build too large for one, EngineDomain upload-pack). The pack never passes through
//   a Domain: RepoService pipes the engine's stream into its answer.
// - `POST /git/receive`: at most 6 (D1, RepoDomain's start, EngineDomain receive-pack with the
//   pack piped, the hooks leaf's /register and /push, RepoDomain's commit). The leaf is called only
//   when there's something to judge or register, once per route whatever the push carries. A push
//   that dies after start is released by the receive's expiry (packs-actor.ts).
import {
  getAuthClaims,
  importIssuerKeys,
  requireService,
} from "@githost/lib/claims";
import { fromHttpErrorResponse, HttpError } from "@githost/lib/http-error";
import { isPathEnd, nextPathSegment, type Routing } from "@githost/lib/routing";
import { repoByName } from "@githost/directory/read";
import { reads } from "@githost/directory/d1";
import type { ReadableStream } from "@cloudflare/workers-types";
import { whileStopped } from "../while-stopped.ts";
import type { Env } from "../cloudflare.ts";
import type { EnginePort } from "../packs/engine-port.ts";
import { readFrame } from "../packs/frame.ts";
import { bytesBody, peek, stagePack } from "./push-parts.ts";
import type {
  Command,
  FetchLine,
  ReceiveLine,
  Refused,
  RepoName,
} from "../packs/packs.ts";
import {
  type CoverFollow,
  type FetchPlan,
  GIT_FETCH,
  GIT_PUSH,
  type ProposeOptions,
  type ReceiveCommit,
  type ReceiveOutcome,
  type ReceiveStage,
  type ReceiveStart,
  type ReceiveStarted,
  type Report,
  type StreamLine,
} from "./git.ts";
import {
  type ConcatRequest,
  type FlightPlan,
  type Forgotten,
  READER_BUSY,
  type ReceiveAnswer,
  tailBytes,
  type TipPaths,
  type UploadPackHead,
  type UploadPackResult,
} from "@githost/engine/contract";
import { fitsReader } from "@githost/engine/admission";
import { holdUpTo, readerChoices, readerCount } from "./readers.ts";
import { CHANGED_MAX } from "../watches/watches.ts";
import type * as Refs from "../refs/refs.ts";
import { sessionError, validateSession } from "../provenance/session.ts";
import { storageKey } from "./git-fetch.ts";
import type { HooksService } from "@githost/hooks/client";
import type * as PushHooks from "../pushhooks/pushhooks.ts";
import * as PushHooksJudge from "../pushhooks/pushhooks-judge.ts";
import { SKIP_OPTION } from "../pushhooks/pushhooks.ts";
import { RECEIVE_HEADER } from "./git-receive.ts";
import { answer, answerAfter, type Part } from "./git-answer.ts";
import { flightPrefix, followAnswer, orElse } from "./follow.ts";
import { HEAD_CALLS } from "@githost/engine/flights";
import { Lines, LINES } from "./git-lines.ts";
import {
  parseFetchHead,
  parseReceiveHead,
  parseRefsRequest,
} from "./git-messages.ts";

/** The set-back paths the engine lists per tip at most (overlap.rs Walk::push). */
const REVERTED_LISTED = 200;

const notFound = (): never => {
  throw new HttpError({ status: 404, type: "not-found", message: "Not Found" });
};

/** `/git/…` in repo's service scope. */
async function routeGitService(
  routing: Routing<Env>,
  engine: EnginePort,
  hooks: HooksService,
): Promise<Response> {
  const [segment, rest] = nextPathSegment(routing.path);
  if (!isPathEnd(rest)) return notFound();
  if (routing.request.method !== "POST")
    throw new HttpError({
      status: 405,
      type: "method",
      message: "Method not allowed",
    });
  switch (segment) {
    case "refs":
      return await postRefs(routing);
    case "fetch":
      return await postFetch(routing, engine);
    case "receive":
      return await postReceive(routing, engine, hooks);
    default:
      return notFound();
  }
}

/** `POST /git/refs`: the advertisement, from the repository's RepoDomain. */
async function postRefs(routing: Routing<Env>): Promise<Response> {
  const { env, request } = routing;
  const authorization = request.headers.get("Authorization") ?? "";
  const body: unknown = await readJson(request);
  const req = parseRefsRequest(body);
  const anonymous = await gitClaim(
    env,
    request,
    req.service === "receive-pack",
  );
  const repoId = await resolve(env, req.repo);
  if (repoId === undefined) return refused(missing(anonymous));
  return await env.RepoDomain.getByName(storageKey(repoId)).fetch(
    "https://repo/git/refs",
    {
      method: "POST",
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(req),
    },
  );
}

/**
 * `POST /git/fetch`: the repository's RepoDomain plans it and grants the engine; this carries it
 * out, the head lines then the pack, piped. A refusal is the answer's one line. RepoDomain answers
 * in lines (git-lines.ts): a full clone waiting for its cover gets its negotiation at once, then
 * progress, relayed as they come, then the plan that streams the cover. A pack from stored packs
 * carries its length, which git counts what it relays against. Three calls however long the wait:
 * the name's lookup, RepoDomain, and the engine's concat or upload-pack.
 */
async function postFetch(
  routing: Routing<Env>,
  engine: EnginePort,
): Promise<Response> {
  const { env, request } = routing;
  const anonymous = await gitClaim(env, request, false);
  const { head: raw, rest } = await readFrame(request.body);
  const head = parseFetchHead(raw);
  const repoId = await resolve(env, head.repo);
  if (repoId === undefined) return answer([line(missing(anonymous))]);
  const planned = await env.RepoDomain.getByName(storageKey(repoId)).fetch(
    "https://repo/git/fetch",
    {
      method: "POST",
      headers: {
        Authorization: request.headers.get("Authorization") ?? "",
        "Content-Type": "application/json",
        // Lines: a full clone waiting for its cover gets its negotiation at once, then the cover's
        // progress, then the plan that streams it (git-lines.ts). A wait that ends with a rest failed
        // or superseded falls back to the engine (waited, builtPack); git hears a keepalive through
        // a quiet stretch and band 3 if the pack is cut (tests/system/git-sideband.test.ts).
        Accept: LINES,
      },
      body: JSON.stringify(head),
    },
  );
  if (!planned.ok) throw await fromHttpErrorResponse(planned);
  const lines =
    planned.body !== null &&
    planned.headers.get("Content-Type")?.startsWith(LINES) === true
      ? new Lines(planned.body)
      : null;
  const first =
    lines === null ? await planned.json<FetchPlan>() : await lines.next();
  const service = { EngineService: env.EngineService };
  if (lines !== null && isWait(first)) {
    const cover = first.wait.follow;
    if (cover === undefined)
      return answer([
        line({ stream: first.wait.stream }),
        waited(
          lines,
          (p) => storedPack(env, engine, storageKey(repoId), p, rest),
          (p) => builtPack(env, engine, storageKey(repoId), p, rest),
        ),
      ]);
    // The cover is written as a flight (cover-flight.md): followed as the engine writes it, as a
    // clone's flight is, so the clone's first byte comes after one count, not after the whole build.
    // RepoDomain's lines say nothing the follow doesn't.
    await lines.cancel("followed").catch(() => undefined);
    // A follow that ends before the pack's first byte (the cover failed, the engine never knew its
    // flight, or lost it) asks RepoDomain again, without lines: its plan now is the cover if it's
    // ready, or the engine's pack for this clone, served under the negotiation already sent.
    const replanned = async (): Promise<ReadableStream<Uint8Array>> => {
      const again = await env.RepoDomain.getByName(storageKey(repoId)).fetch(
        "https://repo/git/fetch",
        {
          method: "POST",
          headers: {
            Authorization: request.headers.get("Authorization") ?? "",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(head),
        },
      );
      if (!again.ok) throw await fromHttpErrorResponse(again);
      const plan = await again.json<FetchPlan>();
      const body = new Response(`${JSON.stringify(plan)}\n`).body;
      if (body === null) throw new Error("an empty replan");
      return waited(
        new Lines(body),
        (p) => storedPack(env, engine, storageKey(repoId), p, rest),
        (p) => builtPack(env, engine, storageKey(repoId), p, rest),
      );
    };
    return answer([
      line({ stream: first.wait.stream }),
      orElse(
        coverFollowed(env, engine.domain, storageKey(repoId), cover),
        replanned,
      ),
    ]);
  }
  if (!isPlan(first)) throw new Error("repo's fetch answer has no plan");
  const plan = first;
  if ("refused" in plan || "error" in plan) return answer([line(plan)]);
  if ("stream" in plan) {
    const negotiated = line({ stream: plan.stream });
    if (plan.concat === null) return answer([negotiated]);
    if (plan.tail === undefined) {
      const pack = await engine.service.concat(service, plan.concat);
      return answer([negotiated, packLine(plan.bytes), pack]);
    }
    // A tail is the engine's work, seconds: the negotiation goes first, as before a build.
    const streamed = { ...plan, concat: plan.concat };
    return answerAfter([negotiated], async () => {
      const pack = await storedPack(
        env,
        engine,
        storageKey(repoId),
        streamed,
        rest,
      );
      return ["error" in pack ? line({ error: pack.error }) : pack];
    });
  }
  // The keys the engine says it forgot stay on the forget list until a write's transaction drops
  // them (a fetch records nothing): the next grant names them again, which the engine takes as done.
  // A line now, before the build: git's Worker answers git at once (an empty progress line, which
  // it says nothing for before the pack), so a build that waits for room holds back no headers. A
  // failure after it is said as a line, which git's Worker gives git as ERR.
  const repo = storageKey(repoId);
  return answerAfter([line({ progress: "" })], async () => {
    try {
      return await built(env, engine, repo, plan, rest);
    } catch (e) {
      console.log(
        `fetch ${repo}: the build failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return [
        line({
          error:
            e instanceof HttpError && e.status < 500
              ? `githost: ${e.message}`
              : "githost: the pack couldn't be built just now; fetch again",
        }),
      ];
    }
  });
}

const READERS_FULL =
  "githost: githost's readers are full; try again in a minute";

/**
 * The engine's answer for a plan, as the lines and bytes git's Worker relays: its protocol lines
 * then its pack, followed from R2 when the engine built it as a flight (follow.ts), else piped as
 * the engine writes it. Either way the client's first bytes leave before the pack is finished.
 */
async function built(
  env: Env,
  engine: EnginePort,
  repo: string,
  plan: EnginePlan,
  rest: ReadableStream<Uint8Array>,
): Promise<Part[]> {
  const head: UploadPackHead = { ...plan.engine, follow: true };
  const b = await build(env, engine, { ...plan, engine: head }, rest);
  if (b === "busy") return [line({ error: READERS_FULL })];
  const r = b.result;
  if (r.kind === "whole")
    return [
      line({ engine: { bytes: 0, sideband: 0 } }),
      line({ pack: true }),
      r.body,
    ];
  const lines = [
    line({ engine: { bytes: r.lines.byteLength, sideband: r.sideband } }),
    r.lines,
  ];
  if (r.kind === "stream") return [...lines, line({ pack: true }), r.pack];
  return [
    ...lines,
    flightPack(env, engine, repo, followHead(head, plan), b.served, r.flight),
  ];
}

/** A plan of stored packs to stream, with a pack to send: its concat, and perhaps a tail. */
type StoredPlan = Extract<FetchPlan, { stream: unknown }> & {
  concat: ConcatRequest;
};

/**
 * A stored-pack plan's pack line and pack: the stored packs concatenated, and with a tail (a clone
 * whose cover the packs since don't stream from), the tail fetched from the engine first, held
 * whole (at most MAX_TAIL_BYTES), and spliced after them, the length grown by its entries. Nothing
 * of the pack has gone yet when the tail can't be had (too large, the engine busy or failing), so
 * the engine's pack for the clone goes instead (builtPack, the plan's fallback). Subrequests: the
 * tail's one and the concat's, or the tail's and builtPack's.
 */
async function storedPack(
  env: Env,
  engine: EnginePort,
  repo: string,
  plan: StoredPlan,
  rest: ReadableStream<Uint8Array>,
): Promise<ReadableStream<Uint8Array> | { error: string }> {
  const service = { EngineService: env.EngineService };
  if (plan.tail === undefined)
    return prefixed(
      packLine(plan.bytes),
      await engine.service.concat(service, plan.concat),
    );
  let tail: Uint8Array[];
  try {
    tail = await engine.domain.tail(
      { EngineDomain: env.EngineDomain },
      plan.tail.request,
    );
  } catch (e) {
    console.log(
      `fetch ${repo}: no tail beyond the cover (${e instanceof Error ? e.message : String(e)}); the engine builds the clone`,
    );
    return await builtPack(env, engine, repo, plan.tail.fallback, rest);
  }
  const bytes =
    plan.bytes === undefined
      ? undefined
      : plan.bytes + tailBytes(tail.reduce((n, c) => n + c.byteLength, 0));
  let pack: ReadableStream<Uint8Array>;
  try {
    pack = await engine.service.concat(service, plan.concat, tail);
  } catch (e) {
    // Nothing of the pack has gone yet: the engine's build serves the clone instead.
    console.log(
      `fetch ${repo}: the cover and its tail weren't concatenated (${e instanceof Error ? e.message : String(e)}); the engine builds the clone`,
    );
    return await builtPack(env, engine, repo, plan.tail.fallback, rest);
  }
  return prefixed(packLine(bytes), pack);
}

/** A plan for the engine's build, with the follow grant its flight's follow opens with, if any. */
type EnginePlan = Extract<FetchPlan, { engine: unknown }>;

/**
 * The head a flight's follow opens with: under the plan's `follow` grant where it has one, which
 * lasts the whole follow (FOLLOW_CAP_MS), so a reopen late in a long build is let in; else the
 * call's own, 10 minutes (cover-flight.md, "A follow past ten minutes").
 */
function followHead(head: UploadPackHead, plan: EnginePlan): UploadPackHead {
  return plan.follow === undefined
    ? head
    : { ...head, grant: plan.follow.grant, scope: plan.follow.scope };
}

/**
 * A flight's pack line and pack, followed from R2, going back for the parts not there yet to
 * whoever built it. The pack line comes from the follow, after the engine's count of what goes in it.
 */
function flightPack(
  env: Env,
  engine: EnginePort,
  repo: string,
  head: UploadPackHead,
  served: string | null,
  flight: FlightPlan,
): ReadableStream<Uint8Array> {
  const open = (from: number) =>
    served === null
      ? engine.domain.follow({ EngineDomain: env.EngineDomain }, head, {
          hash: flight.hash,
          from,
        })
      : engine.reader.follow({ EngineReader: env.EngineReader }, served, head, {
          hash: flight.hash,
          from,
        });
  return followAnswer(
    {
      bucket: env.packs,
      repo,
      prefix: flightPrefix(repo, flight.hash),
      plan: flight,
      open,
    },
    {
      progress: (text) => line({ progress: text }),
      pack: line({ pack: true }),
      timed: true,
    },
  );
}

/** `first`, then `rest`; a failure in `rest` aborts the whole. */
function prefixed(
  first: Uint8Array,
  rest: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const w = writable.getWriter();
  void w
    .write(first)
    .then(() => {
      w.releaseLock();
      return rest.pipeTo(writable);
    })
    .catch(() => undefined);
  return readable;
}

/**
 * The engine's pack for a clone that waited for a cover none could serve (the cover failed, or the
 * repository moved on past the builds one clone waits for): its pack line and pack, since the
 * negotiation went first, from the wait. The engine's own protocol lines are a full clone's, the
 * same, and are dropped. A `whole` answer has them inside its body, so it can't follow a negotiation
 * already sent: said as an error, as is a full reader pool. Subrequests: build's HEAD_CALLS, then
 * the follow's.
 */
async function builtPack(
  env: Env,
  engine: EnginePort,
  repo: string,
  plan: EnginePlan,
  rest: ReadableStream<Uint8Array>,
): Promise<ReadableStream<Uint8Array> | { error: string }> {
  const head: UploadPackHead = { ...plan.engine, follow: true };
  const b = await build(env, engine, { ...plan, engine: head }, rest);
  if (b === "busy") return { error: READERS_FULL };
  const r = b.result;
  if (r.kind === "whole") return { error: await wholeError(r.body) };
  if (r.kind === "stream") return prefixed(packLine(undefined), r.pack);
  return flightPack(
    env,
    engine,
    repo,
    followHead(head, plan),
    b.served,
    r.flight,
  );
}

/** Most of a whole answer read for its refusal: an ERR line is short. */
const WHOLE_PEEK = 4096;

/**
 * What a clone that waited is told when the engine answered it whole: the engine's own refusal (its
 * `ERR` line, "busy … try again in a minute" when it was busy), or, past a negotiation already
 * sent, that its answer can't be used. Never "try again" unless the engine said so (plat-fetch's
 * llvm clone, 2026-12-17: a busy engine read as a whole answer, told to try again for the same).
 */
async function wholeError(body: ReadableStream<Uint8Array>): Promise<string> {
  const { head, rest } = await peek(body, WHOLE_PEEK);
  await rest.cancel().catch(() => undefined);
  const said = errLine(head);
  return (
    said ??
    "githost: the engine answered this clone with a pack of its own after the negotiation, which can't be sent; this is githost's bug"
  );
}

/** The message of the first pkt-line of `bytes` when it's an `ERR` line, else undefined. */
function errLine(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength < 4) return undefined;
  const size = Number.parseInt(
    new TextDecoder().decode(bytes.subarray(0, 4)),
    16,
  );
  if (!Number.isSafeInteger(size) || size <= 4 || size > bytes.byteLength)
    return undefined;
  const line = new TextDecoder().decode(bytes.subarray(4, size)).trimEnd();
  return line.startsWith("ERR ") ? line.slice(4) : undefined;
}

/**
 * Whether a head call failed in a way another try might not: the engine's 5xx, or a cut, which the
 * runtime marks retryable (a Durable Object reset) or names as a lost connection. Anything else
 * is a bug, which another try would only repeat.
 */
function cutHead(e: unknown): boolean {
  if (!(e instanceof HttpError))
    return (
      e instanceof Error &&
      (Reflect.get(e, "retryable") === true ||
        /connection|network|disconnected|reset|broken|cut short/i.test(
          e.message,
        ))
    );
  return (
    e.status === 500 ||
    e.status === 502 ||
    e.status === 504 ||
    (e.status === 503 && e.type !== READER_BUSY)
  );
}

/**
 * A plan's build (design/engine-reads.md §2): on a reader when there are any and the build fits one,
 * else on the repository's EngineDomain. A busy first choice is tried once more on the second, when
 * the client's request was small enough to keep; "busy" when the last choice had no room either. A
 * head cut on the way (a reset of the object it went through) is tried again on the same choice,
 * nothing having reached git. `served`: the reader that answered, or null for EngineDomain, which
 * the follow goes back to. Subrequests: at most HEAD_CALLS, the spill and the tries together.
 */
async function build(
  env: Env,
  engine: EnginePort,
  plan: EnginePlan,
  rest: ReadableStream<Uint8Array>,
): Promise<
  { result: UploadPackResult & Forgotten; served: string | null } | "busy"
> {
  const held = await holdUpTo(rest);
  const body = (): ReadableStream<Uint8Array> =>
    held.kind === "bytes" ? bytesBody(held.bytes) : held.stream;
  const n = readerCount(env.ENGINE_READERS);
  const access = { EngineReader: env.EngineReader };
  let choices: { reader: string | null; last: boolean }[];
  if (n === 0 || !fitsReader(plan.engine.objects))
    choices = [{ reader: null, last: true }];
  else {
    const [first, second] = readerChoices(plan.affinity, n);
    if (first === undefined) throw new Error("readers: no first choice");
    choices =
      second === undefined || held.kind === "stream"
        ? [{ reader: first, last: true }]
        : [
            { reader: first, last: false },
            { reader: second, last: true },
          ];
  }
  let at = 0;
  for (let call = 1; ; call++) {
    const choice = choices[at];
    if (choice === undefined) throw new Error("readers: no choice left");
    try {
      const result =
        choice.reader === null
          ? await engine.domain.uploadPack(
              { EngineDomain: env.EngineDomain },
              plan.engine,
              body(),
            )
          : await engine.reader.uploadPack(
              access,
              choice.reader,
              plan.engine,
              held.kind === "bytes" ? held.bytes : held.stream,
              choice.last,
            );
      return { result, served: choice.reader };
    } catch (e) {
      const busy =
        e instanceof HttpError && e.status === 503 && e.type === READER_BUSY;
      if (busy && at + 1 < choices.length && call < HEAD_CALLS) {
        console.log(
          `readers: ${String(choice.reader)} busy, ${String(choices[at + 1]?.reader)} next`,
        );
        at++;
        continue;
      }
      if (busy) return "busy";
      if (!cutHead(e) || held.kind !== "bytes" || call >= HEAD_CALLS) throw e;
      console.log(
        `fetch: the head was cut (${e instanceof Error ? e.message : String(e)}); try ${String(call + 1)}`,
      );
    }
  }
}

/** The line before a pack's bytes: with its length when repo gave it. */
function packLine(bytes: number | undefined): Uint8Array {
  return line(bytes === undefined ? { pack: true } : { pack: true, bytes });
}

/** RepoDomain's first line when a full clone waits for its cover: the negotiation, sent now. */
/** RepoDomain's own wait line (git.ts FetchWait); its `follow`'s prefix is checked where it's read. */
type WaitLine = {
  wait: {
    stream: StreamLine["stream"];
    follow?: CoverFollow | undefined;
  };
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

function isWait(v: unknown): v is WaitLine {
  return isObject(v) && isObject(v.wait) && isObject(v.wait.stream);
}

/** A plan, by its one discriminating key: RepoDomain's own answer, checked no further. */
function isPlan(v: unknown): v is FetchPlan {
  return (
    isObject(v) &&
    ("refused" in v || "error" in v || "stream" in v || "engine" in v)
  );
}

/**
 * A waiting clone's cover, followed from its parts (follow.ts): the engine's count while it counts,
 * then the pack line and the pack. The parts' prefix is checked as this repository's own before any
 * read, so a wait line can't point the follow elsewhere.
 */
export function coverFollowed(
  env: Pick<Env, "packs" | "EngineDomain">,
  domain: Pick<EnginePort["domain"], "follow">,
  repo: string,
  cover: CoverFollow,
): ReadableStream<Uint8Array> {
  return followAnswer(
    {
      bucket: env.packs,
      repo,
      prefix: cover.prefix,
      plan: cover.plan,
      once: true,
      open: (from) =>
        // `wait`: a follow opened before the cover job reaches the engine waits for its flight
        // rather than 404ing (plat-pack's EngineDomain follow).
        domain.follow({ EngineDomain: env.EngineDomain }, cover.head, {
          hash: cover.plan.hash,
          from,
          wait: true,
        }),
    },
    {
      progress: (text) => line({ progress: text }),
      pack: line({ pack: true }),
    },
  );
}

/**
 * After a wait's negotiation: the progress lines as they come, then the cover's pack with its
 * length, or the engine's pack for this clone when no cover could serve it (builtPack), or the
 * error. Never another negotiation: anything but a pack's plan or an error is a fault, said as
 * one. A failure mid-pack aborts the answer, which git tells the client on band 3.
 */
function waited(
  lines: Lines,
  stored: (
    plan: StoredPlan,
  ) => Promise<ReadableStream<Uint8Array> | { error: string }>,
  build: (
    plan: Extract<FetchPlan, { engine: unknown }>,
  ) => Promise<ReadableStream<Uint8Array> | { error: string }>,
): ReadableStream<Uint8Array> {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  // Held until the pack is piped: a failure before then aborts through it (the writable itself
  // can't be aborted while locked), so git's answer ends in an error, never stays open.
  let writer: WritableStreamDefaultWriter<Uint8Array> | null =
    writable.getWriter();
  const relay = async (w: WritableStreamDefaultWriter<Uint8Array>) => {
    for (;;) {
      const next = await lines.next();
      if (next === null)
        throw new Error("repo's fetch answer ended while the clone waited");
      if (isObject(next) && typeof next.progress === "string") {
        await w.write(line({ progress: next.progress }));
        continue;
      }
      if (isPlan(next) && "error" in next) {
        await w.write(line({ error: next.error }));
        await w.close();
        return;
      }
      if (isPlan(next) && "engine" in next) {
        const built = await build(next);
        if ("error" in built) {
          await w.write(line({ error: built.error }));
          await w.close();
          return;
        }
        // Its pack line comes with it (builtPack).
        w.releaseLock();
        writer = null;
        await built.pipeTo(writable);
        return;
      }
      if (!isPlan(next) || !("stream" in next) || next.concat === null)
        throw new Error("repo's fetch answer after the wait isn't a pack");
      const pack = await stored({ ...next, concat: next.concat });
      if ("error" in pack) {
        await w.write(line({ error: pack.error }));
        await w.close();
        return;
      }
      // Its pack line comes with it (storedPack).
      w.releaseLock();
      writer = null;
      // pipeTo aborts the writable itself when the pack fails.
      await pack.pipeTo(writable);
      return;
    }
  };
  relay(writer).catch(async (error: unknown) => {
    await lines.cancel(error).catch(() => undefined);
    await writer?.abort(error).catch(() => undefined);
  });
  return readable;
}

/**
 * `POST /git/receive`: RepoDomain opens the receive and grants the push; the engine checks and
 * stores the pack, piped from git; RepoDomain commits what it answered. The answer is one line, a
 * refusal or the report, in the commands' order.
 */
async function postReceive(
  routing: Routing<Env>,
  engine: EnginePort,
  hooks: HooksService,
): Promise<Response> {
  const { env, request } = routing;
  const anonymous = await gitClaim(env, request, true);
  const { head: raw, rest } = await readFrame(request.body);
  const head = parseReceiveHead(raw);
  const repoId = await resolve(env, head.repo);
  if (repoId === undefined) return answer([line(missing(anonymous))]);
  const session = pushSession(head.options.pushOptions);
  // An invalid `-o session=` refuses the whole push before anything is reserved or stored.
  if (session !== null && typeof session === "object")
    return answer([
      line({
        report: {
          unpack: "ok",
          refs: head.commands.map((c) => ({
            ref: c.ref,
            error: session.error,
          })),
        },
      }),
    ]);
  const repo = env.RepoDomain.getByName(storageKey(repoId));
  const send = (
    path: string,
    body: ReceiveStart | ReceiveStage | ReceiveCommit,
  ): Promise<Response> =>
    repo.fetch("https://repo/git/receive/" + path, {
      method: "POST",
      headers: {
        Authorization: request.headers.get("Authorization") ?? "",
        "Content-Type": "application/json",
        // The commit names its receive, so it may present the start's claim after it expires.
        ...("id" in body ? { [RECEIVE_HEADER]: body.id } : {}),
      },
      body: JSON.stringify(body),
    });
  const call = async (
    path: string,
    body: ReceiveStart | ReceiveCommit,
  ): Promise<Response> => {
    const res = await send(path, body);
    if (!res.ok) throw await fromHttpErrorResponse(res);
    return res;
  };
  const atomic = head.options.atomic;
  const started = await (
    await call("start", {
      commands: head.commands,
      atomic,
      declared: head.declared,
      hooksOption: hooksOption(head.options.pushOptions),
      staged: false,
    })
  ).json<ReceiveStarted>();
  if ("refused" in started) return answer([line(started)]);
  if ("report" in started)
    return answer([line({ report: inOrder(head.commands, started.report) })]);
  const s = started.started;
  // The pack's upload, asked for only once it's read past MAX_DIRECT: "unknown" from a RepoDomain
  // before push-via-r2's stage (a deploy's minutes when objects still run the old code).
  const stage = async (): Promise<
    { readonly uploadId: string } | "unknown"
  > => {
    const res = await send("stage", { id: s.id });
    if (res.status === 404) {
      await res.body?.cancel();
      return "unknown";
    }
    if (!res.ok) throw await fromHttpErrorResponse(res);
    const id: unknown = Reflect.get(Object(await res.json()), "uploadId");
    if (typeof id !== "string" || id === "")
      throw new Error("repo's stage answered no upload");
    return { uploadId: id };
  };
  const engineAnswer = await received(env, engine, s.engine, stage, rest);
  const verdict =
    engineAnswer === STALLED ? null : await judgePush(hooks, s, engineAnswer);
  const committed = await (
    await call("commit", {
      id: s.id,
      atomic,
      commands: s.engine.commands,
      refused: s.refused,
      bypass: s.bypass,
      scopes: s.scopes,
      admin: s.admin,
      choosesDefault: s.choosesDefault,
      act: s.act,
      outcome:
        engineAnswer === STALLED
          ? { kind: "stalled", error: PUSH_STALLED }
          : outcomeOf(engineAnswer),
      hooks: verdict,
      session,
      propose: proposeOptions(head.options.pushOptions),
      repoPath: head.repo.owner + "/" + head.repo.name,
      staged: engineAnswer !== STALLED && engineAnswer.staged,
    })
  ).json<{ report: Report }>();
  const report = inOrder(head.commands, committed.report);
  return answer([
    line({
      report:
        s.notice === undefined
          ? report
          : {
              ...report,
              messages: [...(report.messages ?? []), "githost: " + s.notice],
            },
    }),
  ]);
}

/**
 * The engine's answer for a push's pack (push-via-r2.md). One within MAX_DIRECT bytes is held here
 * and sent as it is; a larger one is written to R2 at the receive's key first, and the engine reads
 * it from there. Either way the call can be made again from what's held: a cut one (a deploy's
 * reset, a Container stopped, a connection lost) is, at most ENGINE_TRIES times, so once git has
 * sent its pack nothing short of losing R2 loses it. `staged`: the pack is in R2 whatever the
 * engine answered, which the commit garbages unless it lists it.
 */
/** Start's receive, open. */
type Started = Extract<ReceiveStarted, { started: unknown }>["started"];

export async function received(
  env: Pick<Env, "packs" | "EngineDomain">,
  engine: EnginePort,
  head: Started["engine"],
  stage: () => Promise<{ readonly uploadId: string } | "unknown">,
  pack: ReadableStream<Uint8Array>,
): Promise<(ReceiveAnswer & { staged: boolean }) | typeof STALLED> {
  // Held to progress, not to a total time (main's push-deadline.ts): each chunk re-arms the watch.
  // A client that stops sending ends the push, and no ref moves. What git declared isn't asked: at
  // githost.ai's edge a push comes with no length, so the pack itself says which way it goes.
  const read = await watched(
    pack,
    (body) => peek(body, MAX_DIRECT),
    ENGINE_STALL_MS,
  );
  if (read === STALLED) return STALLED;
  let held: Uint8Array = new Uint8Array(0);
  let staged = false;
  if (read.ended) held = read.head;
  else {
    const staging = await stage();
    // A RepoDomain from before the stage: piped to the engine as it comes, once, as before
    // push-via-r2, since nothing is held to try it again with.
    if (staging === "unknown") {
      const piped = await watched(
        read.rest,
        (body) =>
          engine.domain.receivePack(
            { EngineDomain: env.EngineDomain },
            { ...head, stored: false },
            body,
          ),
        ENGINE_STALL_MS,
      );
      return piped === STALLED ? STALLED : { ...piped, staged: false };
    }
    const upload = env.packs.resumeMultipartUpload(
      // Where the engine's egress reads it: a pack's R2 key is `packs/<key>` (engine packstore.ts).
      `packs/${head.key}`,
      staging.uploadId,
    );
    const written = await watched(
      read.rest,
      (body) => stagePack(upload, body, MAX_STAGED_BYTES),
      ENGINE_STALL_MS,
    );
    if (written === STALLED) return STALLED;
    staged = true;
  }
  const call = { ...head, stored: staged };
  for (let attempt = 1; ; attempt++) {
    try {
      const answer = await watched(
        bytesBody(held),
        (body) =>
          engine.domain.receivePack(
            { EngineDomain: env.EngineDomain },
            call,
            staged ? null : body,
          ),
        ENGINE_STALL_MS,
      );
      if (answer === STALLED && attempt < ENGINE_TRIES) continue;
      return answer === STALLED ? STALLED : { ...answer, staged };
    } catch (e) {
      // A refusal is the engine's answer, not a cut: 4xx goes to git as it did.
      if (attempt >= ENGINE_TRIES || (e instanceof HttpError && e.status < 500))
        throw e;
      console.warn(
        `receive ${head.key}: engine call ${String(attempt)} cut (${e instanceof Error ? e.message : String(e)}); again`,
      );
    }
  }
}

/**
 * A pack this size or less goes to the engine as it is, held here for a retry. Held per push, not
 * from push-parts' pool: kept small, so 40 pushes at once on one isolate hold 10 MiB at most. Most
 * agents' pushes are a few KiB; one larger pays a put to R2 and the engine's read of it back.
 */
const MAX_DIRECT = 256 * 1024;
/** The most a staged pack may be: above git's 100 MB body cap (serve.ts MAX_PUSH_BODY), never reached by one it let through. */
const MAX_STAGED_BYTES = 128 * 1024 * 1024;
/** Calls of the engine for one push's pack: the first, and two after a cut. */
const ENGINE_TRIES = 3;

/**
 * A push's `-o session=<url>` (provenance, docs/api/record.md): its normalized URL, null without
 * one, or the refusal every ref gets.
 */
function pushSession(
  options: readonly string[],
): string | null | { readonly error: string } {
  const named = options
    .filter((o) => o.startsWith("session="))
    .map((o) => o.slice("session=".length))
    .at(-1);
  if (named === undefined) return null;
  const v = validateSession(named);
  return v.ok ? v.href : { error: "session: " + sessionError(v.reason) };
}

/**
 * A push's last `-o githost.hooks=<v>`, null without one; a bare `-o githost.hooks` is the empty
 * value, which start refuses as it refuses any but `skip`.
 */
function hooksOption(options: readonly string[]): string | null {
  const named = options
    .filter((o) => o === SKIP_OPTION || o.startsWith(SKIP_OPTION + "="))
    .map((o) => o.slice(SKIP_OPTION.length + 1))
    .at(-1);
  return named ?? null;
}

/**
 * The push hooks' verdict on what the engine accepted, from the hooks leaf (pushhooks-judge.ts):
 * null when the engine refused the push, or when there is no registration and the push makes none
 * (no call). At most two calls to the leaf: register, then judge.
 */
async function judgePush(
  leaf: HooksService,
  s: Extract<ReceiveStarted, { started: unknown }>["started"],
  a: ReceiveAnswer,
): Promise<PushHooks.Verdict | null> {
  if (a.kind !== "received" || a.error !== null) return null;
  const h = s.hooks;
  if (h.registration === null && a.hooks?.githost === undefined) return null;
  return PushHooksJudge.judge({
    leaf: { hooks: leaf, key: h.key, now: Date.now() },
    reg: h.registration,
    code: h.code,
    engine: PushHooksJudge.engineHooksOf(a.hooks),
    // refs/for refs become pull requests, never refs: hooks judge branches (judged()).
    updates: s.engine.commands,
    pusher: h.pusher,
    admin: h.admin,
    skip: h.skip,
    registering: h.registering,
  });
}

/** A push's `-o title=`, `-o description=` and `-o topic=`: the last of each, null without. */
function proposeOptions(options: readonly string[]): ProposeOptions {
  const last = (key: string): string | null => {
    const named = options
      .filter((o) => o.startsWith(key + "="))
      .map((o) => o.slice(key.length + 1))
      .at(-1);
    return named ?? null;
  };
  const title = last("title");
  return {
    title: title === "" ? null : title,
    description: last("description"),
    topic: last("topic"),
  };
}

/** How long a push's engine call may go without taking a body chunk or answering. */
const ENGINE_STALL_MS = 10 * 60_000;

/** A push whose engine call made no progress: what git prints. */
const PUSH_STALLED =
  "githost: the push made no progress in githost's engine for 10 minutes and was stopped; nothing was changed";

const STALLED = Symbol("stalled");

/**
 * `call` with `body` passed through a watch: abandoned once `stallMs` pass with no chunk of the
 * body taken and no answer, its body cancelled. → its answer, or STALLED.
 */
async function watched<T>(
  body: ReadableStream<Uint8Array>,
  call: (body: ReadableStream<Uint8Array>) => Promise<T>,
  stallMs: number,
): Promise<T | typeof STALLED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stalled = (): void => {};
  const stall = new Promise<typeof STALLED>((resolve) => {
    stalled = () => resolve(STALLED);
  });
  const arm = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(stalled, stallMs);
  };
  let stop = (_reason: Error): void => {};
  const passed = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(c) {
        stop = (reason) => c.error(reason);
      },
      transform(chunk, c) {
        arm();
        c.enqueue(chunk);
      },
      // The body has all gone: the engine has the stall time again to answer.
      flush() {
        arm();
      },
    }),
  );
  arm();
  try {
    const got = await Promise.race([call(passed), stall]);
    // Abandoned: the passed body errors, which cancels its source, so the engine's call ends too.
    if (got === STALLED) stop(new Error("push stalled"));
    return got;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** What commit reads of the engine's answer. */
function outcomeOf(a: ReceiveAnswer): ReceiveOutcome {
  if (a.kind === "too-large") return { kind: "too-large", error: a.error };
  return {
    kind: "received",
    error: a.error,
    stored: a.stored,
    objects: a.objects,
    bytes: a.bytes,
    duplicates: a.duplicates,
    tips: a.tips,
    used: a.used,
    cut: a.cut ?? null,
    protect: a.protected ?? [],
    outside: a.paths_outside ?? [],
    forgotten: a.forgotten,
    changed: (a.paths ?? []).map((t) => ({
      ref: t.ref,
      changed: changedOf(t),
    })),
    commits: a.commits,
    carriedBy: a.carried_by ?? null,
    sessions: a.sessions ?? [],
    sessionsTruncated: a.sessions_truncated ?? false,
    sessionsIgnored: a.sessions_ignored ?? 0,
    githost: a.hooks?.githost?.ref ?? null,
    tokens: a.tokens ?? [],
    tokensMore: a.tokens_more ?? false,
  };
}

/**
 * One branch's changed paths as a ref update carries them: what it changes and what it set back
 * (both differ from the old tip), with their blob ids in that order, at most CHANGED_MAX; past it,
 * or past the engine's own cap, `truncated` (changed somewhere not listed). Null: unknown.
 */
function changedOf(t: TipPaths): Refs.Changed | null {
  if (t.paths === null) return null;
  const all = [...t.paths, ...(t.reverted ?? [])];
  const oids =
    t.oids !== undefined && t.oids.length === all.length ? t.oids : null;
  const kept = new Set(all.slice(0, CHANGED_MAX));
  return {
    paths: all.slice(0, CHANGED_MAX),
    reverted: (t.reverted ?? []).filter((p) => kept.has(p)),
    oids: oids === null ? null : oids.slice(0, CHANGED_MAX),
    // overlap.rs stops listing set-back paths at REVERTED_LISTED without saying so: at the cap,
    // some may be missing.
    truncated:
      t.truncated === true ||
      all.length > CHANGED_MAX ||
      (t.reverted?.length ?? 0) >= REVERTED_LISTED,
  };
}

/**
 * The report's refs in the order the client sent its commands, and the codes of its refusals as one
 * more line: what a program reads, as REST's `code` is, where git shows a person the words.
 */
function inOrder(commands: readonly Command[], report: Report): Report {
  const codes = new Set(
    report.refs.flatMap((r) =>
      "code" in r && r.code !== undefined ? [r.code] : [],
    ),
  );
  const messages = [
    ...(report.messages ?? []),
    ...(codes.size === 0
      ? []
      : ["githost: refusal code: " + [...codes].sort().join(", ")]),
  ];
  const at = new Map(commands.map((c, i) => [c.ref, i]));
  const rank = (ref: string): number => at.get(ref) ?? commands.length;
  return {
    unpack: report.unpack,
    refs: [...report.refs].sort((a, b) => rank(a.ref) - rank(b.ref)),
    ...(messages.length === 0 ? {} : { messages }),
    ...(report.link === undefined ? {} : { link: report.link }),
    ...(report.links === undefined ? {} : { links: report.links }),
  };
}

const encoder = new TextEncoder();

function line(l: FetchLine | ReceiveLine): Uint8Array {
  return encoder.encode(JSON.stringify(l) + "\n");
}

/**
 * git's service claim, for a push or a fetch, checked before the name is looked up: anything else
 * is refused (an HttpError: only git calls these routes). True when it acts for no one.
 */
async function gitClaim(
  env: Env,
  request: Request,
  push: boolean,
): Promise<boolean> {
  const keys = await importIssuerKeys(
    env.PRINCIPAL_PUBLIC_KEYS,
    env.SERVICE_PUBLIC_KEYS,
  );
  const opened = await getAuthClaims(request, {
    keys,
    self: "repo",
    whileStopped,
  });
  const claims = requireService(opened, push ? GIT_PUSH : GIT_FETCH);
  return claims.acting.kind === "anonymous";
}

/** The repository's id, if `name` names a ready one (redirects followed): 1 subrequest. */
async function resolve(env: Env, name: RepoName): Promise<number | undefined> {
  return (await repoByName(reads(env.directory), name.owner, name.name))?.id;
}

/** A missing repository: a signed-out caller is asked for credentials, as for a private one. */
function missing(anonymous: boolean): Refused {
  return anonymous
    ? { refused: "auth", message: "authentication required" }
    : { refused: "not-found", message: "repository not found" };
}

function refused(r: Refused): Response {
  return new Response(JSON.stringify(r), {
    headers: { "Content-Type": "application/json" },
  });
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "Body is not JSON",
    });
  }
}

export {
  wholeError,
  watched,
  STALLED,
  routeGitService,
  changedOf,
  judgePush,
  outcomeOf,
  waited,
};
