#!/usr/bin/env bash
# Build only the NightMonkey host compiler binary (no SpiderMonkey, no engine
# wasm). Used by the per-platform CI jobs that just need the native binary for
# their platform's subpackage.
#
# Inputs (positional, all required):
#   $1  OPCODES_H   Path to SpiderMonkey's vm/Opcodes.h, uploaded as an
#                   artifact from the ubuntu engine job.
#   $2  OUT         Path to write the built nightmonkey binary (with .exe
#                   suffix on Windows).
#
# Everything else is read from the pinned StarlingMonkey submodule
# (`cmake/nightmonkey.cmake`): NightMonkey git URL + commit + engine version.
set -euo pipefail

cd "$(dirname "$0")/../.." || exit 1

OPCODES_H="${1:?usage: $0 <Opcodes.h> <output-binary>}"
OUT="${2:?usage: $0 <Opcodes.h> <output-binary>}"

if [ ! -f "$OPCODES_H" ]; then
  echo "Opcodes.h not found at: $OPCODES_H" >&2
  exit 1
fi

sm_cmake="runtime/StarlingMonkey/cmake/nightmonkey.cmake"
NM_REPO_URL=$(awk -F'[ )]' '/^set\(NIGHTMONKEY_REPO_URL /{print $2}' "$sm_cmake")
NM_TAG=$(awk -F'[ )]' '/^set\(NIGHTMONKEY_TAG /{print $2}' "$sm_cmake")
NM_ENGINE_VERSION=$(awk -F'"' '/^set\(NIGHTMONKEY_ENGINE_VERSION /{print $2}' "$sm_cmake")

if [ -z "$NM_REPO_URL" ] || [ -z "$NM_TAG" ] || [ -z "$NM_ENGINE_VERSION" ]; then
  echo "Failed to read NightMonkey pin from $sm_cmake" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

echo "NightMonkey: fetching ${NM_REPO_URL}@${NM_TAG}"
git -c advice.detachedHead=false clone --quiet "$NM_REPO_URL" "$work/nightmonkey-source"
git -C "$work/nightmonkey-source" -c advice.detachedHead=false checkout --quiet "$NM_TAG"

echo "NightMonkey: checking opcode table ${NM_ENGINE_VERSION} against Opcodes.h"
python3 "$work/nightmonkey-source/scripts/gen_opcodes.py" check "$NM_ENGINE_VERSION" "$OPCODES_H"

echo "NightMonkey: cargo build (features ${NM_ENGINE_VERSION})"
cargo build --release \
  --manifest-path "$work/nightmonkey-source/Cargo.toml" \
  -p nightmonkey \
  --no-default-features \
  --features "$NM_ENGINE_VERSION" \
  --target-dir "$work/target"

built="$work/target/release/nightmonkey"
if [ ! -f "$built" ] && [ -f "$built.exe" ]; then
  built="$built.exe"
fi
if [ ! -f "$built" ]; then
  echo "Expected cargo output at $built, not found" >&2
  exit 1
fi

mkdir -p "$(dirname "$OUT")"
cp "$built" "$OUT"
if [[ "$OUT" != *.exe ]]; then
  chmod +x "$OUT"
fi
echo "NightMonkey: wrote $OUT"
