# jarvis-morning: the Morning Room's data service (news, weather, the most-covered story,
# YouTube live streams). Rust; fetches on timers into a warm cache; answers the relay only.
FROM rust:1.97-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY core ./core
COPY service ./service
COPY config ./config
RUN cargo build --release --locked -p jarvis-morning

FROM debian:bookworm-slim
# ca-certificates: the HTTPS client checks servers against the system's roots.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tini \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10003 --home /data morning \
    && mkdir -p /data && chown morning /data
COPY --from=build /src/target/release/jarvis-morning /usr/local/bin/jarvis-morning
USER morning
ENV MORNING_HOST=0.0.0.0 MORNING_PORT=8796 MORNING_DATA=/data
EXPOSE 8796
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/jarvis-morning"]
