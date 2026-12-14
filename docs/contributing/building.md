---
title: "Building githost locally"
description: "For contributors: what pnpm install builds, how long it takes, and the per-user cache that lets a new checkout reuse built engine and runner binaries."
order: 4
---

# Building githost locally

`pnpm install --frozen-lockfile` installs the JavaScript dependencies and then, as its postinstall step, builds what `pnpm acceptance:serve` runs (`scripts/build.ts --prebuild`):

- the native engine and CI runner (Rust, release profile with thin LTO);
- the gateway's WebAssembly (`wire.wasm`, `commit.wasm`);
- the web UI (Astro);
- the MCP views.

They build in parallel. The engine and runner are almost all of the time: about 2½–4 minutes from a cold start on a laptop-class machine. Everything else finishes underneath them. `GITHOST_SKIP_PREBUILD=1` skips the build, and serve builds whatever is missing when it starts.

## Reusing built binaries across checkouts

Most commits don't touch the Rust sources, so a fresh clone would otherwise compile identical binaries again. The build keeps the engine and runner it compiles in a per-user cache, and a later checkout of the same Rust sources copies them instead of running cargo:

- **Where:** `$XDG_CACHE_HOME/githost/bin` if `XDG_CACHE_HOME` is set, else `~/Library/Caches/githost/bin` on macOS, `%LOCALAPPDATA%\githost\bin` on Windows, and `~/.cache/githost/bin` elsewhere. Each entry is about 33 MB for the pair. The four most recently used entries of each binary are kept, and entries unused for a week are removed.
- **When it's used:** an entry is keyed by the source hash of the binary's inputs (`Cargo.toml`, `Cargo.lock`, `.cargo/` and the crate's sources), the host triple and the compiler. Serve checks the hash the binary reports before starting it. A build with flags the hash doesn't cover (`RUSTFLAGS`, `CARGO_PROFILE_*` and the like) neither reads nor fills the cache.
- **What fills it:** only your own builds. Nothing is ever downloaded into it. The build creates the directory readable only by you. It won't use the directory, or any binary in it, if it's owned by another user or writable by group or others, and then it compiles as usual.
- **Turning it off:** `GITHOST_BIN_CACHE=off pnpm install --frozen-lockfile` (also for `pnpm acceptance:serve` and `node scripts/build.ts`). `GITHOST_BIN_CACHE=<dir>` puts it in another directory you own, which keeps the 40 newest entries. Several checkouts on one machine, such as a team of agents working as one user, can share one directory that way.

To force a full native build, turn the cache off, or delete the cache directory.

## Test serves share the machine

A test suite that starts a serve (the api, web, gh, battery, signin, billing, serve and upgrade suites) first takes one of `GITHOST_SERVE_SLOTS` slots (default 4) kept beside the binary cache. It holds the slot until it exits, so at most four suites serve at once across every checkout that shares the cache. A suite that has to wait logs `serve slots: waiting for one of 4 …` once a minute. Set `GITHOST_SERVE_SLOTS=0` to run without the cap, or a larger number on a machine with room for more. `pnpm acceptance:serve` never waits for a slot.
