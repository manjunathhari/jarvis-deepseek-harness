# alfred-gate: holds Alfred's keys (GitHub token, model key). See docs/alfred.md.
FROM rust:1.97-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates tini curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10004 gate && mkdir -p /data && chown gate:gate /data
COPY --from=build /src/target/release/alfred-gate /usr/local/bin/alfred-gate
USER gate
ENV ALFRED_GATE_DATA=/data
VOLUME ["/data"]
EXPOSE 8795
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD curl -sf http://127.0.0.1:8795/health || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/alfred-gate"]
