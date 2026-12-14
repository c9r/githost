// A push service standing in for the browser vendors' (FCM, Mozilla autopush, Apple, WNS), with
// the browser's half too: it makes subscriptions (a user agent's P-256 key pair and auth secret),
// and for each push it checks what a real push service checks (RFC 8030 headers, RFC 8292 VAPID:
// the JWT's signature under `k`, `k` the key the subscription was made with, aud, exp, sub), then
// decrypts the body as the browser would (RFC 8291) and keeps the message, one per Topic while
// undelivered, as RFC 8030 §5.4 says.
//
// Used in two ways: the gateway's unit tests route `https://push.test` to `handle` through
// miniflare's outboundService (apps/gateway/vitest.config.ts), and `node tests/push/service.ts
// --port N` serves it natively for a local serve (GITHOST_PUSH_ORIGINS=http://127.0.0.1:N).
//
// Its own routes, besides POST /push/:id (the endpoint):
// - POST /subscribe {applicationServerKey} → a PushSubscription's JSON
// - GET /messages/:id → what reached that subscription, oldest first
// - POST /gone/:id → the subscription answers 410 from now on (the browser unsubscribed)
// - GET /stats[?ids=a,b] → {received}: pushes taken (any answer), for counting subrequests; with
//   `ids`, only those subscriptions', so test files running at once don't count each other's
// - GET /refusals → why each refused push was refused

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

export interface Received {
  topic: string | undefined;
  ttl: number;
  urgency: string;
  payload: unknown;
}

interface Sub {
  ua: webcrypto.CryptoKeyPair;
  uaPublic: Uint8Array;
  auth: Uint8Array;
  appKey: string;
  gone: boolean;
  inbox: Received[];
}

const b64u = (b: Uint8Array): string => Buffer.from(b).toString("base64url");
const unb64u = (s: string): Uint8Array =>
  new Uint8Array(Buffer.from(s, "base64url"));
const enc = new TextEncoder();

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
const cat = (...p: Uint8Array[]): Uint8Array => {
  const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of p) {
    o.set(x, i);
    i += x.length;
  }
  return o;
};

const fail = (status: number, why: string) =>
  new Response(JSON.stringify({ error: why }), {
    status,
    headers: { "content-type": "application/json" },
  });

export class PushService {
  private subs = new Map<string, Sub>();
  private next = 1;
  received = 0;
  /** Pushes taken by subscription id. */
  private takenBy = new Map<string, number>();
  /** Why each refused push was refused, newest last (GET /refusals). */
  refusals: string[] = [];

  readonly origin: string;
  constructor(origin: string) {
    this.origin = origin;
  }

  async subscribe(applicationServerKey: string): Promise<{
    endpoint: string;
    expirationTime: null;
    keys: { p256dh: string; auth: string };
  }> {
    const ua = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
    const uaPublic = new Uint8Array(
      await crypto.subtle.exportKey("raw", ua.publicKey),
    );
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const id = `s${this.next++}`;
    this.subs.set(id, {
      ua,
      uaPublic,
      auth,
      appKey: applicationServerKey,
      gone: false,
      inbox: [],
    });
    return {
      endpoint: `${this.origin}/push/${id}`,
      expirationTime: null,
      keys: { p256dh: b64u(uaPublic), auth: b64u(auth) },
    };
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const [, route, id] = url.pathname.split("/");
    if (req.method === "POST" && route === "subscribe") {
      const b = (await req.json()) as { applicationServerKey?: unknown };
      if (typeof b.applicationServerKey !== "string")
        return fail(400, "applicationServerKey");
      return Response.json(await this.subscribe(b.applicationServerKey));
    }
    if (req.method === "GET" && route === "messages" && id !== undefined)
      return Response.json(this.subs.get(id)?.inbox ?? []);
    if (req.method === "POST" && route === "gone" && id !== undefined) {
      const s = this.subs.get(id);
      if (s !== undefined) s.gone = true;
      return new Response(null, { status: s !== undefined ? 204 : 404 });
    }
    if (req.method === "GET" && route === "stats")
      return Response.json({
        received:
          url.searchParams.get("ids") === null
            ? this.received
            : (url.searchParams.get("ids") ?? "")
                .split(",")
                .reduce((n, i) => n + (this.takenBy.get(i) ?? 0), 0),
      });
    if (req.method === "POST" && route === "push" && id !== undefined) {
      this.received++;
      this.takenBy.set(id, (this.takenBy.get(id) ?? 0) + 1);
      const r = await this.push(id, req);
      if (r.status >= 400)
        this.refusals.push(`${id}: ${r.status} ${await r.clone().text()}`);
      return r;
    }
    if (req.method === "GET" && route === "refusals")
      return Response.json(this.refusals);
    return fail(404, "no such route");
  }

  private async push(id: string, req: Request): Promise<Response> {
    const s = this.subs.get(id);
    if (s === undefined) return fail(404, "no such subscription");
    if (s.gone) return fail(410, "unsubscribed");
    // RFC 8030: TTL is required; Urgency and Topic are checked when present.
    const ttl = req.headers.get("ttl");
    if (ttl === null || !/^\d+$/.test(ttl)) return fail(400, "TTL");
    const urgency = req.headers.get("urgency") ?? "normal";
    if (!["very-low", "low", "normal", "high"].includes(urgency))
      return fail(400, "Urgency");
    const topic = req.headers.get("topic") ?? undefined;
    if (topic !== undefined && !/^[A-Za-z0-9_-]{1,32}$/.test(topic))
      return fail(400, "Topic: ≤ 32 base64url characters");
    if (req.headers.get("content-encoding") !== "aes128gcm")
      return fail(415, "Content-Encoding must be aes128gcm");
    const vapid = await this.vapid(req.headers.get("authorization"), s);
    if (vapid !== undefined) return fail(vapid.status, vapid.why);
    const body = new Uint8Array(await req.arrayBuffer());
    if (body.length > 4096) return fail(413, "body over 4096 bytes");
    let payload: unknown;
    try {
      payload = JSON.parse(
        new TextDecoder().decode(await this.decrypt(body, s)),
      );
    } catch (e) {
      return fail(400, `undecryptable: ${(e as Error).message}`);
    }
    const m: Received = { topic, ttl: Number(ttl), urgency, payload };
    // One undelivered message per Topic: a newer one replaces it.
    const at =
      topic !== undefined ? s.inbox.findIndex((x) => x.topic === topic) : -1;
    if (at >= 0) s.inbox.splice(at, 1);
    s.inbox.push(m);
    return new Response(null, {
      status: 201,
      headers: { location: `${this.origin}/messages/${id}` },
    });
  }

  /** RFC 8292 §2–3: `vapid t=<JWT>, k=<key>`; undefined when it's good. */
  private async vapid(
    h: string | null,
    s: Sub,
  ): Promise<{ status: number; why: string } | undefined> {
    const m =
      h !== null ? /^vapid t=([^,\s]+),\s*k=([A-Za-z0-9_-]+)$/.exec(h) : null;
    if (m === null)
      return { status: 401, why: "Authorization: vapid t=…, k=… required" };
    const [, jwt = "", k = ""] = m;
    if (k !== s.appKey)
      return {
        status: 403,
        why: "k is not the key this subscription was made with",
      };
    const [head = "", claims = "", sig = ""] = jwt.split(".");
    const hd = JSON.parse(Buffer.from(head, "base64url").toString()) as {
      alg?: string;
    };
    if (hd.alg !== "ES256")
      return { status: 401, why: "JWT alg must be ES256" };
    const c = JSON.parse(Buffer.from(claims, "base64url").toString()) as {
      aud?: string;
      exp?: number;
      sub?: string;
    };
    if (c.aud !== this.origin)
      return { status: 401, why: `aud must be ${this.origin}` };
    const now = Date.now() / 1000;
    if (typeof c.exp !== "number" || c.exp <= now || c.exp > now + 24 * 3600)
      return { status: 401, why: "exp must be in the next 24 hours" };
    if (typeof c.sub !== "string" || !/^(mailto:|https:)/.test(c.sub))
      return { status: 401, why: "sub must be mailto: or https:" };
    const key = await crypto.subtle.importKey(
      "raw",
      unb64u(k),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      unb64u(sig),
      enc.encode(`${head}.${claims}`),
    );
    return ok
      ? undefined
      : { status: 403, why: "JWT signature does not verify under k" };
  }

  /** The browser's side of RFC 8291, written from the RFC, independent of githost's sender. */
  private async decrypt(body: Uint8Array, s: Sub): Promise<Uint8Array> {
    const salt = body.slice(0, 16);
    const rs = new DataView(body.buffer, body.byteOffset).getUint32(16);
    const idlen = body[20] ?? 0;
    if (idlen !== 65) throw new Error("keyid is not a P-256 point");
    const asPublic = body.slice(21, 86);
    const record = body.slice(86);
    if (record.length > rs) throw new Error("more than one record");
    const as = await crypto.subtle.importKey(
      "raw",
      asPublic,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    const ecdh = new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "ECDH", public: as },
        s.ua.privateKey,
        256,
      ),
    );
    const one = new Uint8Array([1]);
    const ikm = (
      await hmac(
        await hmac(s.auth, ecdh),
        cat(enc.encode("WebPush: info\0"), s.uaPublic, asPublic, one),
      )
    ).slice(0, 32);
    const prk = await hmac(salt, ikm);
    const cek = (
      await hmac(prk, cat(enc.encode("Content-Encoding: aes128gcm\0"), one))
    ).slice(0, 16);
    const nonce = (
      await hmac(prk, cat(enc.encode("Content-Encoding: nonce\0"), one))
    ).slice(0, 12);
    const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, [
      "decrypt",
    ]);
    const padded = new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, record),
    );
    let end = padded.length - 1;
    while (end >= 0 && padded[end] === 0) end--;
    if (padded[end] !== 2) throw new Error("no last-record delimiter");
    return padded.slice(0, end);
  }
}

/** Serve a PushService on loopback (port 0: any free one); `close` stops it. */
export async function listenPushService(port = 0): Promise<{
  svc: PushService;
  close: () => Promise<void>;
}> {
  let svc = new PushService("http://127.0.0.1:0");
  const serve = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r = await svc.handle(
      new Request(`${svc.origin}${req.url ?? "/"}`, {
        method: req.method ?? "GET",
        headers: Object.entries(req.headers).flatMap(([k, v]) =>
          typeof v === "string" ? [[k, v] as [string, string]] : [],
        ),
        ...(req.method !== "GET" && req.method !== "HEAD"
          ? { body: Buffer.concat(chunks) }
          : {}),
      }),
    );
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  };
  const server = createServer((req, res) => {
    serve(req, res).catch((e: unknown) => {
      console.error(`push service: ${req.method} ${req.url}: ${String(e)}`);
      res.writeHead(500);
      res.end(String(e));
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  const a = server.address();
  svc = new PushService(
    `http://127.0.0.1:${typeof a === "object" && a !== null ? a.port : port}`,
  );
  return {
    svc,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--port");
  const { svc } = await listenPushService(
    i >= 0 ? Number(process.argv[i + 1]) : 0,
  );
  console.log(`push service ready on ${svc.origin}`);
}
