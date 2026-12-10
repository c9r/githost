// authorize(): load the Subject and the RepoPolicy for one request, then answer can() for it.
// MODEL.md §2: at most 3 Durable Object calls, in parallel. This first version is an adapter
// over the Registry's grants (one call); the Account and Repo DOs replace it next, and callers
// don't change.
import { type Env, registry, sha256Hex } from "../env";
import type { Kind, Principal } from "../registry";
import type { Action, Role } from "./actions";
import { can, type Decision, type RepoPolicy, roleOf, type Subject } from "./can";
import { credential } from "./credentials";

export const ACCEPTANCE_ORG = "acceptance";

export interface Authorized {
  /** Anonymous when no credential verified (see badCredentials). */
  subject: Subject;
  /** null when the repository doesn't exist. */
  policy: RepoPolicy | null;
  /** Whether credentials were presented and refused. */
  badCredentials: boolean;
  viaCookie: boolean;
  /** Attribution: the name and kind events and the ref log record. */
  actor: { name: string; kind: Kind };
  can(action: Action, ref?: string): Decision;
  role(): Role | null;
}

export const ANONYMOUS: Subject = { id: 0, login: "", type: "Anonymous", siteAdmin: false, owner: null, orgs: {}, token: null };
export const SITE_ADMIN: Subject = { id: 0, login: "admin", type: "User", siteAdmin: true, owner: null, orgs: {}, token: null };

export function subjectOf(p: Principal): Subject {
  return {
    id: 0,
    login: p.name,
    type: p.kind === "agent" ? "Bot" : "User",
    siteAdmin: p.admin,
    owner: p.kind === "agent" ? ACCEPTANCE_ORG : null,
    orgs: {},
    token: null,
  };
}

/** Today's roles as the old `/api/*` fields show them. */
export function legacyRole(r: Role | null): "reader" | "writer" | "admin" | null {
  if (!r) return null;
  if (r === "admin") return "admin";
  return r === "read" || r === "triage" ? "reader" : "writer";
}

const toRole = (r: "reader" | "writer"): Role => (r === "writer" ? "write" : "read");

export function decide(subject: Subject, policy: RepoPolicy | null, action: Action, ref?: string): Decision {
  if (!policy) return subject.type === "Anonymous" ? { ok: false, status: 401, reason: "authentication required" } : { ok: false, status: 404, reason: "repository not found" };
  return can(subject, policy, action, ref);
}

/**
 * Who is asking about `owner/name`, and what they may do. `repo` is today's one-segment name
 * (acceptance repositories); `owner` is "acceptance" for them.
 */
export async function authorize(env: Env, req: Request, owner: string, name: string): Promise<Authorized> {
  const cred = credential(req, env);
  const admin = cred !== null && cred !== "invalid" && cred.kind === "admin";
  const c =
    cred === null || cred === "invalid" || admin
      ? null
      : cred.kind === "basic"
        ? { login: cred.login, hash: await sha256Hex(cred.token) }
        : { login: null, hash: await sha256Hex(cred.token) };
  const ctx = await registry(env).authContext(name, c);
  const p = ctx.principal;
  const subject = admin ? SITE_ADMIN : p ? subjectOf(p) : ANONYMOUS;
  const policy: RepoPolicy | null = ctx.exists
    ? {
        id: 0,
        owner,
        ownerType: "Organization",
        name,
        visibility: "private",
        baseRole: null,
        collaborators: p && ctx.grant ? { [p.name.toLowerCase()]: { role: toRole(ctx.grant.role), refs: ctx.grant.refs } } : {},
        teams: {},
        protected: ctx.protected,
      }
    : null;
  return {
    subject,
    policy,
    badCredentials: cred === "invalid" || (c !== null && !p),
    viaCookie: cred !== null && cred !== "invalid" && cred.kind === "cookie",
    actor: admin ? { name: "admin", kind: "admin" } : p ? { name: p.name, kind: p.kind } : { name: "", kind: "agent" },
    can: (action, ref) => decide(subject, policy, action, ref),
    role: () => (policy ? roleOf(subject, policy) : null),
  };
}
