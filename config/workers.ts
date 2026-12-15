// githost's Workers, as data: the one hand-written list (program projects/platform/notebooks/
// system-design.md, "The Workers", and design/worker-config.md). Each Worker's cloudflare.config.ts
// builds its bindings from its entry here and its own resources.ts; `pnpm check:workers` builds
// every config and checks what they produced against this list; `pnpm selfhost` provisions and
// deploys from it, leaves first. A ninth Worker is one entry.
//
// Node loads this module directly (configs, selfhost, the check), so it holds data and types only.

/** A Worker, by the part it plays. Its deployed name is `githost-<role>`, or an instance's. */
export type Role =
  | "router"
  | "web"
  | "api"
  | "mcp"
  | "git"
  | "auth"
  | "repo"
  | "hooks"
  | "engine";

/** The modes a build takes: `cf build --mode local` (serve, tests) or `--mode production`. */
export type Mode = "local" | "production";

/** One call edge: this Worker binds `to`'s service, and the Durable Object classes it calls directly. */
export interface Edge {
  readonly to: Role;
  /**
   * The classes `to` defines that this Worker calls directly, each bound under its class name
   * (backend: `RepoDomain`). Empty for a service-only edge.
   */
  readonly classes: readonly string[];
  /** Bound in this mode only; absent, in both. */
  readonly mode?: Mode | undefined;
}

export interface WorkerSpec {
  readonly role: Role;
  /** The package, from the repository root. */
  readonly dir: string;
  /** The Durable Object classes this Worker defines: each has exactly one definer. */
  readonly defines: readonly string[];
  readonly binds: readonly Edge[];
}

/** repo's Domains, as the Workers that call them directly bind them. */
const REPO_DOMAINS = [
  "RepoDomain",
  "TenantDomain",
  "InboxDomain",
  "RunnerQueueDomain",
] as const;

const edge = (
  to: Role,
  classes: readonly string[] = [],
  mode?: Mode,
): Edge => ({ to, classes, mode });

/**
 * The DAG (system-design.md): router → {web, git}; {web, api, mcp, git} → {auth, repo};
 * auth → repo; repo → {hooks, engine}; hooks and engine → nothing in the platform. api and mcp
 * also bind web for the page cache's purge. Locally, acceptance:serve has one host and port, so
 * the router also binds api and mcp; in production they have their own hostnames.
 */
export const WORKERS: readonly WorkerSpec[] = [
  {
    role: "router",
    dir: "apps/router",
    defines: [],
    binds: [
      edge("web"),
      edge("git"),
      edge("api", [], "local"),
      edge("mcp", [], "local"),
    ],
  },
  {
    role: "web",
    dir: "apps/web",
    defines: [],
    binds: [edge("auth", ["AccountDomain"]), edge("repo", REPO_DOMAINS)],
  },
  {
    role: "api",
    dir: "apps/api",
    defines: [],
    binds: [
      edge("auth", ["AccountDomain"]),
      edge("repo", REPO_DOMAINS),
      edge("web"),
    ],
  },
  {
    role: "mcp",
    dir: "apps/mcp",
    defines: ["SessionDomain"],
    binds: [
      edge("auth", ["AccountDomain"]),
      edge("repo", REPO_DOMAINS),
      edge("web"),
    ],
  },
  {
    role: "git",
    dir: "apps/git",
    defines: [],
    // Basic credentials become a seal at auth (`/credentials/verify`); RepoService resolves
    // owner/repo and does the fetch and the push, so git holds no Durable Object binding.
    binds: [edge("auth"), edge("repo")],
  },
  {
    role: "auth",
    dir: "apps/auth",
    defines: ["AccountDomain"],
    binds: [edge("repo", REPO_DOMAINS)],
  },
  {
    role: "repo",
    dir: "apps/repo",
    defines: [...REPO_DOMAINS],
    binds: [edge("hooks"), edge("engine", ["EngineDomain", "RunnerDomain"])],
  },
  {
    // A repository's push hooks, in the Worker Loader's sandbox: a leaf holding nothing, so hook
    // code runs beside no key and no data (system-design.md). repo calls it for every ref update.
    role: "hooks",
    dir: "apps/hooks",
    defines: [],
    binds: [],
  },
  {
    role: "engine",
    dir: "apps/engine",
    defines: ["EngineDomain", "RunnerDomain"],
    binds: [],
  },
];

/** The spec for `role`. */
export function workerSpec(role: Role): WorkerSpec {
  const w = WORKERS.find((s) => s.role === role);
  if (w === undefined)
    throw new Error(`no Worker ${role} in config/workers.ts`);
  return w;
}

/** A Worker's service binding name: `RepoService` for repo. */
export function serviceBinding(role: Role): string {
  return `${role.charAt(0).toUpperCase()}${role.slice(1)}Service`;
}

/** The edges a build in `mode` has. */
export function edgesIn(spec: WorkerSpec, mode: Mode): readonly Edge[] {
  return spec.binds.filter((e) => e.mode === undefined || e.mode === mode);
}

/**
 * Who may send to each queue, and who consumes it: the queue binding is the authority (program
 * design/secrets.md: messages between Workers go unsigned), so the check holds every Worker's
 * built queue bindings to this. A queue's consumer declares it in its resources.ts.
 */
export const QUEUES: Readonly<
  Record<
    string,
    { readonly consumer: Role; readonly producers: readonly Role[] }
  >
> = {
  "githost-events": { consumer: "repo", producers: ["repo"] },
  "githost-index": { consumer: "repo", producers: ["repo"] },
  "githost-ci": { consumer: "repo", producers: ["repo"] },
  "githost-collab": { consumer: "repo", producers: ["repo"] },
  "githost-pushed": { consumer: "repo", producers: ["repo"] },
  "githost-notify": { consumer: "repo", producers: ["repo"] },
  "githost-notify-deliver": { consumer: "repo", producers: ["repo"] },
  "githost-hooks": { consumer: "repo", producers: ["repo"] },
  "githost-hook-deliveries": { consumer: "repo", producers: ["repo"] },
  "githost-search": { consumer: "repo", producers: ["repo"] },
  "githost-pack-jobs": { consumer: "repo", producers: ["engine"] },
  // A dead-letter queue: Cloudflare sends to it, no Worker does.
  "githost-dead": { consumer: "repo", producers: [] },
  // What repo tells Account (system-design.md: repo never calls auth).
  "githost-wake": { consumer: "auth", producers: ["repo"] },
  "githost-session-moved": { consumer: "auth", producers: ["repo"] },
};

/**
 * Workers whose package doesn't build through config/worker-config.ts yet, each with what moves it
 * there: the check reads them from the data alone, and the system serve leaves them out. The list
 * may only shrink.
 */
export const PENDING: ReadonlyMap<Role, string> = new Map([
  ["web", "the web port moves apps/web's Astro config onto workerConfig"],
]);
