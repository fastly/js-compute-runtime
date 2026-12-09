#!/usr/bin/env bash
# Like build-release-nightmonkey.sh, but builds the engine with
# -DCMAKE_BUILD_TYPE=RelWithDebInfo. SpiderMonkey still compiles in release
# mode (same struct layouts, NightMonkey compatible), but StarlingMonkey's
# own C++ compiles with -g and the post-link wasm-opt runs with -g instead
# of --strip-debug. The result preserves the name section, so a wasm trap
# backtrace resolves SpiderMonkey/runtime C++ frames by name instead of
# leaving them as <unknown>.
#
# Used only for debugging the NightMonkey AOT pipeline. Not for release.
cd "$(dirname "$0")" || exit 1
RUNTIME_VERSION=$(npm pkg get version --json --prefix=../../ | jq -r)
HOST_API=$(realpath host-api) cmake -B build-release-nightmonkey-syms -DCMAKE_BUILD_TYPE=RelWithDebInfo -DENABLE_BUILTIN_WEB_FETCH=0 -DENABLE_BUILTIN_WEB_FETCH_FETCH_EVENT=0 -DENABLE_BUILTIN_WEB_ABORT=0 -DRUNTIME_VERSION="\"$RUNTIME_VERSION\"" -DNIGHTMONKEY=ON -DENABLE_JS_DEBUGGER=OFF
cmake --build build-release-nightmonkey-syms --parallel 8
mv build-release-nightmonkey-syms/starling-raw.wasm/starling-raw.wasm ../../fastly-nightmonkey.wasm
cp build-release-nightmonkey-syms/starling-raw.wasm/nightmonkey-cargo/release/nightmonkey ../../fastly-nightmonkey
chmod +x ../../fastly-nightmonkey
