import { engineFetch } from "./budget";
import { capped, isStrict, MAX_REQUEST_BODY, PUSH_TOO_LARGE } from "./limits";
// Git smart HTTP (protocol v0/v1): info/refs, git-upload-pack, git-receive-pack.
import { type Env, repoStub, json } from "./env";
import { deletePacks, MAX_STREAM_PACKS, readPack } from "./packstore";
import type { Update } from "./repo";
import { advertise, advertiseV2, lsRefs, v2Request, PackConcat, pkt, receiveCommands, reportStatus, sideband, uploadRequest, validRefName, ZERO_ID, type Commands } from "./wire";
import type { PackRow } from "./repo";
import { propose } from "./api";
import { pushPolicy, reviewTarget } from "./policy";
import type { Access, Principal } from "./registry";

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
  "deepen-relative",
  "filter",
  "include-tag",
  AGENT,
];
const RECEIVE_CAPS = ["report-status", "delete-refs", "no-thin", "atomic", "ofs-delta", "side-band-64k", "quiet", "push-options", AGENT];

function noCache(contentType: string): HeadersInit {
  return { "content-type": contentType, "cache-control": "no-cache" };
}

/** Whether the client asked for protocol v2 (`Git-Protocol: version=2`). */
export function wantsV2(req: Request): boolean {
  return (req.headers.get("git-protocol") ?? "").split(":").includes("version=2");
}

export async function infoRefs(env: Env, repo: string, service: string, v2 = false): Promise<Response> {
  if (v2 && service === "git-upload-pack") {
    // v2 over HTTP: the capability advertisement, with no `# service` line (as git http-backend).
    return new Response(advertiseV2(AGENT), { headers: noCache(`application/x-${service}-advertisement`) });
  }
  const state = await repoStub(env, repo).state();
  const body = advertise({
    service,
    refs: state.refs,
    head: state.head,
    capabilities: service === "git-upload-pack" ? UPLOAD_CAPS : RECEIVE_CAPS,
  });
  return new Response(body, { headers: noCache(`application/x-${service}-advertisement`) });
}

function requestBody(req: Request): ReadableStream<Uint8Array> {
  const body = req.body ?? new ReadableStream({ start: (c) => c.close() });
  const enc = req.headers.get("content-encoding");
  if (enc === "gzip" || enc === "x-gzip") return body.pipeThrough(new DecompressionStream("gzip"));
  return body;
}

function engineHeaders(env: Env): Record<string, string> {
  return { "x-githost-secret": env.INTERNAL_SECRET ?? "" };
}

export async function uploadPack(env: Env, repo: string, req: Request): Promise<Response> {
  const body = new Uint8Array(await new Response(requestBody(req)).arrayBuffer());
  const stub = repoStub(env, repo);
  const v2 = wantsV2(req);
  const result = (b: BodyInit | null, path: string) =>
    new Response(b, { headers: { ...noCache("application/x-git-upload-pack-result"), "x-githost-path": path } });
  let parsed;
  try {
    if (v2) {
      const cmd = v2Request(body);
      if (cmd.command === "ls-refs") {
        const state = await stub.state();
        return result(lsRefs({ refs: state.refs, head: state.head, args: cmd.args }), "ls-refs");
      }
      if (cmd.command !== "fetch") return new Response(`unknown command ${cmd.command}\n`, { status: 400 });
    }
    parsed = uploadRequest(body, v2);
  } catch (e) {
    return new Response(`bad request: ${(e as Error).message}`, { status: 400 });
  }
  // Full clones never need delta search: stream the stored packs back to back (PLAN.md).
  if (parsed.done && !parsed.haves.length && !parsed.shallow.length && !parsed.deepen && !parsed.filter) {
    const packs = await stub.packList();
    const objects = packs.reduce((a, p) => a + p.objects, 0);
    // At most MAX_STREAM_PACKS R2 gets (bounded subrequests); past that a repack is due and
    // the engine serves the clone in one subrequest.
    if (packs.length && packs.length <= MAX_STREAM_PACKS && packs.every((p) => p.duplicates === 0) && objects < 2 ** 32) {
      const caps = new Set(parsed.capabilities);
      const max = v2 || caps.has("side-band-64k") ? 65515 : caps.has("side-band") ? 995 : 0;
      // A clone wants every ref, so include-tag adds nothing the stream lacks.
      return result(streamPacks(env, packs, objects, max, v2 ? "packfile\n" : "NAK\n"), "stream");
    }
  }
  const state = await stub.state();
  const tags = state.refs.filter((r) => r.peeled).map((r) => `${r.oid}:${r.peeled}`);
  const res = await engineFetch(env, `${env.ENGINE_URL}/repos/${repo}/upload-pack`, {
    method: "POST",
    headers: {
      ...engineHeaders(env),
      "x-githost-packs": state.packs.join(","),
      "x-githost-tags": tags.join(","),
      "x-githost-protocol": v2 ? "2" : "0",
    },
    body,
  });
  if (!res.ok) return new Response(`engine: ${await res.text()}`, { status: res.status === 400 ? 400 : 500 });
  const key = res.headers.get("x-githost-pack-key");
  if (!key) return result(res.body, "engine");
  // The engine stored the pack in R2 (bounded bodies); its response is the protocol lines
  // before the pack. One get streams the pack in side-band, then the temporary object goes.
  const head = new Uint8Array(await res.arrayBuffer());
  const bytes = Number(res.headers.get("x-githost-pack-bytes"));
  const max = Number(res.headers.get("x-githost-sideband") ?? 0);
  return result(enginePack(env, key, bytes, max, head), "engine");
}

interface EngineReceive {
  error: string | null;
  stored: boolean;
  objects: number;
  bytes: number;
  duplicates?: number;
  tips: { oid: string; kind: string; peeled: string | null }[];
  /** Every commit in the pack. */
  commits?: string[];
}

export async function receivePack(
  env: Env,
  repo: string,
  agent: string,
  req: Request,
  who?: { principal: Principal; access: Access },
): Promise<Response> {
  // One branch is read here for the command list; the other goes to the engine untouched, so
  // the pack never passes through JS chunk by chunk.
  // Strict mode: the 100 MB request cap production enforces, for declared and chunked bodies.
  const strict = isStrict(env);
  const tooLarge = () => new Response(PUSH_TOO_LARGE, { status: 413, headers: { "content-type": "text/plain" } });
  if (strict && Number(req.headers.get("content-length") ?? 0) > MAX_REQUEST_BODY) return tooLarge();
  const [head, raw] = requestBody(req).tee();
  const cap = strict ? capped(raw, MAX_REQUEST_BODY, "push") : null;
  const whole = cap?.body ?? raw;
  const reader = head.getReader();
  let buf = new Uint8Array(0);
  let cmds: Commands | null = null;
  while (!cmds) {
    const { done, value } = await reader.read();
    if (value) {
      const next = new Uint8Array(buf.length + value.length);
      next.set(buf);
      next.set(value, buf.length);
      buf = next;
    }
    try {
      cmds = receiveCommands(buf);
    } catch (e) {
      return new Response(`bad request: ${(e as Error).message}`, { status: 400 });
    }
    if (!cmds && done) return new Response("bad request: truncated commands", { status: 400 });
    if (buf.length > 1 << 20 && !cmds) return new Response("bad request: command list too long", { status: 400 });
  }
  await reader.cancel();
  const caps = new Set(cmds.capabilities);
  const sideband = caps.has("side-band-64k") ? 65515 : caps.has("side-band") ? 995 : 0;
  const respond = (unpackError: string | null, results: { ref: string; error: string | null }[]) => {
    const body = caps.has("report-status") ? reportStatus({ unpack_error: unpackError, results, sideband }) : new Uint8Array();
    return new Response(body, { headers: noCache("application/x-git-receive-pack-result") });
  };

  const stub = repoStub(env, repo);
  const state = await stub.state();
  const key = `${repo}/${Date.now()}-${crypto.randomUUID()}.pack`;
  const tips = [...new Set(cmds.commands.map((c) => c.new).filter((n) => n !== ZERO_ID))];
  let checked: EngineReceive;
  try {
    const res = await engineFetch(env, `${env.ENGINE_URL}/repos/${repo}/receive-pack`, {
      method: "POST",
      headers: {
        ...engineHeaders(env),
        "x-githost-key": key,
        "x-githost-skip": String(cmds.consumed),
        "x-githost-packs": state.packs.join(","),
        "x-githost-tips": tips.join(","),
      },
      body: whole,
    });
    checked = (await res.json()) as EngineReceive;
  } catch (e) {
    checked = { error: `engine unavailable: ${(e as Error).message}`, stored: false, objects: 0, bytes: 0, tips: [] };
  }
  if (cap?.over()) return tooLarge();
  if (checked.error) {
    return respond(checked.error, cmds.commands.map((c) => ({ ref: c.ref, error: "unpacker error" })));
  }
  // A stored pack is staged: recorded only with a ref update or review that needs it.
  const pack = checked.stored
    ? { key, objects: checked.objects, bytes: checked.bytes, duplicates: checked.duplicates ?? 1, agent, known: state.packs, commits: checked.commits ?? [] }
    : undefined;
  let kept = false;
  const settle = async () => {
    if (!pack) return;
    const action = kept ? "commit" : "discard";
    await engineFetch(env, `${env.ENGINE_URL}/repos/${repo}/${action}`, {
      method: "POST",
      headers: { ...engineHeaders(env), "x-githost-key": key },
    }).catch(() => {});
    if (!kept) await deletePacks(env, [key]).catch(() => {});
  };

  const tipInfo = new Map(checked.tips.map((t) => [t.oid, t]));
  const results = new Map<string, string | null>();
  const updates: Update[] = [];
  const seen = new Set<string>();
  const reviews: typeof cmds.commands = [];
  for (const c of cmds.commands) {
    let error: string | null = null;
    if (!validRefName(c.ref)) error = "funny refname";
    else if (c.new !== ZERO_ID && c.ref.startsWith("refs/heads/") && tipInfo.get(c.new)?.kind !== "commit")
      error = "branch must point to a commit";
    else if (seen.has(c.ref)) error = "duplicate ref";
    else if (who) error = pushPolicy(c, who.access, tipInfo.get(c.new)?.kind);
    seen.add(c.ref);
    if (error) results.set(c.ref, error);
    else if (reviewTarget(c.ref)) reviews.push(c);
    else updates.push({ ref: c.ref, old: c.old, new: c.new, peeled: tipInfo.get(c.new)?.peeled ?? null });
  }
  const atomic = caps.has("atomic");
  if (atomic && results.size) {
    await settle();
    return respond(null, cmds.commands.map((c) => ({ ref: c.ref, error: results.get(c.ref) ?? "atomic push failed" })));
  }
  const actor = who ? { repo, name: who.principal.name, kind: who.principal.kind } : { repo, name: agent, kind: "agent" as const };
  for (const r of await stub.update(actor, updates, atomic, pack)) {
    results.set(r.ref, r.error);
    if (!r.error) kept = true;
  }
  if (pack && !kept && reviews.length && who && !(atomic && updates.some((u) => results.get(u.ref)))) {
    // Reviews read the pushed objects; record the pack before opening them.
    await stub.addPack(pack.key, pack.objects, pack.bytes, pack.duplicates, pack.agent, pack.known, pack.commits);
    kept = true;
  }
  // Pushes to refs/for/<branch> open or update reviews; refs/for/* itself is never created.
  if (who && !(atomic && updates.some((u) => results.get(u.ref)))) {
    const opts = new Map<string, string>();
    for (const o of cmds.options ?? []) {
      const i = o.indexOf("=");
      if (i > 0) opts.set(o.slice(0, i), o.slice(i + 1));
    }
    for (const c of reviews) {
      const t = reviewTarget(c.ref)!;
      try {
        await propose(env, repo, who.principal, {
          target: t.target,
          topic: t.topic ?? opts.get("topic") ?? "",
          head: c.new,
          title: opts.get("title") ?? null,
          description: opts.get("description") ?? null,
          reason: "push",
        });
        results.set(c.ref, null);
      } catch (e) {
        results.set(c.ref, `review failed: ${(e as Error).message}`);
      }
    }
  }
  await settle();
  return respond(null, cmds.commands.map((c) => ({ ref: c.ref, error: results.get(c.ref) ?? null })));
}

export { json };

/** NAK (v0) or `packfile` (v2), then every stored pack as one pack: summed header, segment bodies, new SHA-1 trailer. */
/** Protocol lines, then a pack the engine stored under `key`, framed in side-band; then delete it. */
function enginePack(env: Env, key: string, bytes: number, max: number, head: Uint8Array): ReadableStream<Uint8Array> {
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
        if (value) c.enqueue(sideband(value, max));
        if (done) {
          if (max) c.enqueue(new TextEncoder().encode("0000"));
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

function streamPacks(env: Env, packs: PackRow[], objects: number, max: number, first: string): ReadableStream<Uint8Array> {
  const concat = new PackConcat(objects);
  let i = 0;
  let cur: ReadableStreamDefaultReader<Uint8Array> | null = null;
  return new ReadableStream<Uint8Array>(
    {
      start(c) {
        c.enqueue(pkt(first));
        c.enqueue(sideband(concat.header, max));
      },
      async pull(c) {
        for (;;) {
          if (!cur) {
            const p = packs[i++];
            if (!p) {
              c.enqueue(sideband(concat.finish(), max));
              if (max) c.enqueue(new TextEncoder().encode("0000"));
              return c.close();
            }
            cur = readPack(env, p.key, 12, p.bytes - 32).getReader();
          }
          const { done, value } = await cur.read();
          if (done) {
            cur = null;
            continue;
          }
          concat.update(value);
          c.enqueue(sideband(value, max));
          return;
        }
      },
      async cancel() {
        await cur?.cancel();
      },
    },
    { highWaterMark: 1 },
  );
}
