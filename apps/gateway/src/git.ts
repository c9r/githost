import { engineFetch } from "./budget";
import { BYTES, OBJECTS } from "./engine-size";
import { capped, MAX_REQUEST_BODY, PUSH_TOO_LARGE } from "./limits";
// Git smart HTTP (protocol v0/v1): info/refs, git-upload-pack, git-receive-pack.
import {
  type Env,
  publicOrigin,
  repoStub,
  json,
  accountStubByLogin,
} from "./env";
import type { Refusal } from "./plans/plans";
import { plansOn } from "./plans/plans-config";
import { gitLine, warningLine } from "./plans/plans-refusal";
import {
  deletePacks,
  MAX_STREAM_BYTES,
  MAX_STREAM_PACKS,
  readPack,
  sliced,
} from "./packstore";
import {
  type AccessAlso,
  type PushStart,
  type Update,
  unsaidLines,
} from "./repo";
import {
  advertiseV2,
  v2Request,
  pkt,
  reportStatus,
  sideband,
  uploadRequest,
  validRefName,
  ZERO_ID,
  type Commands,
} from "./wire";
import { ENGINE_STALL_MS, watchedEngineCall } from "./push-deadline";
import type { PackRow } from "./repo";
import { commitSubjects } from "./api";
import { pushCheck, reviewTarget } from "./policy";
import {
  association,
  pathsAllowed,
  pathScopes,
  protectionOf,
} from "./auth/can";
import { type PushCheck, protectedPush } from "./pulls/push";
import type { Authorized } from "./auth/authorize";
import { repoHtmlUrl, type RepoRef } from "./accounts/names";
import {
  githostSessionUrl,
  sessionError,
  validateSession,
} from "./provenance/session";
import { type PushPaths, remoteLines } from "./overlap/store";
import { judge, SKIP_OPTION, specHeader } from "./pushhooks/push";
import type { EngineHooks } from "./pushhooks/types";
import { EngineNotUp, engineBusy, engineNotUp } from "./engine-up";

const AGENT = "agent=githost/0.1";
const UPLOAD_CAPS = [
  "multi_ack_detailed",
  "side-band-64k",
  "side-band",
  "ofs-delta",
  "no-progress",
  "allow-tip-sha1-in-want",
  "allow-reachable-sha1-in-want",
  "shallow",
  "deepen-since",
  "deepen-not",
  "deepen-relative",
  "filter",
  "include-tag",
  AGENT,
];
const RECEIVE_CAPS = [
  "report-status",
  "delete-refs",
  "no-thin",
  "atomic",
  "ofs-delta",
  "side-band-64k",
  "quiet",
  "push-options",
  AGENT,
];

function noCache(contentType: string): Record<string, string> {
  return { "content-type": contentType, "cache-control": "no-cache" };
}

/** Whether the client asked for protocol v2 (`Git-Protocol: version=2`). */
export function wantsV2(req: Request): boolean {
  return (req.headers.get("git-protocol") ?? "")
    .split(":")
    .includes("version=2");
}

/** A push refused by the owner's plan, as git shows it: text/plain, each line prefixed `remote:`. */
function pushRefused(r: Refusal, origin: string): Response {
  return new Response(`${gitLine(r, origin)}\n`, {
    status: 403,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/** What info/refs asks the authorizing Repo DO call for (authorize's `also`): the v0 advertisement, or nothing under v2. */
export function advertiseAlso(
  service: string,
  v2: boolean,
): AccessAlso | undefined {
  if (v2 && service === "git-upload-pack") return undefined;
  return {
    advertisement: {
      service,
      capabilities: service === "git-upload-pack" ? UPLOAD_CAPS : RECEIVE_CAPS,
    },
  };
}

/** `ad`: the advertisement the authorizing call already returned (advertiseAlso); else asked for here. */
export async function infoRefs(
  env: Env,
  repo: RepoRef,
  service: string,
  v2 = false,
  origin = "",
  ad?: ReadableStream<Uint8Array>,
): Promise<Response> {
  if (v2 && service === "git-upload-pack") {
    // v2 over HTTP: the capability advertisement, with no `# service` line (as git http-backend).
    void ad?.cancel().catch(() => {});
    return new Response(advertiseV2(AGENT), {
      headers: noCache(`application/x-${service}-advertisement`),
    });
  }
  // Streamed from the Repo DO a page at a time: one call, and memory flat in the number of refs.
  // Plans: a push's discovery is where git shows a refusal best (its text/plain body as
  // `remote:` lines), so an account past its storage is told here, before git sends a pack.
  // One call to the owner's Account DO, in parallel; none when PLANS is unset. The advertisement
  // usually came with the authorizing Repo DO call already (index.ts, authorize's `also`).
  const [body, refused] = await Promise.all([
    ad ??
      repoStub(env, repo.full).advertisement(
        advertiseAlso(service, false)!.advertisement!,
      ),
    service === "git-receive-pack" && plansOn(env)
      ? accountStubByLogin(env, repo.owner).pushCheck()
      : null,
  ]);
  if (refused !== null) {
    await body.cancel().catch(() => {});
    return pushRefused(refused, origin);
  }
  return new Response(body, {
    headers: noCache(`application/x-${service}-advertisement`),
  });
}

function requestBody(req: Request): ReadableStream<Uint8Array> {
  // A request body is a byte stream; workers-types leave its chunk type as any.
  const body =
    (req.body as ReadableStream<Uint8Array> | null) ??
    new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  const enc = req.headers.get("content-encoding");
  if (enc === "gzip" || enc === "x-gzip")
    return body.pipeThrough(new DecompressionStream("gzip"));
  return body;
}

export async function uploadPack(
  env: Env,
  repo: RepoRef,
  req: Request,
): Promise<Response> {
  const body = new Uint8Array(
    await new Response(requestBody(req)).arrayBuffer(),
  );
  const stub = repoStub(env, repo.full);
  const v2 = wantsV2(req);
  const result = (b: BodyInit | null, path: string) =>
    new Response(b, {
      headers: {
        ...noCache("application/x-git-upload-pack-result"),
        "x-githost-path": path,
      },
    });
  let parsed;
  try {
    if (v2) {
      const cmd = v2Request(body);
      if (cmd.command === "ls-refs") {
        return result(
          await stub.advertisement({ lsRefs: cmd.args }),
          "ls-refs",
        );
      }
      if (cmd.command !== "fetch")
        return new Response(`unknown command ${cmd.command}\n`, {
          status: 400,
        });
    }
    parsed = uploadRequest(body, v2);
  } catch (e) {
    return new Response(`bad request: ${(e as Error).message}`, {
      status: 400,
    });
  }
  const caps = new Set(parsed.capabilities);
  const max =
    v2 || caps.has("side-band-64k") ? 65515 : caps.has("side-band") ? 995 : 0;
  // Full clones never need delta search: stream the stored packs back to back (PLAN.md).
  if (
    parsed.done &&
    parsed.haves.length === 0 &&
    parsed.shallow.length === 0 &&
    parsed.deepen === null &&
    parsed.deepen_not.length === 0 &&
    parsed.filter === null
  ) {
    const packs = await stub.packList();
    const objects = packs.reduce((a, p) => a + p.objects, 0);
    // At most MAX_STREAM_PACKS R2 gets (bounded subrequests); past that a repack is due and
    // the engine serves the clone in one subrequest. Past MAX_STREAM_BYTES, the stream would
    // outrun the request's CPU limit, so the engine serves it too.
    if (
      packs.length > 0 &&
      packs.length <= MAX_STREAM_PACKS &&
      streamBytes(packs) <= MAX_STREAM_BYTES &&
      packs.every((p) => p.duplicates === 0) &&
      objects < 2 ** 32
    ) {
      // A clone wants every ref, so include-tag adds nothing the stream lacks.
      return result(
        streamPacks(env, packs, objects, max, pkt(v2 ? "packfile\n" : "NAK\n")),
        "stream",
      );
    }
  }
  // Incremental fetches whose haves cover the newest packs' bottoms stream those packs
  // (fetch/plan.ts), in the same Repo DO call an engine fetch makes anyway. A complete client
  // only: no shallow history, depth or filter. v0 rounds before `done` need multi_ack_detailed
  // to say "ready", as git always asks.
  const incremental =
    parsed.wants.length > 0 &&
    parsed.haves.length > 0 &&
    parsed.shallow.length === 0 &&
    parsed.deepen === null &&
    parsed.deepen_not.length === 0 &&
    parsed.filter === null &&
    (v2 || parsed.done || caps.has("multi_ack_detailed"));
  const state = await stub.fetchState(
    parsed.deepen_not,
    incremental
      ? { wants: parsed.wants, haves: parsed.haves, done: parsed.done }
      : undefined,
  );
  if (state.stream !== undefined) {
    const { packs, common } = state.stream;
    const objects = packs.reduce((a, p) => a + p.objects, 0);
    const head = negotiation(v2, caps, parsed.done, common);
    if (!head.pack) return result(head.lines, "stream");
    if (objects < 2 ** 32 && streamBytes(packs) <= MAX_STREAM_BYTES)
      return result(
        streamPacks(env, packs, objects, max, head.lines),
        "stream",
      );
  }
  // git's own refusal, as its `ERR` line ("remote error: …").
  if ("error" in state.deepenNot)
    return result(pkt(`ERR ${state.deepenNot.error}\n`), "refused");
  const tags = state.tags.map((r) => `${r.oid}:${r.peeled}`);
  const res = await engineFetch(
    env,
    `${env.ENGINE_URL}/repos/${repo.key}/upload-pack`,
    {
      method: "POST",
      headers: {
        "x-githost-packs": state.packs.join(","),
        "x-githost-tags": tags.join(","),
        ...(state.deepenNot.oids.length > 0
          ? { "x-githost-deepen-not": state.deepenNot.oids.join(",") }
          : {}),
        "x-githost-protocol": v2 ? "2" : "0",
      },
      body,
    },
  );
  // A bad request stays git's to fix; any other failure is the engine's, and passes: 503.
  if (res.status === 400)
    return new Response(`engine: ${await res.text()}`, { status: 400 });
  if (!res.ok) return engineBusy(res.status, await res.text());
  const streamed = res.headers.get("x-githost-pack-stream");
  if (streamed !== null && res.body !== null)
    return result(
      engineStream(
        res.body,
        Number(streamed),
        Number(res.headers.get("x-githost-sideband") ?? 0),
        !caps.has("no-progress"),
      ),
      "engine",
    );
  const key = res.headers.get("x-githost-pack-key");
  if (key === null) return result(res.body, "engine");
  // The engine stored the pack in R2 (bounded bodies); its response is the protocol lines
  // before the pack. One get streams the pack in side-band, then the temporary object goes.
  const head = new Uint8Array(await res.arrayBuffer());
  const bytes = Number(res.headers.get("x-githost-pack-bytes"));
  const band = Number(res.headers.get("x-githost-sideband") ?? 0);
  return result(enginePack(env, key, bytes, band, head), "engine");
}

interface EngineReceive {
  error: string | null;
  stored: boolean;
  objects: number;
  bytes: number;
  duplicates?: number | undefined;
  /** `workflows`: whether the tip's commit has `.github/workflows/*.yml|*.yaml`; absent: not looked at. */
  tips: {
    oid: string;
    kind: string;
    peeled: string | null;
    workflows?: boolean | undefined;
  }[];
  /** Every commit in the pack. */
  commits?: string[] | undefined;
  /** What a fetch must have for the pack to stream whole, and the tips it holds (crates/engine/src/cut.rs); absent: not proved. */
  cut?: { bottom: string[]; heads: string[] } | undefined;
  /** The listed packs the checks found a referenced object or a tip in (repo.ts Update.packs). */
  used?: string[] | undefined;
  /** The command list, parsed by the engine. */
  commands?: Commands | undefined;
  /** Per update (not creations or deletions): force push? merge commits? (pulls/push.ts) */
  protected?: PushCheck[] | undefined;
  /** Provenance: the pack's distinct valid Agent-Session trailers (≤20), and the cut and invalid ones. */
  sessions?: string[] | undefined;
  sessions_truncated?: boolean | undefined;
  sessions_ignored?: number | undefined;
  /** Per pushed branch (and refs/for into the default branch): the paths it changes (overlap.rs); `paths` null: unknown. */
  paths?: ({ ref: string } & PushPaths)[] | undefined;
  /** Push hooks (pushhooks.rs): change lists for the matchers sent, and `.githost/` when it changes. */
  hooks?: EngineHooks | undefined;
  /** Path grants (pathgrant.rs): per checked branch, what it introduces outside the scopes sent. */
  paths_outside?: PathsOutside[] | undefined;
}

/** One branch's path grant check (pathgrant.rs RefCheck). */
export interface PathsOutside {
  ref: string;
  outside?: string[] | undefined;
  count?: number | undefined;
  unknown?: boolean | undefined;
}

/**
 * A branch update's refusal under path grants (auth/paths.ts), or null. `check` missing means the
 * engine didn't answer for the ref: refused, as unknown is (fail closed).
 */
export function pathRefusal(
  scopes: ReturnType<typeof pathScopes>,
  check: PathsOutside | undefined,
): string | null {
  if (check === undefined || check.unknown === true) {
    const r = pathsAllowed(scopes, [], false);
    return r.ok ? null : r.reason;
  }
  const first = check.outside?.[0];
  if (first === undefined) return null;
  const r = pathsAllowed(scopes, [first], true);
  if (r.ok) return null;
  const more = (check.count ?? 1) - 1;
  return more > 0 ? `${r.reason} (and ${more} more)` : r.reason;
}

/** A side-band progress line (band 2): git prints it as `remote: <text>`. */
export function remoteLine(text: string, sideband: number): Uint8Array {
  if (sideband === 0) return new Uint8Array();
  // One packet per line, each within the side-band's packet size (995 bytes for side-band): a
  // longer line goes on in the next packets, each its own `remote:` line, never cut.
  const enc = new TextEncoder();
  const room = sideband - 2; // the band byte and the newline
  const parts = text.split("\n").flatMap((line) => {
    const b = enc.encode(line);
    const out: Uint8Array[] = [];
    let i = 0;
    do {
      let end = Math.min(b.length, i + room);
      // Not inside a UTF-8 character: back off continuation bytes (10xxxxxx).
      while (end < b.length && end > i + 1 && ((b[end] ?? 0) & 0xc0) === 0x80)
        end--;
      out.push(b.subarray(i, end));
      i = end;
    } while (i < b.length);
    return out;
  });
  const pkts = parts.map((part) => {
    const body = new Uint8Array(part.length + 2);
    body[0] = 2;
    body.set(part, 1);
    body[part.length + 1] = 0x0a;
    const head = enc.encode((body.length + 4).toString(16).padStart(4, "0"));
    const out = new Uint8Array(head.length + body.length);
    out.set(head);
    out.set(body, head.length);
    return out;
  });
  const out = new Uint8Array(pkts.reduce((n, x) => n + x.length, 0));
  let at = 0;
  for (const x of pkts) out.set(x, (at += x.length) - x.length);
  return out;
}

/**
 * refs/for refs one push may carry: each opens or updates a pull request. Their subjects come from one
 * engine call and they open in one Repo DO call, so the bound keeps the push's work fixed; past
 * it the whole push is refused before anything changes.
 */
export const MAX_REVIEW_REFS = 20;

/** What git hears when a push's engine call stalls: nothing changed, push again. */
const PUSH_STALLED =
  "githost: the push stalled in githost's engine and was stopped; nothing was changed. Push again.";

/**
 * A stalled push's refusal (push-deadline.ts): in git's own terms when its command list passed
 * (report-status, side-band framed as asked), else a 504 with the reason.
 */
function pushStalled(commands: Commands | null): Response {
  if (commands === null || !commands.capabilities.includes("report-status"))
    return new Response(`${PUSH_STALLED}\n`, {
      status: 504,
      headers: { "content-type": "text/plain" },
    });
  const c = new Set(commands.capabilities);
  const sideband = c.has("side-band-64k")
    ? 65515
    : c.has("side-band")
      ? 995
      : 0;
  return new Response(
    reportStatus({
      unpack_error: PUSH_STALLED,
      results: commands.commands.map((x) => ({ ref: x.ref, error: "stalled" })),
      sideband,
    }),
    { headers: noCache("application/x-git-receive-pack-result") },
  );
}

export async function receivePack(
  env: Env,
  repo: RepoRef,
  req: Request,
  auth: Authorized,
  origin = "",
): Promise<Response> {
  const agent = auth.actor.name;
  // The body goes to the engine untouched, a native pipe: the engine parses the command list
  // (crates/wire, natively) and returns it. Reading it here would put every chunk of the pack
  // through JS: git sends large pushes chunked in small pieces, and per-chunk cost dominated.
  // The 100 MB request cap production enforces, for declared and chunked bodies.
  const tooLarge = () =>
    new Response(PUSH_TOO_LARGE, {
      status: 413,
      headers: { "content-type": "text/plain" },
    });
  if (Number(req.headers.get("content-length") ?? 0) > MAX_REQUEST_BODY)
    return tooLarge();
  // A declared length is enforced by the runtime, so only a chunked body needs the counting
  // cap (a JS transform on every chunk). git sends a large push chunked, so it is
  // counted here, locally as in production (acceptance:serve has nothing in front of workerd).
  // Sliced (packstore.ts): the cap and the stall watch below each step once per MiB, not once
  // per piece git sends.
  const raw = sliced(requestBody(req));
  const cap =
    req.headers.get("content-length") === null
      ? capped(raw, MAX_REQUEST_BODY, "push")
      : null;
  const whole = cap?.body ?? raw;

  const stub = repoStub(env, repo.full);
  // The live packs and the default branch's tip (one indexed read): not every ref through
  // state(). Usually answered by the authorizing Repo DO call already (index.ts, authorize's
  // `also`); job tokens ask here. With plans, the owner's Account DO admits the push (storage)
  // and records its engine time, in parallel (1 call).
  const payer = plansOn(env) ? accountStubByLogin(env, repo.owner) : null;
  const [start, admission] = await Promise.all([
    (async (): Promise<PushStart> =>
      auth.also?.push ?? (await stub.pushStart()))(),
    payer !== null ? payer.admitPush(repo.key) : null,
  ]);
  const live = start.packs;
  if (admission !== null && !admission.ok) {
    await whole.cancel().catch(() => {});
    return pushRefused(admission.refusal, origin);
  }
  const state = { packs: live.map((p) => p.key) };
  // Path grants: a path-limited writer's scopes go to the engine, which answers what each branch
  // introduces outside them, in this same call. Everyone else sends nothing and pays nothing.
  const scopes =
    auth.policy !== null ? pathScopes(auth.subject, auth.policy) : [];
  const key = `${repo.key}/${Date.now()}-${crypto.randomUUID()}.pack`;
  let checked: EngineReceive;
  try {
    // Held to progress (push-deadline.ts): an engine that stops taking the body or never answers
    // ends the push with git's refusal, before any ref moves.
    const watched = await watchedEngineCall(
      whole,
      async (body, signal) => {
        const res = await engineFetch(
          env,
          `${env.ENGINE_URL}/repos/${repo.key}/receive-pack`,
          {
            method: "POST",
            headers: {
              "x-githost-key": key,
              "x-githost-parse": "1",
              "x-githost-packs": state.packs.join(","),
              // The repository's objects and bytes: they size its engine, and a push's objects are checked
              // against them (engine-size.ts).
              [OBJECTS]: String(live.reduce((a, p) => a + p.objects, 0)),
              [BYTES]: String(live.reduce((a, p) => a + p.bytes, 0)),
              // What new branches' changed paths are compared against (overlap.rs).
              ...(start.head !== null && start.head.oid !== ZERO_ID
                ? { "x-githost-head": `${start.head.ref} ${start.head.oid}` }
                : {}),
              // Push hooks: the registration's matchers, only when there is one (src/pushhooks/).
              ...(start.hooks !== undefined
                ? { "x-githost-hooks": specHeader(start.hooks) }
                : {}),
              ...(scopes.length > 0
                ? {
                    "x-githost-paths": encodeURIComponent(
                      JSON.stringify({ s: scopes.map((x) => x.paths) }),
                    ),
                  }
                : {}),
            },
            body,
            signal,
          },
        );
        if (res.status === 400) {
          // The engine's 400 here always carries `capabilities`: the client's when the command list
          // was over its cap, else null.
          const e = await res.json<{
            error: string;
            capabilities: string[] | null;
          }>();
          // Over the engine's command-list cap: refused in git's own terms (report-status `unpack
          // <reason>`, side-band framed as the client asked), so git prints the reason.
          if (e.capabilities?.includes("report-status") === true) {
            const c = new Set(e.capabilities);
            const sideband = c.has("side-band-64k")
              ? 65515
              : c.has("side-band")
                ? 995
                : 0;
            return new Response(
              reportStatus({ unpack_error: e.error, results: [], sideband }),
              { headers: noCache("application/x-git-receive-pack-result") },
            );
          }
          return new Response(`bad request: ${e.error}`, { status: 400 });
        }
        return await res.json<EngineReceive>();
      },
      ENGINE_STALL_MS,
      cap === null ? Number(req.headers.get("content-length")) : null,
    );
    if ("stalled" in watched) {
      console.log(
        `receive ${repo.key} ${key}: the engine made no progress for ${ENGINE_STALL_MS} ms; refused`,
      );
      return pushStalled(watched.commands);
    }
    if (watched.ok instanceof Response) return watched.ok;
    checked = watched.ok;
  } catch (e) {
    if (cap?.over() === true) return tooLarge();
    if (e instanceof EngineNotUp) return engineNotUp(e);
    return new Response(`engine unavailable: ${(e as Error).message}\n`, {
      status: 502,
    });
  }
  if (cap?.over() === true) return tooLarge();
  const cmds = checked.commands;
  if (cmds === undefined)
    return new Response(
      `receive failed: ${checked.error ?? "no command list"}\n`,
      { status: 500 },
    );
  const caps = new Set(cmds.capabilities);
  const sideband = caps.has("side-band-64k")
    ? 65515
    : caps.has("side-band")
      ? 995
      : 0;
  // Plans: while the owner is past 80% of storage or CI minutes, every push says so (`remote:`).
  const warned = admission?.ok
    ? admission.warnings.map((w) => warningLine(w, admission.page, origin))
    : [];
  const respond = (
    unpackError: string | null,
    results: { ref: string; error: string | null }[],
    remote: string | null = null,
  ) => {
    const status = caps.has("report-status")
      ? reportStatus({ unpack_error: unpackError, results, sideband })
      : new Uint8Array();
    const lines = [...warned, ...(remote !== null ? [remote] : [])].map((l) =>
      remoteLine(l, sideband),
    );
    const pre = new Uint8Array(lines.reduce((n, l) => n + l.length, 0));
    lines.reduce((at, l) => (pre.set(l, at), at + l.length), 0);
    const body = new Uint8Array(pre.length + status.length);
    body.set(pre);
    body.set(status, pre.length);
    return new Response(body, {
      headers: noCache("application/x-git-receive-pack-result"),
    });
  };
  if (checked.error !== null) {
    return respond(
      checked.error,
      cmds.commands.map((c) => ({ ref: c.ref, error: "unpacker error" })),
    );
  }
  const opts = new Map<string, string>();
  for (const o of cmds.options) {
    const i = o.indexOf("=");
    if (i > 0) opts.set(o.slice(0, i), o.slice(i + 1));
  }
  // Provenance: `git push -o session=<url>` (docs/api/record.md "Provenance"). Checked before anything
  // changes: an invalid one refuses the whole push, so nothing is half-applied.
  let session: string | null = null;
  if (opts.has("session")) {
    const v = validateSession(opts.get("session")!);
    if (!v.ok) {
      const error = `session: ${sessionError(v.reason)}`;
      if (checked.stored) await deletePacks(env, [key]).catch(() => {});
      return respond(
        null,
        cmds.commands.map((c) => ({ ref: c.ref, error })),
        error,
      );
    }
    session = v.href;
  }
  // A push made with an agent's session token (gha_) came from that githost session: unless it
  // names another, that's its session (runners/sessions-routes.ts; the run page's URL).
  if (session === null && auth.actor.session !== undefined && origin !== "")
    session = githostSessionUrl(origin, agent, auth.actor.session);
  // Plans: a pack bigger than the storage the owner's plan has left is refused whole,
  // before any ref moves; nothing of it is kept.
  if (
    payer !== null &&
    admission?.ok === true &&
    admission.storageLeft !== null &&
    checked.stored &&
    checked.bytes > admission.storageLeft
  ) {
    // The engine sweeps its unadopted staged pack by age; only the R2 object needs deleting.
    await deletePacks(env, [key]).catch(() => {});
    const r = await payer.pushTooLarge(checked.bytes);
    const error =
      r !== null ? gitLine(r, origin) : "githost: storage limit reached";
    return respond(
      null,
      cmds.commands.map((c) => ({ ref: c.ref, error: "storage limit" })),
      error,
    );
  }
  const pushed = {
    session,
    trailers: checked.sessions ?? [],
    truncated: checked.sessions_truncated === true,
  };
  // A stored pack is staged: recorded only with a ref update or review that needs it.
  const pack = checked.stored
    ? {
        key,
        objects: checked.objects,
        bytes: checked.bytes,
        duplicates: checked.duplicates ?? 1,
        agent,
        known: state.packs,
        commits: checked.commits ?? [],
        ...(checked.cut !== undefined
          ? { cut: { bottom: checked.cut.bottom, heads: checked.cut.heads } }
          : {}),
      }
    : undefined;
  let kept = false;
  // The engine keeps nothing it isn't told about: its staged pack is adopted when a later live pack
  // list names it, and swept by age otherwise. Only a refused pack's R2 object needs deleting.
  const settle = async () => {
    if (pack !== undefined && !kept)
      await deletePacks(env, [key]).catch(() => {});
  };

  const tipInfo = new Map(checked.tips.map((t) => [t.oid, t]));
  const pathsOf = new Map(
    (checked.paths ?? []).map(({ ref, ...p }) => [ref, p]),
  );
  const results = new Map<string, string | null>();
  const updates: Update[] = [];
  const seen = new Set<string>();
  const reviews: typeof cmds.commands = [];
  const protectedChecks = new Map(
    (checked.protected ?? []).map((x) => [x.ref, x]),
  );
  const pathChecks = new Map(
    (checked.paths_outside ?? []).map((x) => [x.ref, x]),
  );
  for (const c of cmds.commands) {
    let error: string | null = null;
    let bypass: string | null = null;
    if (!validRefName(c.ref)) error = "funny refname";
    else if (
      c.new !== ZERO_ID &&
      c.ref.startsWith("refs/heads/") &&
      tipInfo.get(c.new)?.kind !== "commit"
    )
      error = "branch must point to a commit";
    else if (seen.has(c.ref)) error = "duplicate ref";
    else {
      const d = pushCheck(c, auth, tipInfo.get(c.new)?.kind);
      error = d.error;
      bypass = d.bypass;
      // Branch protection's push hook (pulls/push.ts), for refs under a rule only.
      const rule =
        error === null && auth.policy !== null && reviewTarget(c.ref) === null
          ? protectionOf(auth.policy, c.ref)
          : null;
      if (rule !== null)
        error = protectedPush(c, rule, protectedChecks.get(c.ref));
      // Path grants: a branch created or updated is checked on what it introduces.
      if (
        error === null &&
        scopes.length > 0 &&
        c.ref.startsWith("refs/heads/") &&
        c.new !== ZERO_ID
      )
        error = pathRefusal(scopes, pathChecks.get(c.ref));
    }
    seen.add(c.ref);
    if (error !== null) results.set(c.ref, error);
    else if (reviewTarget(c.ref) !== null) reviews.push(c);
    else {
      const wf = tipInfo.get(c.new)?.workflows;
      const paths = pathsOf.get(c.ref);
      updates.push({
        ref: c.ref,
        old: c.old,
        new: c.new,
        peeled: tipInfo.get(c.new)?.peeled ?? null,
        ...(bypass !== null ? { reason: "bypass" as const } : {}),
        ...(wf === undefined ? {} : { workflows: wf }),
        ...(paths !== undefined ? { paths } : {}),
        // Not a fast-forward, or not known to be one: the reclaim scan is due (repo.ts apply).
        forced: protectedChecks.get(c.ref)?.forced,
        packs: checked.used ?? state.packs,
      });
    }
  }
  if (reviews.length > MAX_REVIEW_REFS) {
    await settle();
    const error = `this host accepts at most ${MAX_REVIEW_REFS} refs/for refs in one push`;
    return respond(
      null,
      cmds.commands.map((c) => ({
        ref: c.ref,
        error: results.get(c.ref) ?? error,
      })),
    );
  }
  const atomic = caps.has("atomic");
  if (atomic && results.size > 0) {
    await settle();
    return respond(
      null,
      cmds.commands.map((c) => ({
        ref: c.ref,
        error: results.get(c.ref) ?? "atomic push failed",
      })),
    );
  }
  // Push hooks (src/pushhooks/): the default branch's registration judges the updates githost's own
  // policy let through, before the CAS. No call when nothing matches.
  const admin = auth.role() === "admin";
  const skipOpt = opts.get(SKIP_OPTION);
  if (skipOpt !== undefined && (skipOpt !== "skip" || !admin)) {
    await settle();
    const error =
      skipOpt !== "skip"
        ? `-o ${SKIP_OPTION}=${skipOpt}: the only value is skip`
        : `-o ${SKIP_OPTION}=skip: only a repository admin can push without the hooks`;
    return respond(
      null,
      cmds.commands.map((c) => ({ ref: c.ref, error })),
      error,
    );
  }
  const hooked = await judge({
    env,
    repoKey: repo.key,
    reg: start.hooks ?? null,
    engine: checked.hooks,
    updates,
    pusher: { name: agent, kind: auth.actor.kind },
    admin,
    // A path-limited writer's update that got here changes only paths its grants name, so a
    // change to the hooks is one a grant naming .githost/ allows.
    hooksGranted: scopes.length > 0,
    skip: skipOpt === "skip",
    registering: () => stub.pushHookRegistering(),
    bundleCode: async (bundle) => {
      const code = await stub.pushHookBundle(bundle);
      if (code === undefined)
        throw new Error("the registration changed meanwhile");
      return code;
    },
  });
  const hookWrite =
    hooked.runs.length > 0 || hooked.registration !== undefined
      ? { agent, runs: hooked.runs, registration: hooked.registration }
      : undefined;
  if (hooked.refused.size > 0) {
    for (const [ref, error] of hooked.refused) results.set(ref, error);
    const going = updates.filter((u) => !hooked.refused.has(u.ref));
    updates.length = 0;
    updates.push(...going);
    if (atomic) {
      await settle();
      if (hookWrite !== undefined)
        await stub.pushHookRuns(agent, hookWrite.runs);
      return respond(
        null,
        cmds.commands.map((c) => ({
          ref: c.ref,
          error: results.get(c.ref) ?? "atomic push failed",
        })),
        hooked.lines.join("\n"),
      );
    }
  }
  const actor = { repo: repo.handle, ...auth.actor, session };
  const applied = await stub.push(
    actor,
    updates,
    atomic,
    pack,
    pushed,
    undefined,
    hookWrite,
  );
  for (const r of applied.results) {
    results.set(r.ref, r.error);
    if (r.error === null) kept = true;
  }
  // Overlap (V3): other branches changing the same files, from the Repo DO's index, at no extra
  // call. Informational: up to 3 lines and a link per pushed ref (overlap/store.ts remoteLines).
  const origin_ = publicOrigin(env, new URL(req.url));
  // The link is a page (a person opens it from the terminal); agents get the API through the events.
  const site = repoHtmlUrl(origin_, repo);
  const defaultBranch =
    start.head !== null
      ? start.head.ref.replace(/^refs\/heads\//, "")
      : undefined;
  const overlapNotes: string[] = [];
  const pushedAt = Date.now();
  for (const o of applied.overlaps)
    overlapNotes.push(...remoteLines(o, site, defaultBranch, pushedAt));
  // What the push didn't do for some refs (events past the caps, paths past the engine's), said.
  const unsaid =
    applied.unsaid !== undefined ? unsaidLines(applied.unsaid) : [];
  // An atomic push with a failed update applies nothing, reviews included.
  const atomicFailed =
    atomic && updates.some((u) => typeof results.get(u.ref) === "string");
  if (pack !== undefined && !kept && reviews.length > 0 && !atomicFailed) {
    // Reviews read the pushed objects; record the pack before opening them.
    await stub.addPack(
      pack.key,
      pack.objects,
      pack.bytes,
      pack.duplicates,
      pack.agent,
      pack.known,
      pack.commits,
      actor,
      session,
    );
    kept = true;
  }
  // Pushes to refs/for/<branch> open or update pull requests; refs/for/* itself is never created.
  // Each one's number and page go back to the pusher as `remote:` lines, as GitHub prints its own.
  const proposed: string[] = [];
  if (!atomicFailed) {
    if (reviews.length > 0) {
      // Fixed work for any number of refs (≤ MAX_REVIEW_REFS): one engine call for the titles
      // (none with -o title=), one Repo DO transaction for the pull requests.
      // An empty `-o title=` is no title: the commit's subject names the pull request.
      const given = opts.get("title");
      const title = given !== undefined && given !== "" ? given : undefined;
      const packs =
        kept && pack !== undefined ? [...state.packs, pack.key] : state.packs;
      const subjects =
        title !== undefined
          ? new Map<string, string>()
          : await commitSubjects(env, repo, packs, [
              ...new Set(reviews.map((c) => c.new)),
            ]);
      try {
        const assoc = association(auth.subject, auth.policy);
        const opened = await stub.proposeMany(
          actor,
          reviews.map((c) => {
            const t = reviewTarget(c.ref)!;
            const paths = pathsOf.get(c.ref);
            return {
              target: t.target,
              topic: t.topic ?? opts.get("topic") ?? "",
              head: c.new,
              title:
                title ??
                subjects.get(c.new) ??
                `Pull request for ${t.target.replace(/^refs\/heads\//, "")}`,
              description: opts.get("description") ?? null,
              reason: "push" as const,
              association: assoc,
              ...(paths !== undefined ? { paths } : {}),
            };
          }),
        );
        for (const c of reviews) results.set(c.ref, null);
        const base = repoHtmlUrl(publicOrigin(env, new URL(req.url)), repo);
        for (const [i, o] of opened.entries()) {
          const c = reviews[i];
          if (c === undefined)
            throw new Error("proposeMany answers once per ref");
          proposed.push(
            `${o.created ? "Opened" : "Updated"} pull request #${o.id} (${c.ref}): ${base}/pull/${o.id}`,
          );
        }
        for (const o of opened)
          if (o.overlap !== undefined)
            overlapNotes.push(
              ...remoteLines(o.overlap, site, defaultBranch, pushedAt),
            );
      } catch (e) {
        for (const c of reviews)
          results.set(c.ref, `pull request failed: ${(e as Error).message}`);
      }
    }
  }
  await settle();
  // Invalid trailers are the client's history: ignored, and counted here (sessions_ignored).
  const ignored = checked.sessions_ignored ?? 0;
  const notes = [
    ...hooked.lines,
    ...proposed,
    ...overlapNotes,
    ...unsaid,
    ...(ignored > 0
      ? [
          `provenance: sessions_ignored=${ignored} (Agent-Session trailers that aren't valid session URLs)`,
        ]
      : []),
  ];
  const note = notes.length > 0 ? notes.join("\n") : null;
  return respond(
    null,
    cmds.commands.map((c) => ({
      ref: c.ref,
      error: results.get(c.ref) ?? null,
    })),
    note,
  );
}

export { json };

/** NAK (v0) or `packfile` (v2), then every stored pack as one pack: summed header, segment bodies, new SHA-1 trailer. */
/**
 * The negotiation lines before a streamed incremental pack, as the engine writes them (main.rs
 * upload_pack): v2's acknowledgments, `ready` and `packfile`; v0's ACKs, and before `done` a
 * `ready` and NAK with no pack (the client then sends `done`). `pack`: whether the pack follows.
 */
export function negotiation(
  v2: boolean,
  caps: Set<string>,
  done: boolean,
  common: string[],
): { lines: Uint8Array; pack: boolean } {
  const out: Uint8Array[] = [];
  if (v2) {
    if (!done) {
      out.push(pkt("acknowledgments\n"));
      for (const id of common) out.push(pkt(`ACK ${id}\n`));
      out.push(pkt("ready\n"), new TextEncoder().encode("0001"));
    }
    out.push(pkt("packfile\n"));
  } else {
    const detailed = caps.has("multi_ack_detailed");
    const multi = detailed || caps.has("multi_ack");
    common.forEach((id, i) => {
      if (detailed) out.push(pkt(`ACK ${id} common\n`));
      else if (multi) out.push(pkt(`ACK ${id} continue\n`));
      else if (i === 0) out.push(pkt(`ACK ${id}\n`));
    });
    const last = common[common.length - 1];
    if (!done) {
      if (last !== undefined) out.push(pkt(`ACK ${last} ready\n`));
      out.push(pkt("NAK\n"));
    } else if (last === undefined) out.push(pkt("NAK\n"));
    else if (multi) out.push(pkt(`ACK ${last}\n`));
  }
  const lines = new Uint8Array(out.reduce((n, b) => n + b.length, 0));
  out.reduce((at, b) => (lines.set(b, at), at + b.length), 0);
  return { lines, pack: v2 || done };
}

/**
 * The engine's streamed answer: its first `headBytes` bytes are the protocol lines, sent as they
 * are; the rest is the pack as the engine writes it, framed here in side-band (`max`), with a
 * progress line first so git shows the clone has begun while the engine counts. Nothing waits
 * for the whole pack, and nothing of it is held here beyond one chunk.
 */
export function engineStream(
  body: ReadableStream<Uint8Array>,
  headBytes: number,
  max: number,
  progress: boolean,
): ReadableStream<Uint8Array> {
  // In 1 MiB slices after the protocol lines (packstore.ts sliced): one step of this loop per
  // piece workerd hands over, about 4 KiB, held every engine-built fetch to a few MB/s.
  const reader = sliced(body, headBytes).getReader();
  let head = headBytes;
  let started = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        const { done, value } = await reader.read();
        if (done) {
          if (head > 0)
            c.error(
              new Error("engine: the answer ended in its protocol lines"),
            );
          else {
            if (max > 0) c.enqueue(new TextEncoder().encode("0000"));
            c.close();
          }
          return;
        }
        let rest = value;
        if (head > 0) {
          const n = Math.min(head, rest.byteLength);
          c.enqueue(rest.subarray(0, n));
          head -= n;
          rest = rest.subarray(n);
          if (head > 0) return;
        }
        // The protocol lines are through: say the pack has begun, before the engine has counted.
        if (!started) {
          started = true;
          if (progress && max > 0)
            c.enqueue(pkt("\x02githost: building the pack\n"));
        }
        if (rest.byteLength > 0) c.enqueue(sideband(rest, max));
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 1 },
  );
}

/** Protocol lines, then a pack the engine stored under `key`, framed in side-band; then delete it. */
function enginePack(
  env: Env,
  key: string,
  bytes: number,
  max: number,
  head: Uint8Array,
): ReadableStream<Uint8Array> {
  let pack: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const drop = () => deletePacks(env, [key]).catch(() => {});
  return new ReadableStream<Uint8Array>(
    {
      start(c) {
        c.enqueue(head);
      },
      async pull(c) {
        pack ??= readPack(env, key, 0, bytes).getReader();
        const { done, value } = await pack.read();
        if (value !== undefined) c.enqueue(sideband(value, max));
        if (done) {
          if (max > 0) c.enqueue(new TextEncoder().encode("0000"));
          c.close();
          await drop();
        }
      },
      async cancel() {
        await pack?.cancel();
        await drop();
      },
    },
    { highWaterMark: 1 },
  );
}

/**
 * Stored packs streamed as one pack: a header with their summed count, each pack's entries (its
 * own header and trailer left out), then a trailer hashed as the bytes pass. Each slice is hashed
 * natively (crypto.DigestStream) and framed once: 0.75 s of CPU per GiB, where hashing in wasm
 * cost 2.1 s (packstore.ts STREAM_CPU_MS_PER_GIB). The caller keeps the packs' bytes under
 * MAX_STREAM_BYTES, so the stream fits the request's CPU limit.
 */
export function streamPacks(
  env: Env,
  packs: PackRow[],
  objects: number,
  max: number,
  head: Uint8Array,
): ReadableStream<Uint8Array> {
  const hash = new crypto.DigestStream("SHA-1");
  const hashing = hash.getWriter();
  const header = packHeader(objects);
  let i = 0;
  let cur: ReadableStreamDefaultReader<Uint8Array> | null = null;
  return new ReadableStream<Uint8Array>(
    {
      async start(c) {
        c.enqueue(head);
        c.enqueue(sideband(header, max));
        await hashing.write(header);
      },
      async pull(c) {
        for (;;) {
          if (cur === null) {
            const p = packs[i++];
            if (p === undefined) {
              await hashing.close();
              c.enqueue(sideband(new Uint8Array(await hash.digest), max));
              if (max > 0) c.enqueue(new TextEncoder().encode("0000"));
              return c.close();
            }
            cur = readPack(env, p.key, 12, p.bytes - 32).getReader();
          }
          const { done, value } = await cur.read();
          if (done) {
            cur = null;
            continue;
          }
          // Framed (a copy) before it's hashed, so the hash never holds the bytes sent.
          const framed = sideband(value, max);
          await hashing.write(value);
          c.enqueue(framed);
          return;
        }
      },
      async cancel(reason) {
        await cur?.cancel(reason);
        await hashing.abort(reason).catch(() => {});
      },
    },
    { highWaterMark: 1 },
  );
}

/** The bytes a stream of `packs` carries. */
const streamBytes = (packs: PackRow[]) =>
  packs.reduce((a, p) => a + p.bytes, 0);

/** A version 2 pack's header for `objects` entries. */
function packHeader(objects: number): Uint8Array {
  const h = new Uint8Array(12);
  h.set([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2]);
  new DataView(h.buffer).setUint32(8, objects);
  return h;
}
