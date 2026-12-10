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
# use), curl, a compiler toolchain's basics. bubblewrap sandboxes each job when the Container
# allows user namespaces; the runner probes it at start and says in every job log what holds.
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash git ca-certificates curl build-essential bubblewrap \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --create-home --home-dir /home/runner runner \
 && mkdir -p /data && chown runner /data
COPY --from=build /src/target/release/githost-runner /usr/local/bin/githost-runner
USER runner
EXPOSE 8080
# GITHOST_INTERNAL_SECRET comes from the Runner Durable Object (container start env). Egress is
# only to the gateway; the dispatch's objects and job workspaces live on /data while they run.
ENV GITHOST_GATEWAY=http://gateway.internal
ENTRYPOINT ["/usr/local/bin/githost-runner", "--listen", "0.0.0.0:8080", "--data", "/data", "--gateway", "http://gateway.internal"]
