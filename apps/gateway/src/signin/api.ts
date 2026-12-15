// The sign-in API (docs/api/auth.md "Sign-in"): what the sign-in pages show, a person's linked
// identities, and an administrator's join policy and invites. One Registry call each.
//
//   GET    /api/instance (= /api/signin)        the instance's public facts (no credential): its name,
//                                               join mode, providers, whether the claim is open
//   PUT    /api/admin/instance                  {name}
//   GET    /api/me/identities                   the signed-in person's linked identities
//   DELETE /api/me/identities/<provider>/<sub>  unlink one (never the last)
//   GET    /api/admin/signin                    join policy, domains, invites, providers
//   PUT    /api/admin/signin                    {join: open|domains|invite, domains: [...], verifiedEmail?: bool}
//   POST   /api/admin/signin/invites            {email} (a restore adds invitedBy, createdAt, usedBy, usedAt)
//   DELETE /api/admin/signin/invites/<email>
//   POST   /api/admin/signin/links              {login, hours?}: a one-time sign-in link for an existing
//                                               person (flow.ts); {login, url, expiresAt}
//   DELETE /api/admin/signin/links/<login>      revoke it

import type { Authenticated } from "../auth/authorize";
import { type Env, json, publicOrigin, registry } from "../env";
import {
  registryWrite,
  signinIdentities,
  signinSettings,
} from "../registry-client";
import { body, fail, str } from "../api/http";
import {
  MAX_DOMAINS,
  normalizeDomain,
  normalizeEmail,
  normalizeName,
} from "./signin-ops";
import { issuerOf, providers } from "./providers";
import { randomToken, sha256b64url } from "./seal";

/** How long a sign-in link lasts: a day unless the administrator says (1 hour to a week). */
const LINK_HOURS = 24;
const MAX_LINK_HOURS = 7 * 24;
import { publicPlans } from "../plans/plans-public";

const publicProviders = (env: Env) =>
  providers(env).map((p) => ({ id: p.id, name: p.name }));

/**
 * GET /api/instance (also /api/signin): no credential needed, one Registry read. The join mode is
 * public (it says whether to ask for an invite); the domain list and invites never are.
 */
export async function signInInfo(env: Env, req?: Request): Promise<Response> {
  // It reads the Registry, so callers from outside are limited per address like any anonymous API
  // call (authorize.ts; the web UI's own calls come through its binding, without CF-Connecting-IP).
  const ip = req?.headers.get("cf-connecting-ip") ?? "";
  if (
    ip !== "" &&
    env.AnonLimiter !== undefined &&
    !(await env.AnonLimiter.limit({ key: `ip:${ip}` }).then(
      (r) => r.success,
      () => true,
    ))
  )
    return json(
      { message: "API rate limit exceeded. Wait a minute, then try again." },
      429,
    );
  // D1's copy (registry-client.ts): the front page's every view, so never the Registry.
  const s = await signinSettings(env);
  // The claim is open only while unclaimed and with a code long enough to count (flow.ts MIN_CLAIM).
  const claim = (env.ADMIN_CLAIM ?? "").length >= 32 && s.claimed === null;
  return json({
    name: s.name,
    join: s.join,
    providers: publicProviders(env),
    claim,
    plans: publicPlans(env),
  });
}

/** Routes needing a principal; null when the path isn't one of these. */
export async function signInRoutes(
  req: Request,
  env: Env,
  parts: string[],
  auth: Authenticated,
  url?: URL,
): Promise<Response | null> {
  const m = req.method;
  if (parts[0] === "me" && parts[1] === "identities") {
    const a = auth.account;
    if (a === null || a.type !== "User")
      fail(403, "only people have linked identities");
    if (parts.length === 2 && m === "GET") {
      const ids = await signinIdentities(env, a!.login);
      const on = providers(env);
      const names = new Map(on.map((p) => [p.id as string, p.name]));
      return json(
        ids.map((i) => ({
          ...i,
          providerName: names.get(i.provider) ?? i.provider,
          enabled: on.some(
            (p) => p.id === i.provider && issuerOf(p) === i.issuer,
          ),
        })),
      );
    }
    const [, , provider, subject] = parts;
    if (
      provider !== undefined &&
      subject !== undefined &&
      parts.length === 4 &&
      m === "DELETE"
    ) {
      const r = await registryWrite(env, (g) =>
        g.signinUnlink(
          a!.login,
          { provider, subject },
          providers(env).map((p) => ({ provider: p.id, issuer: issuerOf(p) })),
        ),
      );
      if (r === "missing") fail(404, "no such linked identity");
      if (r === "last")
        fail(
          409,
          "that's your only linked identity: link another before removing it",
        );
      return new Response(null, { status: 204 });
    }
    return null;
  }
  if (
    parts[0] === "admin" &&
    parts[1] === "instance" &&
    parts.length === 2 &&
    m === "PUT"
  ) {
    if (auth.principal?.admin !== true) fail(403, "administrators only");
    const v = await body(req);
    const name =
      normalizeName(str(v.name, "name", 1000)) ??
      fail(400, "name must be 1 to 60 characters");
    const s = await registryWrite(env, (g) => g.setInstanceName(name));
    return json({ name: s.name });
  }
  if (parts[0] === "admin" && parts[1] === "signin") {
    if (auth.principal?.admin !== true) fail(403, "administrators only");
    const by = auth.principal!.name;
    if (parts.length === 2 && m === "GET")
      return json({
        ...(await registry(env).signinAdmin()),
        providers: publicProviders(env),
      });
    if (parts.length === 2 && m === "PUT") {
      const v = await body(req);
      const join =
        v.join === "open" || v.join === "domains" || v.join === "invite"
          ? v.join
          : fail(400, "join must be open, domains or invite");
      const raw =
        v.domains === undefined
          ? []
          : Array.isArray(v.domains)
            ? v.domains
            : fail(400, "domains must be a list");
      if (raw.length > MAX_DOMAINS) fail(400, `at most ${MAX_DOMAINS} domains`);
      const domains = [
        ...new Set(
          raw.map(
            (d) =>
              (typeof d === "string" ? normalizeDomain(d) : undefined) ??
              fail(400, `not a domain: ${String(d)}`),
          ),
        ),
      ];
      if (join === "domains" && domains.length === 0)
        fail(422, "list at least one domain, or choose another policy");
      const verifiedEmail =
        v.verifiedEmail === undefined
          ? undefined
          : typeof v.verifiedEmail === "boolean"
            ? v.verifiedEmail
            : fail(400, "verifiedEmail must be true or false");
      return json(
        await registryWrite(env, (g) =>
          g.setSigninPolicy({
            join,
            domains,
            ...(verifiedEmail !== undefined ? { verifiedEmail } : {}),
          }),
        ),
      );
    }
    if (parts[2] === "invites" && parts.length === 3 && m === "POST") {
      const v = await body(req);
      const email =
        normalizeEmail(str(v.email, "email", 254)) ??
        fail(400, "not an email address");
      // A restore (scripts/backup.ts) also gives who invited, when, and who used it.
      const time = (x: unknown, what: string) =>
        x === undefined || x === null
          ? undefined
          : Number.isSafeInteger(x) && (x as number) >= 0
            ? (x as number)
            : fail(400, `${what} must be milliseconds since 1970`);
      const invitedBy =
        v.invitedBy === undefined ? by : str(v.invitedBy, "invitedBy", 100);
      const usedBy =
        v.usedBy === undefined || v.usedBy === null
          ? null
          : str(v.usedBy, "usedBy", 100);
      const createdAt = time(v.createdAt, "createdAt");
      const r = await registry(env).signinInvite({
        email: email,
        invitedBy,
        ...(createdAt !== undefined ? { createdAt } : {}),
        usedBy,
        usedAt:
          usedBy !== null && usedBy !== ""
            ? (time(v.usedAt, "usedAt") ?? null)
            : null,
      });
      if (r === "full")
        fail(422, "the invite list is full: remove used or old invites first");
      return json({ email, invitedBy }, r === "ok" ? 201 : 200);
    }
    if (parts[2] === "links" && parts.length === 3 && m === "POST") {
      const v = await body(req);
      const login = str(v.login, "login", 100);
      const hours =
        v.hours === undefined
          ? LINK_HOURS
          : Number.isInteger(v.hours) &&
              (v.hours as number) >= 1 &&
              (v.hours as number) <= MAX_LINK_HOURS
            ? (v.hours as number)
            : fail(
                400,
                `hours must be a whole number from 1 to ${MAX_LINK_HOURS}`,
              );
      // The code is the link's only secret: shown once, kept as its hash.
      const code = randomToken();
      const l = await registry(env).signinIssueLink({
        hash: await sha256b64url(code),
        login,
        createdBy: by,
        expiresAt: Date.now() + hours * 3600_000,
      });
      if (l === "missing")
        return fail(404, `no person signs in here as ${login}`);
      const origin = publicOrigin(env, url ?? new URL(req.url));
      return json(
        {
          login: l.login,
          url: `${origin}/signin/link?code=${code}`,
          expiresAt: new Date(l.expiresAt).toISOString(),
        },
        201,
      );
    }
    if (
      parts[2] === "links" &&
      parts[3] !== undefined &&
      parts.length === 4 &&
      m === "DELETE"
    ) {
      if (!(await registry(env).signinRevokeLink(parts[3])))
        fail(404, "no sign-in link for that login");
      return new Response(null, { status: 204 });
    }
    if (
      parts[2] === "invites" &&
      parts[3] !== undefined &&
      parts.length === 4 &&
      m === "DELETE"
    ) {
      const email = normalizeEmail(parts[3]) ?? fail(404, "no such invite");
      if (!(await registry(env).signinUninvite({ email: email })))
        fail(404, "no such invite");
      return new Response(null, { status: 204 });
    }
    return null;
  }
  return null;
}
