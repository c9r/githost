# The CI runner's Container image (production): one instance per dispatch, started by the
# gateway's Runner Durable Object (apps/gateway/src/ci/). Built from the repository root.
# Untested here: there is no Docker on the development machine (charter), as for the engine.
FROM rust:1.98-slim-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release --locked -p githost-runner

FROM debian:bookworm-slim
# What jobs commonly expect on a runner: bash, git (the checkout builtin leaves a .git jobs can
# use), curl, a compiler toolchain's basics. bubblewrap sandboxes each job; the runner probes it
# at start. Where the Container doesn't allow it (no user namespaces), the container is the
# boundary (GITHOST_RUNNER_ISOLATION=container, below; docs/using/ci.md, Isolation): one per dispatch,
# no internet, and the runner, which starts as root for this, runs each job as a user of its
# own, so no job can read the runner's memory, environment or files, or another job's.
# GITHOST_RUNNER_ALLOW_UNISOLATED is never set here.
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash git ca-certificates curl build-essential bubblewrap \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data && chmod 0711 /data
COPY --from=build /src/target/release/githost-runner /usr/local/bin/githost-runner
EXPOSE 8080
ENV GITHOST_RUNNER_ISOLATION=container
# GITHOST_RUNNER_SECRET (the runner's own door) comes from the Runner Durable Object (container
# start env), derived for this one dispatch; never the gateway's INTERNAL_SECRET: each dispatch
# carries its own token. Egress is only to the gateway; the dispatch's objects and job workspaces
# live on /data while they run.
ENV GITHOST_GATEWAY=http://gateway.internal
ENTRYPOINT ["/usr/local/bin/githost-runner", "--listen", "0.0.0.0:8080", "--data", "/data", "--gateway", "http://gateway.internal"]
