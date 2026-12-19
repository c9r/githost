// The codespaces-claude aspect's routes, within an account's keys object (`a<id>`): Claude's runtime credential
// and the login's lease (codespaces-claude.ts). api's alone, on its `codespaces-claude` claim, which it makes only
// from auth's answer about the agent the engine's claim names.
import { service, type Route } from "@githost/lib/route-table";

const API = [service(["api"], "codespaces-claude")];
const AUTH = [service(["auth"], "codespaces-claude")];

const CODESPACES_CLAUDE_ROUTES: readonly Route[] = [
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/runtime",
    accepts: API,
    subrequests: 0,
    summary:
      "CodespacesClaude.RuntimeAsk: this level's CLAUDE_CODE_OAUTH_TOKEN, else ANTHROPIC_API_KEY, of those chosen for that agent, as its box: CodespacesClaude.Runtime.",
  },
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/kept",
    accepts: AUTH,
    subrequests: 0,
    summary:
      "CodespacesClaude.RuntimeAsk: whether /runtime would answer that agent a credential, for auth's pick of where its session starts: CodespacesClaude.RuntimeKept, never a box.",
  },
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/login/ask",
    accepts: API,
    subrequests: 0,
    summary:
      "CodespacesClaude.LoginAsk: the login and its lease, once per container start. CodespacesClaude.LoginGiven.",
  },
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/login/hold",
    accepts: API,
    subrequests: 0,
    summary:
      "CodespacesClaude.LoginHold: the lease renewed, a refreshed pair written back. CodespacesClaude.LoginHeld.",
  },
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/login/release",
    accepts: API,
    subrequests: 0,
    summary:
      "CodespacesClaude.LoginRelease: the holder lets the lease go. 204.",
  },
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/login/refuse",
    accepts: API,
    subrequests: 0,
    summary:
      "CodespacesClaude.LoginRefuse: an agent that may no longer hold it loses its lease. 204.",
  },
  {
    aspect: "codespaces-claude",
    method: "POST",
    path: "/codespaces/claude/login/carry",
    accepts: API,
    subrequests: 0,
    summary:
      "CodespacesClaude.LoginCarry: the live login from auth's old store, kept only when none is. CodespacesClaude.LoginCarried.",
  },
];

export { CODESPACES_CLAUDE_ROUTES };
