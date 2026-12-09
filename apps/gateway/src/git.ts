// Git smart HTTP (protocol v0/v1): info/refs, git-upload-pack, git-receive-pack.
import { type Env, repoStub, json } from "./env";
import type { Update } from "./repo";
import { advertise, receiveCommands, reportStatus, validRefName, ZERO_ID, type Commands } from "./wire";

const AGENT = "agent=githost/0.1";
const UPLOAD_CAPS = [
  "multi_ack_detailed",
  "side-band-64k",
  "side-band",
  "ofs-delta",
  "no-progress",
  "allow-tip-sha1-in-want",
  "allow-reachable-sha1-in-want",
  AGENT,
];
const RECEIVE_CAPS = ["report-status", "delete-refs", "no-thin", "atomic", "ofs-delta", "side-band-64k", "quiet", "push-options", AGENT];

const PART_SIZE = 8 << 20;

function noCache(contentType: string): HeadersInit {
  return { "content-type": contentType, "cache-control": "no-cache" };
}

export async function infoRefs(env: Env, repo: string, service: string): Promise<Response> {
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
  const state = await repoStub(env, repo).state();
  const res = await fetch(`${env.ENGINE_URL}/repos/${repo}/upload-pack`, {
    method: "POST",
    headers: { ...engineHeaders(env), "x-githost-packs": state.packs.join(",") },
    body,
  });
  if (!res.ok) return new Response(`engine: ${await res.text()}`, { status: 500 });
  return new Response(res.body, { headers: noCache("application/x-git-upload-pack-result") });
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/**
 * Stream the rest of the request (the pack) to R2 without inflating it: one put for small
 * packs, a multipart upload in fixed-size parts otherwise. Returns bytes stored and the
 * object count from the pack header, or null if the pack is empty.
 */
async function storePack(
  env: Env,
  key: string,
  first: Uint8Array,
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<{ bytes: number; objects: number } | null> {
  let chunks: Uint8Array[] = first.length ? [first] : [];
  let buffered = first.length;
  let total = 0;
  let header: Uint8Array | null = null;
  let upload: R2MultipartUpload | null = null;
  const parts: R2UploadedPart[] = [];
  try {
    for (;;) {
      if (!header && buffered >= 12) {
        header = concat(chunks, buffered).slice(0, 12);
        if (new TextDecoder().decode(header.subarray(0, 4)) !== "PACK") throw new Error("not a pack");
      }
      while (buffered >= PART_SIZE) {
        const all = concat(chunks, buffered);
        upload ??= await env.PACKS.createMultipartUpload(key);
        parts.push(await upload.uploadPart(parts.length + 1, all.subarray(0, PART_SIZE)));
        total += PART_SIZE;
        chunks = [all.subarray(PART_SIZE)];
        buffered -= PART_SIZE;
      }
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      buffered += value.length;
    }
    if (!header) {
      if (buffered === 0) return null;
      throw new Error("truncated pack");
    }
    const objects = new DataView(header.buffer, header.byteOffset).getUint32(8);
    if (objects === 0 && !upload) return null;
    const rest = concat(chunks, buffered);
    total += rest.length;
    if (upload) {
      if (rest.length) parts.push(await upload.uploadPart(parts.length + 1, rest));
      await upload.complete(parts);
    } else {
      await env.PACKS.put(key, rest);
    }
    return { bytes: total, objects };
  } catch (e) {
    if (upload) await upload.abort().catch(() => {});
    throw e;
  }
}

interface EngineReceive {
  error: string | null;
  objects: number;
  tips: { oid: string; kind: string; peeled: string | null }[];
}

export async function receivePack(env: Env, repo: string, agent: string, req: Request): Promise<Response> {
  const reader = requestBody(req).getReader();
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
  const caps = new Set(cmds.capabilities);
  const sideband = caps.has("side-band-64k") ? 65515 : caps.has("side-band") ? 995 : 0;
  const respond = (unpackError: string | null, results: { ref: string; error: string | null }[]) => {
    const body = caps.has("report-status") ? reportStatus({ unpack_error: unpackError, results, sideband }) : new Uint8Array();
    return new Response(body, { headers: noCache("application/x-git-receive-pack-result") });
  };

  const stub = repoStub(env, repo);
  const state = await stub.state();
  const key = `${repo}/${Date.now()}-${crypto.randomUUID()}.pack`;
  let stored: { bytes: number; objects: number } | null;
  try {
    stored = await storePack(env, `packs/${key}`, buf.subarray(cmds.consumed), reader);
  } catch (e) {
    const msg = (e as Error).message;
    return respond(msg, cmds.commands.map((c) => ({ ref: c.ref, error: "unpacker error" })));
  }

  const tips = [...new Set(cmds.commands.map((c) => c.new).filter((n) => n !== ZERO_ID))];
  let checked: EngineReceive;
  try {
    const res = await fetch(`${env.ENGINE_URL}/repos/${repo}/receive`, {
      method: "POST",
      headers: { ...engineHeaders(env), "content-type": "application/json" },
      body: JSON.stringify({ pack: stored ? key : null, packs: state.packs, tips }),
    });
    checked = (await res.json()) as EngineReceive;
  } catch (e) {
    checked = { error: `engine unavailable: ${(e as Error).message}`, objects: 0, tips: [] };
  }
  if (checked.error) {
    if (stored) await env.PACKS.delete(`packs/${key}`);
    return respond(checked.error, cmds.commands.map((c) => ({ ref: c.ref, error: "unpacker error" })));
  }
  if (stored) await stub.addPack(key, stored.objects, stored.bytes, agent);

  const tipInfo = new Map(checked.tips.map((t) => [t.oid, t]));
  const results = new Map<string, string | null>();
  const updates: Update[] = [];
  const seen = new Set<string>();
  for (const c of cmds.commands) {
    let error: string | null = null;
    if (!validRefName(c.ref)) error = "funny refname";
    else if (c.new !== ZERO_ID && c.ref.startsWith("refs/heads/") && tipInfo.get(c.new)?.kind !== "commit")
      error = "branch must point to a commit";
    else if (seen.has(c.ref)) error = "duplicate ref";
    seen.add(c.ref);
    if (error) results.set(c.ref, error);
    else updates.push({ ref: c.ref, old: c.old, new: c.new, peeled: tipInfo.get(c.new)?.peeled ?? null });
  }
  const atomic = caps.has("atomic");
  if (atomic && results.size) {
    return respond(null, cmds.commands.map((c) => ({ ref: c.ref, error: results.get(c.ref) ?? "atomic push failed" })));
  }
  for (const r of await stub.update(agent, updates, atomic)) results.set(r.ref, r.error);
  return respond(null, cmds.commands.map((c) => ({ ref: c.ref, error: results.get(c.ref) ?? null })));
}

export { json };
