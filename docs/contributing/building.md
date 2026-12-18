---
title: Building locally
description: "For contributors: what the install and the first build do, how long they take, and the per-user cache that lets a new checkout reuse built engine and runner binaries."
order: 2
---

# Building locally

`pnpm install --frozen-lockfile` installs the JavaScript dependencies and fetches the Rust crates. It never compiles. When another of your checkouts has already built the engine and runner from the same Rust sources, the install copies them from the bin cache (below). Otherwise it leaves them for the first build.

`pnpm build`, or the first `pnpm serve:system`, builds whatever is missing:

- the native engine and CI runner (Rust, release profile with thin LTO);
- the WebAssembly (`wire.wasm`, `commit.wasm`);
- the Workers, the web UI (Astro) among them.

They build in parallel. The engine and runner are almost all of the time: about 2½–4 minutes from a cold start on a laptop-class machine. Everything else finishes underneath them. `GITHOST_SKIP_PREBUILD=1` makes the install skip even the copy.

`pnpm test` runs every package's own tests, with no cargo. The Rust tests are `pnpm test:rust` (`cargo test --workspace`). Run them when you change `crates/`, `Cargo.toml` or `Cargo.lock`. They compile the whole workspace's test profile, which the bin cache doesn't hold.

## Reusing built binaries across checkouts

Most commits don't touch the Rust sources, so a fresh clone would otherwise compile identical binaries again. The build keeps the engine and runner it compiles in a per-user cache, and a later checkout of the same Rust sources copies them instead of running cargo. When several checkouts miss the same sources at once, one compiles and the others wait for it, however long it takes. While building, it rewrites its lock every 30 seconds. A lock that stays silent for five minutes, because its builder was killed or hung, is taken over:

- **Where:** `$XDG_CACHE_HOME/githost/bin` if `XDG_CACHE_HOME` is set, else `~/Library/Caches/githost/bin` on macOS, `%LOCALAPPDATA%\githost\bin` on Windows, and `~/.cache/githost/bin` elsewhere. Each entry is about 33 MB for the pair. The four most recently used entries of each binary are kept, and entries unused for a week are removed.
- **When it's used:** an entry is keyed by the source hash of the binary's inputs (`Cargo.toml`, `Cargo.lock`, `.cargo/` and the crate's sources), the host triple and the compiler. Serve checks the hash the binary reports before starting it. A build with flags the hash doesn't cover (`RUSTFLAGS`, `CARGO_PROFILE_*` and the like) neither reads nor fills the cache.
- **What fills it:** only your own builds. Nothing is ever downloaded into it. The build creates the directory readable only by you. It won't use the directory, or any binary in it, if it's owned by another user or writable by group or others, and then it compiles as usual.
- **Turning it off:** `GITHOST_BIN_CACHE=off pnpm install --frozen-lockfile` (also for `pnpm serve:system` and `node scripts/build.ts`). `GITHOST_BIN_CACHE=<dir>` puts it in another directory you own, which keeps the 40 newest entries. Several checkouts on one machine, such as a team of agents working as one user, can share one directory that way.

To force a full native build, turn the cache off, or delete the cache directory.

## Test serves share the machine

A test suite that starts a serve (the api, web, gh, battery, signin, billing, serve and upgrade suites) first takes one of `GITHOST_SERVE_SLOTS` slots (default 12) kept beside the binary cache. It holds the slot until it exits, so at most twelve suites serve at once across every checkout that shares the cache. A suite that has to wait logs `serve slots: waiting for one of 12 …` once a minute. Set `GITHOST_SERVE_SLOTS=0` to run without the cap, or a larger number on a machine with room for more. `pnpm serve:system` never waits for a slot.

## What a serve logs

A request that succeeds logs nothing, in the gateway or the engine, except an MCP client's handshake and tool list, which log what the client advertised. Failures, refusals and maintenance jobs (a repack, a reclaim) log a line. For measuring, `GITHOST_ENGINE_TIMINGS=1` makes the engine time each step of a push (receive, check, store), each upload part and each search index run. `GITHOST_COUNT_SUBREQUESTS=1` makes `pnpm serve:system` count each request's subrequests, which `tests/system/subrequests.ts` compares with what its route declares.

## What the gate runs

`node scripts/gate.ts` (`pnpm gate:quick`) runs the suites your change can make fail, and no others. It reads the files the change touches against its base (`GATE_BASE`, otherwise `origin/main`: the commits since then, plus staged, unstaged and untracked files) and maps each file to the suites it can reach (`scripts/gate-reach.ts`). The suites it skips pass as "skipped (the change doesn't reach it)", and its first line says which suites it chose. tsc, fmt, lint and the preflight scans run for every change.

- A stylesheet or page reaches the web UI's suites: unit, web, ui and signin. It doesn't reach the git battery, the API suites or the engine's cargo tests.
- `unit` is each package's own tests. On other machines (`--plan`) it runs only for the packages your change can reach: the one it's in and those that depend on it. A page runs the web UI's alone, and a test file only its own package's.
- The gateway reaches everything served. The engine and wire crates reach that, plus cargo. A suite's own tests reach that suite.
- Prose (`README.md`, `CHANGELOG.md`) and CI files reach no suite.
- The shared machinery (`package.json`, the lockfile, `scripts/build.ts`, `scripts/serve-system.ts`, the gate itself) reaches every suite. So does any file no rule names: a new directory costs time until it gets a rule, but never a missed failure.

On githost, `.github/workflows/gate.yml` runs the gate as `--plan` cuts it into machines: on a pull request, what its change reaches; in the merge queue, typecheck, lint and format on the merged result; on main, every suite, with nobody waiting on it. A red on main lists the commits since its last green run, in the run's summary.

`--all` runs every suite whatever changed, as the nightly run on main does. `--only a,b` runs the suites it names. When you add a suite or a directory, add its rule to `scripts/gate-reach.ts`. Its test, `tests/build/gate-reach.test.ts`, shows the shape.
