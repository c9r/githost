// Fine-grained tokens as the tokens page shows them: the permissions a token can carry, a token's
// row, and its permissions in words. auth's calls are lib/account/tokens.ts.

/** The permissions a token can carry, in the order the form shows them. */
export const TOKEN_PERMISSIONS = [
  { key: "contents", label: "Contents", hint: "clone, fetch, push" },
  {
    key: "workflows",
    label: "Workflows",
    hint: "change workflows and hooks (write)",
  },
  { key: "pull_requests", label: "Pull requests", hint: "open, review, merge" },
  { key: "issues", label: "Issues", hint: "open, comment, triage" },
  { key: "checks", label: "Checks", hint: "report check runs" },
  { key: "actions", label: "Actions", hint: "re-run and cancel workflow runs" },
  {
    key: "deployments",
    label: "Deployments",
    hint: "record deployments and their statuses",
  },
  { key: "secrets", label: "Secrets", hint: "set and delete Actions secrets" },
  {
    key: "variables",
    label: "Variables",
    hint: "read and change Actions variables",
  },
  {
    key: "repository_hooks",
    label: "Webhooks",
    hint: "manage repository webhooks",
  },
  { key: "administration", label: "Administration", hint: "settings, delete" },
  { key: "metadata", label: "Metadata", hint: "read repository metadata" },
  {
    key: "organization_projects",
    label: "Projects (organization)",
    hint: "read the organization's Projects; write also makes and edits them",
  },
] as const;
export type TokenPermission = (typeof TOKEN_PERMISSIONS)[number]["key"];
export type Access = "read" | "write";

export interface Token {
  id: string;
  name: string;
  fullAccess: boolean;
  /** A backup job's token (program#375): reads the instance's export, and nothing else. */
  instanceExport: boolean;
  permissions: Partial<Record<TokenPermission, Access>>;
  /** "all", or the `owner/name`s the directory names. */
  repositories: "all" | string[];
  /** Repositories it names that the directory no longer does: deleted ones. */
  deleted: number;
  /** Repositories past what one read names, counted only. */
  unread: number;
  refs: string[] | null;
  /** The organization whose agents it manages ("agents: write"), by login; null: none. */
  agentsOrg: string | null;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  createdAt: number | null;
}
/** What a fine-grained token may do at `access`, by the form's labels: "Contents, Pull requests". */
export const permitted = (
  t: Pick<Token, "permissions">,
  access: Access,
): string =>
  TOKEN_PERMISSIONS.filter((p) => t.permissions[p.key] === access)
    .map((p) => p.label)
    .join(", ");

/** A fine-grained token in one line: "3 permissions in all repositories". */
export function reach(
  t: Pick<
    Token,
    "permissions" | "repositories" | "deleted" | "unread" | "agentsOrg"
  >,
): string {
  const may =
    TOKEN_PERMISSIONS.filter((p) => t.permissions[p.key] !== undefined).length +
    (t.agentsOrg === null ? 0 : 1);
  if (may === 0) return "No permissions";
  const where =
    t.repositories === "all"
      ? null
      : t.repositories.length + t.deleted + t.unread;
  return `${may === 1 ? "1 permission" : `${String(may)} permissions`} in ${where === null ? "all repositories" : where === 1 ? "1 repository" : `${String(where)} repositories`}`;
}

/** A token's last two weeks: its row warns, so whoever relies on it sees the date coming. */
export const EXPIRY_WARNING_MS = 14 * 86_400_000;

/** Whether a live token ends within EXPIRY_WARNING_MS of `now`. */
export const expiresSoon = (expiresAt: number | null, now: number): boolean =>
  expiresAt !== null && expiresAt > now && expiresAt - now <= EXPIRY_WARNING_MS;
