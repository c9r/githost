// The provenance aspect's session URLs (docs/api/record.md "Provenance"): the one rule for which
// URLs githost accepts as an agent session, ported from the gateway's. The engine has the same rule
// (crates/engine/src/session.rs); all run tests/vectors/session-urls.json. githost never fetches a
// session URL: it stores and shows it, so the rule keeps credentials and secret-looking values out
// of logs and every reader's view.

/** An agent's page: `/agents/<owner>/<name>` (web's route), each segment encoded. */
export const agentPage = (login: string): string =>
  "/agents/" + login.split("/").map(encodeURIComponent).join("/");

/** A githost session's own URL: its run page, where its transcript is. */
export const githostSessionUrl = (
  origin: string,
  agent: string,
  session: string,
): string =>
  `${origin}${agentPage(agent)}/sessions/${encodeURIComponent(session)}`;

/** Longest session URL accepted, in bytes (the input and its normalized form). */
export const MAX_SESSION_URL = 2048;
/** Most distinct sessions a push reports, a squash appends or a pull keeps. */
export const MAX_SESSIONS = 20;

export type SessionRefusal =
  | "length"
  | "whitespace"
  | "parse"
  | "scheme"
  | "credentials"
  | "secret-key"
  | "secret-value";

/** Control characters and whitespace (session.rs bad_char). */
const BAD = /[\p{Cc}\s﻿]/u;
/** Parameter names (lowercased, `-`/`_` removed) that carry secrets, also as a suffix. */
const SECRET_KEYS = [
  "token",
  "key",
  "secret",
  "sig",
  "signature",
  "password",
  "passwd",
  "auth",
  "accesstoken",
  "credential",
  "credentials",
];
const bytes = (s: string) => new TextEncoder().encode(s).length;

/** The normalized URL, or why it's refused. */
export function validateSession(
  input: string,
): { ok: true; href: string } | { ok: false; reason: SessionRefusal } {
  const no = (reason: SessionRefusal) => ({ ok: false as const, reason });
  if (bytes(input) > MAX_SESSION_URL) return no("length");
  if (BAD.test(input)) return no("whitespace");
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    return no("parse");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return no("scheme");
  if (u.username !== "" || u.password !== "") return no("credentials");
  if (u.hostname === "") return no("parse");
  for (const part of [u.search.slice(1), u.hash.slice(1)]) {
    if (part === "") continue;
    const why = secretIn(part);
    if (why !== undefined) return no(why);
  }
  if (bytes(u.href) > MAX_SESSION_URL) return no("length");
  return { ok: true, href: u.href };
}

function secretIn(part: string): SessionRefusal | undefined {
  if (!part.includes("="))
    return secretValue([...new URLSearchParams(`=${part}`).values()].join(""))
      ? "secret-value"
      : undefined;
  for (const [k, v] of new URLSearchParams(part)) {
    const key = k.replace(/[-_]/g, "").toLowerCase();
    if (key !== "" && SECRET_KEYS.some((s) => key.endsWith(s)))
      return "secret-key";
    if (secretValue(v)) return "secret-value";
  }
  return undefined;
}

/** ≥32 chars of [A-Za-z0-9+/=_.-] with 3 of lower/upper/digit/symbol, or ≥40 hex; not a UUID. */
function secretValue(v: string): boolean {
  if (v.length >= 40 && /^[0-9a-fA-F]+$/.test(v)) return true;
  if (v.length < 32 || !/^[A-Za-z0-9+/=_.-]+$/.test(v)) return false;
  if (
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
      v,
    )
  )
    return false;
  return (
    [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(v))
      .length >= 3
  );
}

/** A refusal in words, for `remote:` lines and API errors. */
export function sessionError(reason: SessionRefusal): string {
  switch (reason) {
    case "length":
      return `session URL longer than ${MAX_SESSION_URL} bytes`;
    case "whitespace":
      return "session URL has whitespace or control characters";
    case "parse":
      return "session URL is not an absolute URL";
    case "scheme":
      return "session URL must be http or https";
    case "credentials":
      return "session URL carries credentials (user or password); remove them";
    case "secret-key":
      return "session URL has a secret-looking parameter (token, key, signature, password…); every reader of the repository sees session URLs";
    case "secret-value":
      return "session URL has a secret-looking value (a long random string); every reader of the repository sees session URLs";
  }
}

/**
 * The session a write records (the ref log, refs.pushed): the one the caller named (a push's
 * validated `-o session=`), else, when it acts in a githost session, that session's own page. Null
 * when neither.
 */
export function recordedSession(
  origin: string,
  named: string | null,
  login: string | null,
  session: string | null,
): string | null {
  if (named !== null) return named;
  if (session === null || login === null || origin === "") return null;
  return githostSessionUrl(origin, login, session);
}
