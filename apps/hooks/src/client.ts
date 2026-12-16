// The hooks Worker's typed client (contract.ts), for repo's push path: one POST per call, JSON in
// and out. A transport failure, or an answer that isn't one, is a call that didn't run ("threw"),
// so the push decides by each hook's failure mode as it does for a runtime's throw.
import type { Fetcher } from "@cloudflare/workers-types";
import {
  ROUTES,
  type HooksAnswer,
  type EventRequest,
  type PushedRequest,
  type PushRequest,
  type RegisterRequest,
} from "./contract.ts";

/** What the client reads of an answer: a Workers Response is one. */
export interface HooksResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

/** The hooks Worker as its caller holds it: repo's `HooksService` binding (a Fetcher), or a test's stand-in. */
export interface HooksService {
  fetch(
    url: string,
    init: {
      method: "POST";
      headers: Record<string, string>;
      body: string;
    },
  ): Promise<HooksResponse>;
}

/** repo's binding as the client takes it (and the compiler's proof that a Fetcher is one). */
export function hooksService(binding: Fetcher): HooksService {
  return binding;
}

function isAnswer(v: unknown): v is HooksAnswer {
  if (typeof v !== "object" || v === null || !("ran" in v) || !("ms" in v))
    return false;
  if (typeof v.ms !== "number") return false;
  if (v.ran === true) return "result" in v;
  return (
    v.ran === false &&
    "why" in v &&
    (v.why === "timeout" || v.why === "threw") &&
    "message" in v &&
    typeof v.message === "string"
  );
}

async function post(
  hooks: HooksService,
  path: string,
  body: RegisterRequest | PushRequest | PushedRequest | EventRequest,
): Promise<HooksAnswer> {
  const t = Date.now();
  try {
    const res = await hooks.fetch(`https://hooks.local${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const got: unknown = await res.json();
    if (res.ok && isAnswer(got)) return got;
    return {
      ran: false,
      why: "threw",
      message: `couldn't run: the hooks Worker answered ${res.status}`,
      ms: Date.now() - t,
    };
  } catch (e) {
    return {
      ran: false,
      why: "threw",
      message: `couldn't run: ${e instanceof Error ? e.message : String(e)}`,
      ms: Date.now() - t,
    };
  }
}

/** Load a commit's register.ts and ask it which hooks it registers. */
export function register(
  hooks: HooksService,
  req: RegisterRequest,
): Promise<HooksAnswer> {
  return post(hooks, ROUTES.register, req);
}

/** Judge a push's ref changes, before refs move. */
export function judge(
  hooks: HooksService,
  req: PushRequest,
): Promise<HooksAnswer> {
  return post(hooks, ROUTES.push, req);
}

/** React to a ref update, after it moved. */
export function react(
  hooks: HooksService,
  req: PushedRequest,
): Promise<HooksAnswer> {
  return post(hooks, ROUTES.pushed, req);
}

/** React to something that happened in the repository. */
export function reactToEvent(
  hooks: HooksService,
  req: EventRequest,
): Promise<HooksAnswer> {
  return post(hooks, ROUTES.event, req);
}
