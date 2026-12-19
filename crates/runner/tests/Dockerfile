# The runner's end-to-end tests inside its own image (image.sh builds that first, as
# githost-job-runner-tools).
FROM rust:1.98-slim-bookworm AS build
ARG CARGO_BUILD_JOBS
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo test --locked --no-run -p githost-job-runner --test e2e && cp "$(ls -t target/debug/deps/e2e-* | grep -v '\.d$' | head -1)" /e2e

FROM githost-job-runner-tools
COPY --from=build /e2e /usr/local/bin/e2e
ENTRYPOINT ["/usr/local/bin/e2e"]
