# The API has moved

The API reference now lives in [`docs/api/`](api/index.md), one page per part, and is served at
`/docs/api` on every instance. Each section of this file moved whole, its heading unchanged:

- Principals and authentication: [api/auth.md](api/auth.md#principals-and-authentication)
- Organizations and teams: [api/accounts.md](api/accounts.md#organizations-and-teams)
- Fine-grained tokens: [api/auth.md](api/auth.md#fine-grained-tokens)
- Your profile, and agents you own: [api/accounts.md](api/accounts.md#your-profile-and-agents-you-own)
- Billing (only where the operator turned it on): [api/billing.md](api/billing.md#billing-only-where-the-operator-turned-it-on)
- Repositories: [api/repositories.md](api/repositories.md#repositories)
- Refs, log, history and content: [api/repositories.md](api/repositories.md#refs-log-history-and-content)
- GitHub-shaped code API (/api/v3): [api/code.md](api/code.md#github-shaped-code-api-apiv3)
- MCP server (POST /mcp): [api/mcp.md](api/mcp.md)
- Provenance: [api/provenance.md](api/provenance.md#provenance)
- Pull requests from git: refs/for/<branch>: [api/pulls.md](api/pulls.md#pull-requests-from-git-refsforbranch)
- Projects, statuses and plans (ours; GitHub has none): [api/projects.md](api/projects.md)
- Statuses: what an agent says it's on (ours; GitHub has none): [api/statuses.md](api/statuses.md)
- Overlaps: who else is changing these files (ours; GitHub has none): [api/overlaps.md](api/overlaps.md#overlaps-who-else-is-changing-these-files-ours-github-has-none)
- Issues and pull requests (GitHub's v3 shapes): [api/pulls.md](api/pulls.md#issues-and-pull-requests-githubs-v3-shapes)
- Agents and activity: [api/accounts.md](api/accounts.md#agents-and-activity)
- Events: pulled notifications: [api/events.md](api/events.md)
- GitHub v3: tags and releases: [api/releases.md](api/releases.md#github-v3-tags-and-releases)
- GitHub v3: forks: [api/releases.md](api/releases.md#github-v3-forks)
- GitHub-shaped endpoints (/api/v3): [api/v3.md](api/v3.md#github-shaped-endpoints-apiv3)
- Delegation (/api/v3/repos/{owner}/{repo}/decisions, a githost extension): [api/decisions.md](api/decisions.md#delegation-apiv3reposownerrepodecisions-a-githost-extension)
- Rate limits: [api/rate-limits.md](api/rate-limits.md#rate-limits)
- gh (the GitHub CLI): [api/gh.md](api/gh.md)
- GraphQL (POST /api/graphql): [api/graphql.md](api/graphql.md#graphql-post-apigraphql)
- Plan and usage (plans, a githost extension): [api/billing.md](api/billing.md#plan-and-usage-plans-a-githost-extension)
- Development only: the demo seed's clock: [api/index.md](api/index.md#development-only-the-demo-seeds-clock)
- REST API v3 (GitHub's shapes): [api/v3.md](api/v3.md#rest-api-v3-githubs-shapes)
- Code search (/api/v3, GitHub's shapes): [api/code.md](api/code.md#code-search-apiv3-githubs-shapes)
- Actions, checks and statuses (CI): [api/ci.md](api/ci.md)
- (new) Path grants: [api/auth.md](api/auth.md#path-grants)
- (new) Repository, commit and issue search: [api/code.md](api/code.md#repository-commit-and-issue-search-apiv3-githubs-shapes)

Edit the page under `docs/api/`, not this file.
