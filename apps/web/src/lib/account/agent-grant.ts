// What an agent may do at most, its grant, as its page shows and sets it: auth's GET and PUT /grant
// at the agent's Account, on the viewer's seal, which decides who may (its person, an owner of its
// organization; its chain and an administrator only read it).
//
// auth knows a grant's repositories by id alone, and one can name a repository the viewer doesn't
// read: those are only counted here, never named, and kept on save unless the viewer says to drop
// them. So is a permission this page doesn't know.
//
// Bounds, in subrequests: readGrant 5 (the directory 1, the grant 1, the names 1, the viewer's
// organizations 2, only for an organization's agent); saveGrant 5 (the directory 1, the grant 1,
// which of its repositories the viewer reads 1, the named ones 1, the write 1).
import type * as Agents from "@githost/auth/agents";
import * as AgentsClient from "@githost/auth/agents-client";
import type { DirectoryAgent } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as ReadsClient from "@githost/repo/reads";
import { withGrant } from "@githost/rest/limits";
import { parsePaths, parsePatterns } from "../access";
import type { Services } from "../services/request";
import {
  TOKEN_PERMISSIONS,
  type Access,
  type TokenPermission,
} from "../tokens";
import { myOrgs } from "./orgs";
import { agentNamed } from "./sessions";

/**
 * What a grant can carry, in the order the form shows it: a token's permissions, and making and
 * starting agents, which is had or not (auth takes only `write`).
 */
export const GRANT_PERMISSIONS: readonly {
  readonly key: GrantPermission;
  readonly label: string;
  readonly hint: string;
  readonly writeOnly?: true;
}[] = [
  ...TOKEN_PERMISSIONS,
  {
    key: "agents",
    label: "Agents",
    hint: "make agents, and start the ones it has",
    writeOnly: true,
  },
];
export type GrantPermission = TokenPermission | "agents";

/** A grant as the page shows it. */
export interface ShownGrant {
  readonly permissions: Partial<Record<GrantPermission, Access>>;
  /** Permissions it holds that the form has no row for, as auth names them. */
  readonly others: readonly string[];
  /** "all", or the `owner/name`s the viewer reads. */
  readonly repositories: "all" | readonly string[];
  /** Repositories it names that the viewer can't see, or that are gone. */
  readonly hidden: number;
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  readonly expiresAt: number | null;
}

export interface GrantRead {
  readonly agent: DirectoryAgent;
  readonly version: number;
  /** Null: no limit beyond its roles. */
  readonly grant: ShownGrant | null;
  /** Whether the viewer may set it, as auth will judge again: its person, or its organization's owner. */
  readonly mayEdit: boolean;
}

/** The form as it was sent. */
export interface GrantForm {
  readonly version: number;
  /** False: no limit beyond its roles. */
  readonly limited: boolean;
  readonly permissions: Partial<Record<GrantPermission, Access>>;
  readonly scope: "all" | "selected";
  readonly repositories: string;
  /** Keep the repositories it names that the viewer can't see. */
  readonly keepHidden: boolean;
  readonly patterns: string;
  readonly paths: string;
  /** "keep" (the end it has), "never", or days from now. */
  readonly expires: string;
}

/** When a grant may end, in days from now. */
export const GRANT_DAYS = [7, 30, 90, 365] as const;

const KNOWN = new Set<string>(GRANT_PERMISSIONS.map((p) => p.key));

const access = async (s: Services, on: string | null) => ({
  AccountDomain: (await s.env()).AccountDomain,
  token: on ?? undefined,
});

const grantAt = (s: Services, accountId: number): Promise<Agents.GrantView> =>
  s.withSeal(async (on) => {
    s.budget.spend("auth agent grant");
    return AgentsClient.getGrant(await access(s, on), { accountId });
  });

/** Which of these the viewer reads, by name or id: one call, none when nothing's asked. */
async function readable(
  s: Services,
  asked: ReadsClient.ReadableBody,
): Promise<ReadsClient.ReadableAnswer> {
  if (asked.names.length === 0 && (asked.ids ?? []).length === 0)
    return { found: [] };
  return s.withSeal(async (on) => {
    s.budget.spend("repo reads readable");
    const { reads } = await s.rest(on);
    return ReadsClient.readable(reads, asked);
  });
}

/** The ids a grant names; none for every repository, or for no grant. */
const idsOf = (g: Agents.Grant | null): readonly number[] =>
  g === null || g.repos === "all" ? [] : g.repos;

/** Agent `login`'s grant for its page; auth's refusal of the viewer throws (HttpError). */
export async function readGrant(
  s: Services,
  login: string,
): Promise<GrantRead> {
  const agent = await agentNamed(s, login);
  const inOrg = agent.ownerType === "Organization";
  const [view, orgs] = await Promise.all([
    grantAt(s, agent.id),
    inOrg ? myOrgs(s) : Promise.resolve([]),
  ]);
  const g = view.grant;
  const ids = idsOf(g);
  const { found } = await readable(s, { names: [], ids: [...ids] });
  const mayEdit =
    agent.retiredAt === undefined &&
    (inOrg
      ? orgs.some((o) => o.id === agent.ownerId && o.role === "owner")
      : s.viewerId === agent.ownerId);
  if (g === null) return { agent, version: view.version, grant: null, mayEdit };
  const permissions: Partial<Record<GrantPermission, Access>> = {};
  for (const p of GRANT_PERMISSIONS) {
    const v = g.scopes[p.key];
    if (v !== undefined) permissions[p.key] = v;
  }
  return {
    agent,
    version: view.version,
    mayEdit,
    grant: {
      permissions,
      others: Object.keys(g.scopes).filter((k) => !KNOWN.has(k)),
      repositories: g.repos === "all" ? "all" : found.map((f) => f.asked),
      hidden: ids.length - found.length,
      refs: g.refs,
      paths: g.paths,
      expiresAt: g.expiresAt,
    },
  };
}

/** The form's fields, with what it doesn't say left as a form with nothing chosen. */
export function grantForm(form: FormData): GrantForm {
  const text = (k: string) => {
    const v = form.get(k);
    return typeof v === "string" ? v : "";
  };
  const permissions: Partial<Record<GrantPermission, Access>> = {};
  for (const p of GRANT_PERMISSIONS) {
    const v = text(`perm-${p.key}`);
    if (v === "write" || (v === "read" && p.writeOnly !== true))
      permissions[p.key] = v;
  }
  return {
    version: Number(text("version")),
    limited: text("limit") !== "none",
    permissions,
    scope: text("repositories") === "all" ? "all" : "selected",
    repositories: text("repos"),
    keepHidden: text("keep-hidden") === "1",
    patterns: text("patterns"),
    paths: text("paths"),
    expires: text("expires"),
  };
}

/** When the form says the grant ends, given the end it has now; or why that can't be. */
function endOf(
  expires: string,
  held: number | null,
  now: number,
): { at: number | null } | { formError: string } {
  if (expires === "never") return { at: null };
  const days = GRANT_DAYS.find((d) => String(d) === expires);
  if (days !== undefined) return { at: now + days * 86_400_000 };
  if (held !== null && held <= now)
    return { formError: "It has ended. Choose when it ends next." };
  return { at: held };
}

/** What saving did: it's in force; or it's kept and the agent waits until its home has it. */
export type Saved = "saved" | "paused" | { readonly formError: string };

const changed = (why: string) =>
  `${why} What it may do now is shown here: make your change again`;

/**
 * Set agent `login`'s grant from the form, on the version it was read at. What the viewer can fix
 * comes back as the form's error; anything else auth or repo refuses throws (HttpError).
 */
export async function saveGrant(
  s: Services,
  login: string,
  form: GrantForm,
  now: number = Date.now(),
): Promise<Saved> {
  const agent = await agentNamed(s, login);
  const held = await grantAt(s, agent.id);
  if (held.version !== form.version)
    return { formError: changed("Someone changed this while you were on it.") };
  const set = (grant: Agents.Grant | null) =>
    s.withSeal(async (on) => {
      s.budget.spend("auth set agent grant");
      return AgentsClient.setGrant(
        await access(s, on),
        { accountId: agent.id },
        { grant, version: form.version },
      );
    });
  const names = [
    ...new Map(
      form.repositories
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((n) => [n.toLowerCase(), n]),
    ).values(),
  ];
  try {
    if (!form.limited) {
      await set(null);
      return "saved";
    }
    const bad = names.find((n) => !/^[^/]+\/[^/]+$/.test(n));
    if (form.scope === "selected" && bad !== undefined)
      return {
        formError: `${bad} isn't a repository: write each as owner/name.`,
      };
    if (names.length > ReadsClient.MAX_READABLE)
      return {
        formError: `List at most ${String(ReadsClient.MAX_READABLE)} repositories, or choose all of them.`,
      };
    const end = endOf(form.expires, held.grant?.expiresAt ?? null, now);
    if ("formError" in end) return end;
    // What the form can't show: kept as it was, unless the viewer dropped it.
    const ids = idsOf(held.grant);
    const seen =
      form.scope === "selected" && form.keepHidden
        ? (await readable(s, { names: [], ids: [...ids] })).found
        : null;
    const hidden =
      seen === null
        ? []
        : ids.filter((id) => !seen.some((f) => f.repo.repoId === id));
    if (form.scope === "selected" && names.length + hidden.length === 0)
      return {
        formError: "List the repositories it may reach, as owner/name.",
      };
    const others = Object.fromEntries(
      Object.entries(held.grant?.scopes ?? {}).filter(([k]) => !KNOWN.has(k)),
    );
    const permissions = { ...others, ...form.permissions };
    if (Object.keys(permissions).length === 0)
      return { formError: "Choose at least one permission." };
    await withGrant(
      {
        permissions,
        repositories: form.scope === "all" ? "all" : names,
        refs: parsePatterns(form.patterns),
        paths: parsePaths(form.paths),
        expiresAt: end.at,
        budget: null,
      },
      (asked) => readable(s, { names: asked }),
      ({ grant }) =>
        set(
          grant === null || grant.repos === "all"
            ? grant
            : { ...grant, repos: [...new Set([...grant.repos, ...hidden])] },
        ),
    );
    return "saved";
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    // Kept by auth, and retried there until the agent's home has it: not a failure to save.
    if (e.type === "grant-undelivered") return "paused";
    if (e.type === "grant-changed")
      return { formError: changed(`${e.message}.`) };
    if (e.status === 422 || e.type === "retired")
      return {
        formError: `${e.message.replace(/\brepos: \d+\b/g, "a repository you can't see")}.`,
      };
    throw e;
  }
}
