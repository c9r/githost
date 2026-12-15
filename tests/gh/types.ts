// What tests/gh/run.ts hands each group (cmd-<group>.ts), and the shapes it works in. Bodies read
// from gh or the API are `unknown` until a check names, in a local interface, the fields it reads.

/** A principal made through POST /acceptance/agents. */
export interface Agent {
  name: string;
  token: string;
  /**
   * Its login as the host names it (GraphQL's viewer): the name on main's gateway,
   * `acceptance-agents/<name>` on the split system, where an agent's login names its holder.
   */
  login: string;
}

/** One call gh made, from its GH_DEBUG=api trace. */
export interface GraphqlCall {
  kind: "graphql";
  url: string;
  name: string | null;
  query: string;
  variables: string;
}
export interface RestCall {
  kind: "rest";
  method: string;
  host: string;
  path: string;
  query: string;
}
export type GhCall = GraphqlCall | RestCall;

export interface GhResult {
  code: number;
  stdout: string;
  stderr: string;
  calls: GhCall[];
}

export interface GhOpts {
  cwd?: string;
  input?: string;
  /** False: a non-zero exit is the result, not a thrown error. */
  ok?: boolean;
}

/** A gh user: its own HOME, gh config, and a git credential for http://github.localhost. */
export interface GhUser {
  agent: Agent;
  home: string;
  env: Record<string, string>;
  gh: (args: string[], opts?: GhOpts) => Promise<GhResult>;
  git: (args: string[], cwd?: string) => string;
}

export interface GhCtx {
  /** This run's suffix: every repository's name, and every principal's. */
  R: string;
  BASE: string;
  /** True on the split system (`--system`), false on main's gateway. */
  SYSTEM: boolean;
  PORT: number;
  GH_VERSION: string;
  /** This run's scratch directory. */
  tmp: string;
  /** A call to the host as the administrator; the body is as `T` says. */
  admin: <T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ) => Promise<T>;
  /**
   * A call as the repository's administrator: the acceptance token on main's gateway, `agent` on
   * the split system, where it must be among the repository's `admins`.
   */
  repoAdmin: <T = unknown>(
    agent: Agent,
    method: string,
    path: string,
    body?: unknown,
  ) => Promise<T>;
  mkAgent: (name: string) => Promise<Agent>;
  ghUser: (agent: Agent) => GhUser;
  check: (name: string, fn: () => unknown) => Promise<void>;
  /** check(), unless `key` is pending: then it's reported as PENDING and not run. */
  checkUnlessPending: (
    key: string,
    name: string,
    fn: () => unknown,
  ) => Promise<void>;
  expect: (c: boolean, msg: string) => asserts c;
  eq: (a: unknown, b: unknown, what: string) => void;
  root: string;
}
