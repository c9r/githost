# The engine's Container image (production). Built by `cf build --mode production` from the
# repository root (the gateway's containers: buildContext in apps/gateway/resources.ts).
FROM rust:1.98-slim-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release --locked -p githost-engine

FROM debian:bookworm-slim
RUN useradd --system --home /data engine && mkdir -p /data && chown engine /data
COPY --from=build /src/target/release/githost-engine /usr/local/bin/githost-engine
USER engine
EXPOSE 8080
# GITHOST_ENGINE_SECRET and GITHOST_PROXY_KEY come from the Engine Durable Object (container start
# env), derived from the gateway's INTERNAL_SECRET; the engine never holds the secret itself.
# The pack cache on /data is disposable: it refills from R2 through the gateway.
ENTRYPOINT ["/usr/local/bin/githost-engine", "--listen", "0.0.0.0:8080", "--data", "/data", "--gateway", "http://gateway.internal"]
