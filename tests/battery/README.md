# Acceptance battery (our stand-in)

`run.mjs` approximates the owner's acceptance battery, as specified in the program
charter ("Acceptance"). It drives the host only through the charter's interface:
the three `/acceptance/*` endpoints and plain git over HTTP with Basic credentials.
It never reads host internals.

Node built-ins only, no dependencies. Needs Node 20+ (global `fetch`) and the `git`
binary on `PATH`.

## Running

Against a host you started yourself:

```sh
PORT=8787 ACCEPTANCE_TOKEN=<token> node tests/battery/run.mjs
```

Starting the host too (from the repo root, runs `pnpm acceptance:serve`, waits for a
line containing `ready`, stops the host at the end):

```sh
PORT=8787 ACCEPTANCE_TOKEN=<token> node tests/battery/run.mjs --serve
```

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
- **large**: generates a deterministic repository of about `BATTERY_LARGE_MB`
  (default 300) MB: about 1,200 text files with small edits over 120 commits, about
  80 binary-ish blobs grown by appends, repacked with deltas. Then times the push
  and a full clone, checks the log has one attributed update, runs `git fsck` on the
  clone, and checks the clone's commit and tree match the source.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | required | Port the host listens on (`127.0.0.1`). |
| `ACCEPTANCE_TOKEN` | required | Administrator bearer token. |
| `BATTERY_LARGE_MB` | `300` | Approximate size of the large repository. |
| `BATTERY_SKIP_LARGE` | unset | `1` skips the large-repo phase. |
| `BATTERY_CONCURRENCY` | `5` | Writers in the concurrency phase. |
| `BATTERY_SERVE_TIMEOUT_MS` | `600000` | How long `--serve` waits for `ready`. |
| `BATTERY_KEEP` | unset | `1` keeps the temporary directory for inspection. |

## Isolation

Each run makes a temporary directory under `$TMPDIR`, with its own `HOME` and an
empty `GIT_CONFIG_GLOBAL`. `GIT_CONFIG_NOSYSTEM=1` and `GIT_TERMINAL_PROMPT=0` are
set, proxy variables are dropped, and credentials go in the URL. The directory is
removed at the end unless `BATTERY_KEEP=1`.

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
