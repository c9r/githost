// An administrator's instance-wide lists, from the directory D1's primary (scripts/backup.ts pages
// both; program tests/parity/engine.ts E-6..E-8, E-27):
// - `GET /api/admin/repos?limit=&after=`: every ready repository, `[{name, full_name, id,
//   createdAt}]`, by id;
// - `GET /api/admin/export/accounts?limit=&after=`: every person and organization, and every live
//   owned agent as "owner/name" with type "Bot", `[{name, id, type, revoked, createdAt}]`, by login.
// A full page links the next (`Link: <…>; rel="next"`), as main's did. Administrators only: a person
// on their own full credential (adminCaller) whom auth says is one (siteAdmin), so no token is ever
// an administrator here and main's narrowing of the list to a token's repositories (E-8) has
// nothing to narrow.
//
// Subrequests: the caller's (the limiter, auth's verify on a miss: ≤ 2), auth's site-admin (1),
// the page's D1 read (1).
import {
  exportAccounts,
  INSTANCE_REPOS_PAGE,
  instanceRepos,
  reads,
} from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import type { Bindings } from "../cloudflare.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";
import { recordBackupExport } from "./export-token.ts";
import { isExportCaller } from "./instance-export.ts";

/** A page's most, and what a missing or 0 `limit` asks for: main's PAGE. */
const PAGE = 500;

/** `?limit=`: missing or 0 asks for PAGE, past PAGE is PAGE, anything but a whole number is 400. */
function limitOf(url: URL): number {
  const raw = url.searchParams.get("limit");
  if (raw === null || raw === "") return PAGE;
  if (!/^\d+$/.test(raw))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "limit must be a whole number",
    });
  const n = Number(raw);
  return n === 0 ? PAGE : Math.min(n, PAGE);
}

/** A page as JSON, linking the next when there is one (`after` set to `next`). */
function pageOf(url: URL, items: readonly unknown[], next: string | undefined) {
  const res = Response.json(items);
  if (next !== undefined) {
    const u = new URL(url);
    u.searchParams.set("after", next);
    res.headers.set("link", `<${u.pathname}${u.search}>; rel="next"`);
  }
  return res;
}

/** The directory, read on its primary by the page functions. */
const directory = (env: Bindings) => reads(env.directory);

/**
 * @route GET /api/admin/repos
 */
async function getInstanceRepos(call: AdminCall): Promise<Response> {
  await siteAdmin(call);
  const url = new URL(call.request.url);
  const after = url.searchParams.get("after") ?? "";
  if (after !== "" && !/^\d+$/.test(after))
    throw new HttpError({
      status: 400,
      type: "contract",
      message: "after must be the id a page's link names",
    });
  const page = await instanceRepos(
    directory(call.env),
    after === "" ? 0 : Number(after),
    Math.min(limitOf(url), INSTANCE_REPOS_PAGE),
  );
  return pageOf(
    url,
    page.items.map((r) => ({
      name: r.fullName,
      full_name: r.fullName,
      id: r.id,
      createdAt: r.createdAt,
    })),
    page.next === undefined ? undefined : String(page.next),
  );
}

/**
 * @route GET /api/admin/export/accounts
 */
async function getAccountsExport(call: AdminCall): Promise<Response> {
  const { caller, req } = await siteAdmin(call);
  const url = new URL(call.request.url);
  // A backup token's export of the accounts (program#375), recorded once, at its first page (1).
  if (
    isExportCaller(caller) &&
    caller.token !== undefined &&
    (url.searchParams.get("after") ?? "") === ""
  )
    await recordBackupExport(
      call.env,
      { adminId: caller.principal.id, token: caller.token },
      { repository: null },
      req,
    );
  const page = await exportAccounts(
    directory(call.env),
    url.searchParams.get("after") ?? "",
    limitOf(url),
  );
  return pageOf(
    url,
    page.items.map((a) => ({
      name: a.login,
      id: a.id,
      type: a.type,
      revoked: a.revoked,
      createdAt: a.createdAt,
    })),
    page.next,
  );
}

export { getAccountsExport, getInstanceRepos, limitOf, pageOf };
