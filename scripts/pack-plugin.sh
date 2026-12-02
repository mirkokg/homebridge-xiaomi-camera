#!/usr/bin/env bash
# Builds dist/homebridge-xiaomi-camera-<version>.tgz: the plugin with
# xiaomi-client-api (not on npm yet) and its dependency bundled inside, so the
# file installs on any Homebridge with a single `npm install`.
set -euo pipefail
cd "$(dirname "$0")/.."
root="$(pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

npm run build >/dev/null
mkdir -p dist "$tmp/plugin/node_modules"

# The plugin's published files (the "files" list in its package.json).
(cd packages/homebridge-xiaomi && cp -R lib media config.schema.json README.md LICENSE THIRD_PARTY_NOTICES.md package.json "$tmp/plugin/")

# xiaomi-client-api as npm would publish it, plus tweetnacl.
client="$(npm pack -w xiaomi-client-api --pack-destination "$tmp" --silent | tail -1)"
mkdir "$tmp/plugin/node_modules/xiaomi-client-api"
tar xzf "$tmp/$client" -C "$tmp/plugin/node_modules/xiaomi-client-api" --strip-components=1
cp -R node_modules/tweetnacl "$tmp/plugin/node_modules/tweetnacl"

node -e '
  const fs = require("fs"), f = process.argv[1]
  const p = JSON.parse(fs.readFileSync(f, "utf8"))
  p.dependencies.tweetnacl = require(process.argv[2] + "/node_modules/tweetnacl/package.json").version
  p.bundleDependencies = ["xiaomi-client-api", "tweetnacl"]
  delete p.devDependencies
  delete p.scripts
  fs.writeFileSync(f, JSON.stringify(p, null, 2) + "\n")
' "$tmp/plugin/package.json" "$root"

(cd "$tmp/plugin" && npm pack --pack-destination "$root/dist" --silent)
echo "$root/dist/$(cd dist && ls -t homebridge-xiaomi-camera-*.tgz | head -1)"
