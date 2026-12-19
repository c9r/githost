// A repository's keys in its export and restore (program#364): the keys object's part (keys/keys-export.ts),
// with accounts named by login on the way out and found by login on the way in, since ids aren't the same
// on the instance a backup is restored onto. Each route is the export's or restore's administrator's
// (export-ops.ts admin), at one directory read and one call to the keys object.
//
// - `GET /export/:id/keys/:part?after=` (part: keys, users, used) → Keys.ExportedKeys or Keys.ExportedPage,
//   and `secrets`, its Codespaces secrets, → Codespaces.ExportedSecrets (codespaces-export.ts), all by login. Live, as who has access is (api's grantsPage): the keys aren't in the snapshot.
// - `POST /export-restore/:id/keys/:part` {rows} → {restored, skipped, dropped}: into this repository,
//   before the restore's commit.
//
// What a restore may do with a saved key's box is decided here, not by the rows sent: each restored key is sealed_as
// `r<source>.<number>`, where `source` is the repository the restore's own manifest names. And keys come
// back only into a repository restored under the same owner as the one exported (by login), so a restore
// gives an administrator the repository back as it was, never its keys in another account's hands. A giving
// names its agent by login, and one this instance has no agent of that login for is dropped and listed:
// it's never given to anyone the restore picks.
import * as Audit from "@githost/lib/audit";
import { isAgentId } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import { openedOf } from "../issues/issues-http.ts";
import * as Keys from "../keys/keys.ts";
import * as KeysClient from "../keys/keys-client.ts";
import { mintRepoSeal } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import type { Json } from "../tenant/tenant-parse.ts";
import type * as Codespaces from "../codespaces/codespaces.ts";
import * as CodespacesClient from "../codespaces/codespaces-client.ts";
import * as ExportOps from "./export-ops.ts";
import * as ExportSql from "./export-sql.ts";
import { GHOST_ID } from "./restore-remap.ts";
import * as RestoreSql from "./restore-sql.ts";

type Part = "keys" | "users" | "used" | "secrets";
type Login = string | null;

const PARTS: readonly Part[] = ["keys", "users", "used", "secrets"];

const isPart = (part: string): part is Part => PARTS.some((p) => p === part);

const notFound = (message: string): never => {
  throw new HttpError({ status: 404, type: "not-found", message });
};

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

/** The keys object, on a claim of `purpose` for the administrator. */
async function keysFor(
  access: Repo.ContextAccess,
  purpose: "keys-export" | "keys-restore",
): Promise<{ keys: KeysClient.Access; by: number }> {
  const subject = await ExportOps.admin(access);
  if (subject.accountId === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message:
        "A repository's keys are exported and restored by someone with an account",
    });
  const { env } = access.context;
  return {
    by: subject.accountId,
    keys: {
      KeysDomain: env.KeysDomain,
      token: await mintRepoSeal(env.SERVICE_KEYS, {
        sub: { kind: "service", purpose, for: subject.accountId },
        rid: crypto.randomUUID(),
      }),
    },
  };
}

/** GET /export/:id/keys/:part: a part of the keys, by login. */
async function exportPart(
  access: Repo.ContextAccess,
  id: string,
  part: string,
  after: string | null,
): Promise<
  | Keys.ExportedKeys<Login>
  | Keys.ExportedPage<Keys.ExportedUser<Login> | Keys.ExportedUse<Login>>
  | Codespaces.ExportedSecrets<Login>
> {
  if (!isPart(part))
    return notFound("no such part of the keys: keys, users, used or secrets");
  const { keys } = await keysFor(access, "keys-export");
  const { context } = access;
  if (ExportSql.select(context.sql, id) === undefined)
    return notFound("no such export: it may have expired");
  ExportOps.hold(context, id);
  const home = { repoId: context.entity.repoId };
  const named = async (ids: readonly number[]) => {
    const logins =
      ids.length === 0
        ? new Map<number, string>()
        : await context.ports.directory.logins([...new Set(ids)]);
    return (id: number): Login => logins.get(id) ?? null;
  };
  if (part === "keys") {
    const all = await KeysClient.exportKeys(keys, home);
    const login = await named(
      all.keys.flatMap((k) => [
        k.savedBy,
        k.changedBy,
        ...(k.workflows === null ? [] : [k.workflows.givenBy]),
      ]),
    );
    return {
      keys: all.keys.map((k) => ({
        ...k,
        savedBy: login(k.savedBy),
        changedBy: login(k.changedBy),
        workflows:
          k.workflows === null
            ? null
            : { ...k.workflows, givenBy: login(k.workflows.givenBy) },
      })),
    };
  }
  if (part === "secrets") {
    const page = await CodespacesClient.exportSecrets(
      keys,
      { kind: "repository", repoId: home.repoId },
      after,
    );
    const login = await named(page.rows.map((s) => s.updatedBy));
    return {
      rows: page.rows.map((s) => ({ ...s, updatedBy: login(s.updatedBy) })),
      next: page.next,
    };
  }
  if (part === "users") {
    const page = await KeysClient.exportUsers(keys, home, after);
    const login = await named(
      page.rows.flatMap((u) => [
        u.agent,
        u.owner,
        u.givenBy,
        ...(u.from === null ? [] : [u.from]),
      ]),
    );
    return {
      rows: page.rows.map((u) => ({
        ...u,
        agent: login(u.agent),
        from: u.from === null ? null : login(u.from),
        owner: login(u.owner),
        givenBy: login(u.givenBy),
      })),
      next: page.next,
    };
  }
  const page = await KeysClient.exportUsed(keys, home, after);
  const login = await named(
    page.rows.flatMap((u) => (u.by.kind === "agent" ? [u.by.id] : [])),
  );
  const rows: Keys.ExportedUse<Login>[] = page.rows.map((u) => ({
    ...u,
    by:
      u.by.kind === "agent"
        ? { kind: "agent", id: login(u.by.id) }
        : { kind: "job", id: u.by.id },
  }));
  return { rows, next: page.next };
}

/** What a restore's page of keys came to: `dropped`, the agents this instance has no one of that login for. */
interface Restored extends Keys.RestoredAnswer {
  readonly dropped: readonly string[];
}

const loginOf = (v: unknown, field: string): Login =>
  v === null || v === undefined
    ? null
    : typeof v === "string" && v.length > 0 && v.length <= 256
      ? v
      : contract(field + " must be a login, or null");

const isJson = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const rowsOf = (body: Json): readonly Json[] => {
  const { rows } = body;
  if (
    !Array.isArray(rows) ||
    rows.length > Keys.EXPORT_PAGE ||
    !rows.every(isJson)
  )
    return contract(
      "rows must be a list of at most " + String(Keys.EXPORT_PAGE) + " objects",
    );
  return rows;
};

/**
 * POST /export-restore/:id/keys/:part: a page of an export's keys into this repository, its logins
 * found here. 409 `keys-elsewhere` when this repository's owner isn't the one the export's was.
 */
async function restorePart(
  access: Repo.ContextAccess,
  id: string,
  part: string,
  body: Json,
): Promise<Restored> {
  if (!isPart(part))
    return notFound("no such part of the keys: keys, users, used or secrets");
  const { keys, by } = await keysFor(access, "keys-restore");
  // Where a Codespaces secret may go, and which repository it was set in, come back as the export's file says: so
  // the file is the operator's own. A repository's administrator sets them again, each with its value.
  if (part === "secrets" && !ExportOps.isOperators(access))
    throw new HttpError({
      status: 403,
      type: "operators-restore",
      message:
        "A repository's Codespaces secrets come back only in a site administrator's restore: set them again here",
    });
  const { context } = access;
  const restore = RestoreSql.select(context.sql, id);
  if (restore === undefined)
    return notFound(
      "no such restore: it may have been committed, dropped or expired",
    );
  const source = restore.manifest.repo;
  const sourceOwner = source.full_name.split("/")[0] ?? "";
  const rows = rowsOf(body);

  // Every login the page names, and the source's owner, in one read.
  const asked = new Set<string>([sourceOwner.toLowerCase()]);
  const note = (v: unknown, field: string): Login => {
    const login = loginOf(v, field);
    if (login !== null) asked.add(login.toLowerCase());
    return login;
  };
  const read = rows.map((r, i) => {
    const at = "rows[" + String(i) + "]";
    const w = r.workflows;
    const u = r.by;
    return {
      row: r,
      savedBy: note(r.savedBy, at + ".savedBy"),
      changedBy: note(r.changedBy, at + ".changedBy"),
      updatedBy:
        part === "secrets" ? note(r.updatedBy, at + ".updatedBy") : null,
      workflowsBy: isJson(w)
        ? note(w.givenBy, at + ".workflows.givenBy")
        : null,
      agent: part === "users" ? note(r.agent, at + ".agent") : null,
      from: part === "users" ? note(r.from, at + ".from") : null,
      owner: part === "users" ? note(r.owner, at + ".owner") : null,
      givenBy: part === "users" ? note(r.givenBy, at + ".givenBy") : null,
      usedBy:
        part === "used" && isJson(u) && u.kind === "agent"
          ? note(u.id, at + ".by.id")
          : null,
    };
  });
  const ids = await context.ports.directory.ids([...asked]);
  const idOf = (login: Login): number | undefined =>
    login === null ? undefined : ids.get(login.toLowerCase());
  if (idOf(sourceOwner) !== context.entity.ownerId)
    throw new HttpError({
      status: 409,
      type: "keys-elsewhere",
      message:
        "A repository's keys come back only into it restored under its own owner, " +
        sourceOwner +
        ": restore it there, or save the keys again",
    });
  const who = (login: Login): number => idOf(login) ?? GHOST_ID;
  /** An agent's login is `owner/name`; one this instance has is an agent's id too. */
  const savedByAgent = (login: Login): boolean => {
    if (login === null) return false;
    const id = idOf(login);
    return login.includes("/") || (id !== undefined && isAgentId(id));
  };
  const home = { repoId: context.entity.repoId };
  if (part === "secrets")
    return {
      ...(await CodespacesClient.restoreSecrets(
        keys,
        { kind: "repository", repoId: home.repoId },
        {
          source: source.id,
          secrets: read.map((r) => ({
            ...r.row,
            updatedBy: idOf(r.updatedBy) ?? 0,
          })),
        },
      )),
      skipped: 0,
      dropped: [],
    };
  const write: Keys.Write = {
    tenantId: context.entity.tenantId,
    generation: context.entity.generation,
    actor: Audit.actorOf(openedOf(access)),
  };
  if (write.actor.by?.id !== by)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "A restore's keys are written as the administrator restoring",
    });
  const dropped = new Set<string>();
  if (part === "keys") {
    const kept = read.filter((r) => !savedByAgent(r.savedBy));
    const answer = await KeysClient.restoreKeys(keys, home, {
      ...write,
      source: source.id,
      // A key an agent saved comes back only when its saver saves it again (keys-export.ts). Known here by
      // its saver, whatever the export's `byAgent` says, so an edited export can't make it a person's.
      keys: kept.map((r) => ({
        ...r.row,
        savedBy: who(r.savedBy),
        changedBy: who(r.changedBy),
        workflows: isJson(r.row.workflows)
          ? { ...r.row.workflows, givenBy: who(r.workflowsBy) }
          : r.row.workflows,
      })),
    });
    return {
      ...answer,
      skipped: answer.skipped + (read.length - kept.length),
      dropped: [],
    };
  }
  if (part === "users") {
    const users = read.flatMap((r) => {
      const agent = idOf(r.agent);
      const owner = idOf(r.owner);
      const from = r.from === null ? null : idOf(r.from);
      if (agent === undefined || owner === undefined || from === undefined) {
        dropped.add(r.agent ?? "(an agent with no login)");
        return [];
      }
      return [{ ...r.row, agent, owner, from, givenBy: who(r.givenBy) }];
    });
    const answer = await KeysClient.restoreUsers(keys, home, {
      ...write,
      users,
    });
    return {
      restored: answer.restored,
      skipped: answer.skipped + (rows.length - users.length),
      dropped: [...dropped],
    };
  }
  const used = read.flatMap((r) => {
    if (r.usedBy === null) return [r.row];
    const agent = idOf(r.usedBy);
    if (agent === undefined) {
      dropped.add(r.usedBy);
      return [];
    }
    return [{ ...r.row, by: { kind: "agent", id: agent } }];
  });
  const answer = await KeysClient.restoreUsed(keys, home, { used });
  return {
    restored: answer.restored,
    skipped: answer.skipped + (rows.length - used.length),
    dropped: [...dropped],
  };
}

export type { Restored };
export { exportPart, restorePart };
