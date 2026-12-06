#!/usr/bin/env sh
# Build the Morning Room's WebAssembly module into app/ui/morning/ (gitignored).
# Needs: rustup target add wasm32-unknown-unknown. No wasm-bindgen: plain exports.
set -eu
cd "$(dirname "$0")"
cargo build --locked --release --target wasm32-unknown-unknown
mkdir -p ../ui/morning
cp target/wasm32-unknown-unknown/release/morning_wasm.wasm ../ui/morning/morning.wasm
ls -l ../ui/morning/morning.wasm
