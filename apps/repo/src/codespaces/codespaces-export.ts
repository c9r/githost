// A repository's codespace secrets in its export and restore: each out with its box still sealed to the engine,
// and back into the repository restored from that export. Nothing here opens a box. Only Repo's export and restore
// reach this (its `keys-export` and `keys-restore` claims, for the administrator; export/export-keys.ts), and only
// at a repository's level: a person's and an organization's secrets are in no backup, since an account is restored
// by its login alone, and a person's model login must never reach whoever holds that login next.
//
// A box opens only for the repository it was first set in: the one the restore's manifest names (`source`), or,
// for a secret that was itself restored and not set again, the one its row says. The rows are trusted for that as
// for where a held-back secret may go: only a site administrator's restore brings them (export/export-keys.ts).
import { HttpError } from "@githost/lib/http-error";
import * as Codespaces from "./codespaces.ts";
import type { Context } from "./codespaces-ops.ts";
import * as CodespacesSql from "./codespaces-sql.ts";

/** GET /codespaces/export: a page by name, its boxes as sealed. `after`: the last page's `next`. */
function exportSecrets(
  context: Context,
  after: string,
): Codespaces.ExportedSecrets<number> {
  const rows = CodespacesSql.selectExported(
    context.sql,
    after,
    Codespaces.EXPORT_PAGE,
  );
  return {
    rows,
    next:
      rows.length < Codespaces.EXPORT_PAGE ? null : (rows.at(-1)?.name ?? null),
  };
}

/**
 * POST /codespaces/restore: a page of the secrets of repository `source`'s export. 409 `secrets-here` when this
 * repository has one of those names of its own; one restored before, from a restore retried, is replaced.
 */
function restoreSecrets(
  context: Context,
  body: Codespaces.RestoreSecretsBody,
): Codespaces.RestoredSecrets {
  const { sql } = context;
  const source = Codespaces.scopeName({
    kind: "repository",
    repoId: body.source,
  });
  return context.storage.transactionSync(() => {
    for (const s of body.secrets) {
      const had = CodespacesSql.selectSealedAs(sql, s.name);
      if (had === null)
        throw new HttpError({
          status: 409,
          type: "secrets-here",
          message:
            "This repository already has its own " +
            s.name +
            ": a restore never replaces a secret set here",
        });
      if (
        had === undefined &&
        CodespacesSql.countSecrets(sql) >= Codespaces.MAX_SECRETS
      )
        throw new HttpError({
          status: 422,
          type: "validation",
          message:
            "at most " +
            String(Codespaces.MAX_SECRETS) +
            " secrets at one level",
        });
      CodespacesSql.putRestored(sql, s, s.sealedAs ?? source);
    }
    return { restored: body.secrets.length };
  });
}

export { exportSecrets, restoreSecrets };
