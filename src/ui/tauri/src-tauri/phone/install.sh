#!/bin/sh
# The Mac app's phone runtime (src/phone_link.rs runs this before the bridge):
# Node.js, mobile-mcp, chrome-devtools-mcp (the AI's own Chrome) and ws from the
# bundled lockfile; and, only for a phone on this Mac's USB, the scrcpy server and
# Android's adb. Everything is a pinned version checked against its SHA-256, and
# lives in the app's data directory, so installing the app is all a user does.
# An adb already on this Mac is used as it is: it shares its server with
# whatever else talks to the phone.
#
#   install.sh <runtime dir> <bundled phone resources dir>          what the bridge needs
#   install.sh <runtime dir> <bundled phone resources dir> phone    what a phone needs, once the bridge runs
#
# A download that breaks goes on from where it stopped, here or the next time this runs.
#
# Output, one per line: "step <what is being fetched> [<percent>%]", then "node <path>",
# "adb <path>", "bridge <path>"; or "error <reason>" and a non-zero exit.
set -eu
DIR=$1
RES=$2
PART=${3:-bridge}

NODE_VERSION=v24.21.0
case "$(uname -m)" in
  arm64) NODE_ARCH=arm64; NODE_BYTES=27386080; NODE_SHA256=6239d4cf92d864487ec8cd3615038f7b67e7f58b77b21cd2f09ea9fbd68065fe ;;
  x86_64) NODE_ARCH=x64; NODE_BYTES=29175680; NODE_SHA256=0ae5a24c24bb7d015cd816c5036b3f90f2945aa872fcf54e58da054753b3a299 ;;
  *) echo "error unsupported processor $(uname -m)"; exit 1 ;;
esac
# Google publishes SHA-1 (6ae73f4de6452dc57e62ec02b68eed92a4c21661) in its repository manifest; this is the same archive.
PLATFORM_TOOLS=platform-tools_r37.0.1-darwin.zip
PLATFORM_TOOLS_BYTES=16110554
PLATFORM_TOOLS_SHA256=ee39ad5967e95c2a07f04dbcbde96b1a0c916ba376096db5d2f498b7727a5d1d
NPM_CACHE_KB=28900 # what npm fetches for package-lock.json, for the percentage only

mkdir -p "$DIR"
cd "$DIR"

# An install whose app was closed may still be running: it must not write the same files.
OLD=$(cat ".install-$PART.pid" 2>/dev/null || true)
case "$(ps -o command= -p "${OLD:-0}" 2>/dev/null || true)" in
  *install.sh*) [ "$OLD" = "$$" ] || { pkill -P "$OLD" || true; kill "$OLD" 2>/dev/null || true; } ;;
esac
pkill -f "curl .*-o $DIR/.*[.]$PART[.]part" || true
echo "$$" > ".install-$PART.pid"

# While $1 runs: "step <label> <percent>%" from the kilobytes `$4...` prints, of $3 in all.
progress() {
  pid=$1; label=$2; total=$3; shift 3
  while kill -0 "$pid" 2>/dev/null; do
    sleep 1
    percent=$(( $("$@") * 100 / total ))
    [ "$percent" -le 99 ] || percent=99
    echo "step $label $percent%"
  done
}

size() { stat -f %z "$1" 2>/dev/null || echo 0; }
kilobytes() { echo $(( $(size "$1") / 1024 )); }
folder_kilobytes() { du -sk "$1" 2>/dev/null | cut -f1 | grep . || echo 0; }

# fetch <label> <file> <bytes> <sha256> <url>...: the same file from each address in turn, each going
# on from what is already here; gives up after two rounds that brought nothing.
fetch() {
  label=$1; file=$2; bytes=$3; sha=$4; shift 4
  part="$DIR/$file.$PART.part"
  [ ! -f "$file" ] || mv "$file" "$part" # whole, but the app closed while it was unpacked
  first=$1; idle=0; limit=$(( $# * 2 ))
  while [ "$(size "$part")" -lt "$bytes" ]; do
    if [ "$idle" -ge "$limit" ]; then echo "error download failed: $first"; exit 1; fi
    url=$1; shift; set -- "$@" "$url"
    before=$(size "$part")
    curl -fsSL --connect-timeout 30 --speed-limit 10000 --speed-time 30 -C - -o "$part" "$url" 2>/dev/null &
    curl_pid=$!
    progress "$curl_pid" "$label" $(( bytes / 1024 )) kilobytes "$part"
    wait "$curl_pid" || true
    if [ "$(size "$part")" -gt "$before" ]; then idle=0; else idle=$(( idle + 1 )); fi
  done
  if [ "$(shasum -a 256 "$part" | cut -d' ' -f1)" != "$sha" ]; then rm -f "$part"; echo "error checksum mismatch: $first"; exit 1; fi
  mv "$part" "$file"
}

NODE_DIR="node-$NODE_VERSION-darwin-$NODE_ARCH"
NODE_BIN="$DIR/$NODE_DIR/bin"

ADB="$DIR/platform-tools/adb"
for candidate in "${ANDROID_HOME:-/nonexistent}/platform-tools/adb" "$HOME/Library/Android/sdk/platform-tools/adb" /opt/homebrew/bin/adb /usr/local/bin/adb; do
  if [ -x "$candidate" ]; then ADB=$candidate; break; fi
done

if [ "$PART" = phone ]; then
  if [ ! -x "$ADB" ]; then
    fetch "Android platform-tools" platform-tools.zip "$PLATFORM_TOOLS_BYTES" "$PLATFORM_TOOLS_SHA256" \
      "https://dl.google.com/android/repository/$PLATFORM_TOOLS" "https://mirrors.cloud.tencent.com/AndroidSDK/$PLATFORM_TOOLS"
    rm -rf unpack-phone; mkdir unpack-phone
    unzip -q platform-tools.zip -d unpack-phone
    rm -rf platform-tools; mv unpack-phone/platform-tools platform-tools
    rm -rf unpack-phone platform-tools.zip
  fi
  if ! PA_PHONE_DIR="$DIR" "$NODE_BIN/node" mobile-mcp/phone-bridge.mjs setup-screen >/dev/null 2>&1; then
    echo "error scrcpy server download failed"; exit 1
  fi
  exit 0
fi

if [ ! -x "$NODE_BIN/node" ]; then
  echo "step Node.js"
  rm -f node.tar.gz node.tar.gz.part # left by app 0.1.8 and earlier
  fetch Node.js node.tar.xz "$NODE_BYTES" "$NODE_SHA256" \
    "https://nodejs.org/dist/$NODE_VERSION/$NODE_DIR.tar.xz" "https://registry.npmmirror.com/-/binary/node/$NODE_VERSION/$NODE_DIR.tar.xz"
  rm -rf unpack; mkdir unpack
  tar -xJf node.tar.xz -C unpack
  rm -rf "$NODE_DIR"; mv "unpack/$NODE_DIR" "$NODE_DIR"
  rm -rf unpack node.tar.xz
fi

# The bridge scripts sit beside their node_modules so `ws` resolves; a new app version brings its own.
mkdir -p mobile-mcp
cp "$RES/phone-bridge.mjs" "$RES/device-link-client.mjs" "$RES/user-browser.mjs" "$RES/mac-shell.mjs" "$RES/mac-env.mjs" mobile-mcp/
STAMP=$(shasum -a 256 < "$RES/package-lock.json" | cut -d' ' -f1)
if [ "$(cat mobile-mcp/.stamp 2>/dev/null || true)" != "$STAMP" ]; then
  echo "step mobile-mcp"
  cp "$RES/package.json" "$RES/package-lock.json" mobile-mcp/
  # npm keeps each package it has fetched in the cache, so a later try only fetches the rest.
  installed=
  for registry in https://registry.npmjs.org https://registry.npmmirror.com https://registry.npmjs.org https://registry.npmmirror.com; do
    (cd mobile-mcp && PATH="$NODE_BIN:$PATH" exec npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
      --cache "$DIR/npm-cache" --registry "$registry" --maxsockets 4 --fetch-timeout 120000 >/dev/null 2>&1) &
    npm_pid=$!
    progress "$npm_pid" mobile-mcp "$NPM_CACHE_KB" folder_kilobytes npm-cache
    if wait "$npm_pid"; then installed=1; break; fi
  done
  if [ -z "$installed" ]; then echo "error npm ci failed"; exit 1; fi
  echo "$STAMP" > mobile-mcp/.stamp
  rm -rf npm-cache
fi

echo "node $NODE_BIN/node"
echo "adb $ADB"
echo "bridge $DIR/mobile-mcp/phone-bridge.mjs"
