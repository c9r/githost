# The engine's Container image (production). Built by `wrangler deploy` from the repository
# root (image_build_context in apps/gateway/wrangler.production.jsonc).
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
# GITHOST_INTERNAL_SECRET comes from the Engine Durable Object (container start env).
# The pack cache on /data is disposable: it refills from R2 through the gateway.
ENTRYPOINT ["/usr/local/bin/githost-engine", "--listen", "0.0.0.0:8080", "--data", "/data", "--gateway", "http://gateway.internal"]
