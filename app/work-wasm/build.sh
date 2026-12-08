#!/usr/bin/env sh
# Build the Work window's WebAssembly module into app/ui/work/ (gitignored).
# Needs: rustup target add wasm32-unknown-unknown. No wasm-bindgen: plain exports.
set -eu
cd "$(dirname "$0")"
cargo build --locked --release --target wasm32-unknown-unknown
mkdir -p ../ui/work
cp target/wasm32-unknown-unknown/release/work_wasm.wasm ../ui/work/work.wasm
ls -l ../ui/work/work.wasm
