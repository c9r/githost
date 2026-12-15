# Acceptance battery (our stand-in)

`run.ts` approximates the owner's acceptance battery, as specified in the program
charter ("Acceptance"). It drives the host only through the charter's interface:
the three `/acceptance/*` endpoints and plain git over HTTP with Basic credentials.
It never reads host internals.

Node built-ins only, no dependencies. Needs Node 20+ (global `fetch`) and the `git`
binary on `PATH`.

## Running

Against a host you started yourself:

```sh
PORT=8787 ACCEPTANCE_TOKEN=<token> node tests/battery/run.ts
```

Starting the host too (from the repo root, runs `pnpm acceptance:serve`, waits for a
line containing `ready`, stops the host at the end):

```sh
node tests/battery/run.ts --serve
```

With `--serve` the host goes on a free port the OS picks, with a fresh token, unless `PORT` /
`ACCEPTANCE_TOKEN` are set; a `PORT` that's already taken stops the run before serve starts
(many agents share the machine, so a fixed port would test someone else's host).

Exit status is 0 only if every check passes.

## Output

One line per check, `PASS` or `FAIL`, with the wall-clock time in milliseconds and,
on failure, the reason. `INFO` lines carry measurements (large-repo rates). The last
line is the total.

## Checks

- **admin**: wrong admin token refused; agents `writer`, `reader`, `outsider` and
  N concurrency writers created with `{name, token}` responses; repos created with
  writer and reader grants and `{url}` responses; a new repo's log is `[]`.
- **writer**: clone empty repo; commit and push `main`; push `feature`; second clone
  has identical trees; push a further `main` update; a non-fast-forward push from a
  stale clone is rejected without `--force`; incremental fetch sees the newer tip;
  delete `feature`.
- **reader**: clone and fetch succeed; push is refused and creates no ref.
- **refusals**: outsider clone refused; no-credentials clone refused; wrong-token
  clone refused.
- **log**: exactly the writer's ref updates, in order, with the agent name, old and
  new ids (all-zero for create and delete), and a per-ref chain that ends at the
  remote's advertised state.
- **concurrency**: N writers seed `main`. Three rounds in which all N push to
  `refs/heads/race` at once from the same base; each round exactly one push wins,
  each loser gets a `rejected` message, and the remote tip is the winner's. Then N
  concurrent pushes to distinct `lane-*` branches all succeed. The log must match
  the rounds, the lanes and the final state, and a fresh clone must pass
  `git fsck --full`.
- **large**: the owner's large repository, as described to the program: built with
  `git fast-import`, 3,000 commits over 2,000 small text files that change a little
  each commit, plus 40 incompressible 256 KB binaries (one rewritten every third
  commit), then `git gc --aggressive`: one ~275 MiB pack of ~59,000 objects with deep
  delta chains. Deterministic; generated once (minutes) and cached in
  `BATTERY_CACHE`. Each run clones it `--bare`, then times `git push -q <url> main`
  and a full clone, checks the log has one attributed update, runs `git fsck` on the
  clone, and checks the clone's commit and tree match the source.

## Environment

| Variable                   | Default                   | Meaning                                                                                                 |
| -------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------- |
| `PORT`                     | required                  | Port the host listens on (`127.0.0.1`).                                                                 |
| `ACCEPTANCE_TOKEN`         | required                  | Administrator bearer token.                                                                             |
| `BATTERY_CACHE`            | `$TMPDIR/battery-cache`   | Where the large repository is generated once and kept, keyed by generator version.                      |
| `BATTERY_LOCK`             | unset                     | `0` runs the large and import phases without the program-wide lock.                                     |
| `BATTERY_LOCK_REMOTE`      | `origin` of this checkout | Where the lock ref `refs/locks/battery-large` lives.                                                    |
| `BATTERY_SKIP_LARGE`       | unset                     | `1` skips the large-repo phase.                                                                         |
| `BATTERY_PHASES`           | unset                     | Only these phases, comma-separated by name (e.g. `large,import` to time the import); setup always runs. |
| `BATTERY_FLOWS`            | unset                     | `real` sets the host up by real flows instead of `/acceptance` (below).                                 |
| `BATTERY_ADMIN_TOKEN`      | unset                     | Real flows without `--serve`: a site administrator's API token on that host.                            |
| `BATTERY_SERVE_SCRIPT`     | `acceptance:serve`        | The pnpm script `--serve` starts (say `serve:system`).                                                  |
| `BATTERY_CONCURRENCY`      | `5`                       | Writers in the concurrency phase.                                                                       |
| `BATTERY_SERVE_TIMEOUT_MS` | `600000`                  | How long `--serve` waits for `ready`.                                                                   |
| `BATTERY_KEEP`             | unset                     | `1` keeps the temporary directory for inspection.                                                       |

## Real flows

`BATTERY_FLOWS=real` drives the host as a stranger and an operator do, and never calls `/acceptance`.
With `--serve` the battery starts a mock IdP (`tests/signin/claim.ts`), passes its settings and a
fresh `ADMIN_CLAIM` to serve, and claims the first site administrator through it. That
administrator makes the owner, and a person of its own for each agent (`POST /api/v3/admin/users`
and a token for each), who makes that agent (`POST /api/v3/user/agents`; its login is
`p-<name>/<name>`). An agent never exceeds the people above it: its role in a repository is the
lowest over it and its person. So the owner makes private repositories (`POST /api/v3/user/repos`)
and grants each writer `push` and each reader `pull` twice, to the agent's person (an invitation
they accept) and to the agent. The outsider's person has no grant, so the outsider reaches nothing.
The ref
log is the repository's activity (`GET /api/v3/repos/<o>/<r>/activity?direction=asc`, followed by
`Link: rel="next"`), with `actor.login`, `before` and `after` as agent, old and new. The checks are the
same either way. Refusals of administration go to `/api/v3/admin/users`, `/api/v3/user/agents`,
`/api/v3/user/repos` and a private repository's activity.

## Isolation

Each run makes a temporary directory under `$TMPDIR`, with its own `HOME` and an
empty `GIT_CONFIG_GLOBAL`. `GIT_CONFIG_NOSYSTEM=1` and `GIT_TERMINAL_PROMPT=0` are
set, proxy variables are dropped, and credentials go in the URL. The run prints the
directory's path first (`INFO temp dir …`) and removes it on every exit path
(success, failure, SIGINT, SIGTERM, SIGHUP, a crash) unless `BATTERY_KEEP=1`. Remove
a leftover by its printed path, never by a glob: another run's live directory
matches the same pattern.

The large and import phases move several GB through disk, so across the program they
run one at a time, under a lock: the ref `refs/locks/battery-large` on the githost
remote, created atomically (`git push --force-with-lease=<ref>:` is refused if it
exists). Its commit message names the holder and start time. A waiting run prints who
holds it; a lock older than 30 minutes is broken. The run releases it on every exit
path, deleting the ref only if it is still its own.

## Assumptions about the interface

- Log entries carry `agent` (the agent name), `ref` (the full ref name, e.g.
  `refs/heads/main`), `old` and `new`.
- A refused push prints `rejected` on stderr (git's `[rejected]` or
  `[remote rejected]`). Concurrency losers must get that clean form, not an HTTP
  or RPC error.
- Object ids are 40 or 64 hex characters. All zeros means "no ref".

## Not covered

Protocol v2 specifics, ref scoping below repo level, reviews, events, the UI,
accessibility, and timing beyond the single large-repo push and clone.
