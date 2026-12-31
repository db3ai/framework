#!/bin/sh
# Build test peers against the supplied checkouts without modifying either checkout.
set -eu
cd "$(dirname "$0")/../.."
: "${DB3_GO_CHECKOUT:?Set the path to the Go framework}"
: "${DB3_RUST_CHECKOUT:?Set the path to the Rust framework}"
: "${DB3_TEST_REDIS_URL:?Set a disposable redis://127.0.0.1:PORT/0 endpoint}"
node contracts/redis-queue-scripts.mjs "$DB3_GO_CHECKOUT" "$DB3_RUST_CHECKOUT"

peers=$(mktemp -d)
trap 'rm -rf "$peers"' EXIT
src="$PWD/contracts/redis-workers"
(cd "$DB3_GO_CHECKOUT/queue/redis" && go build -mod=readonly -o "$peers/go-peer" "$src/main.go")
cp "$src/main.rs" "$DB3_RUST_CHECKOUT/Cargo.lock" "$peers/"
ln -s "$(cd "$DB3_RUST_CHECKOUT" && pwd)" "$peers/framework"
cat > "$peers/Cargo.toml" <<'TOML'
[package]
name = "redis-contract-peer"
version = "0.0.0"
edition = "2024"
publish = false

[[bin]]
name = "rust-peer"
path = "main.rs"

[dependencies]
db3-app = { path = "framework/packages/app", default-features = false, features = ["redis-queue"] }
serde_json = "1"
tokio = { version = "1", features = ["rt", "macros"] }
TOML
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$peers/target}"
cargo build --manifest-path "$peers/Cargo.toml" --quiet
node --import tsx "$src/verify.ts" "$peers/go-peer" "$CARGO_TARGET_DIR/debug/rust-peer"
