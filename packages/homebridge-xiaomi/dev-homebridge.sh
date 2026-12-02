#!/usr/bin/env bash
# Starts a local test Homebridge with this plugin. Storage lives in
# <repo>/.homebridge (gitignored). The config is created on first run from
# .xiaomi-token.json (made by `npm run auth`).
set -euo pipefail
cd "$(dirname "$0")"
root="$(cd ../.. && pwd)"
storage="$root/.homebridge"
mkdir -p "$storage"

if [ ! -f "$storage/config.json" ]; then
  node -e '
    const fs = require("fs")
    const t = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
    const hex = () => Math.floor(Math.random() * 256).toString(16).padStart(2, "0").toUpperCase()
    const pin = () => String(Math.floor(Math.random() * 1000)).padStart(3, "0")
    const config = {
      bridge: {
        name: "Xiaomi Dev Bridge",
        username: Array.from({ length: 6 }, hex).join(":"),
        port: 51826,
        pin: `${pin()}-${pin().slice(0, 2)}-${pin()}`,
      },
      platforms: [{
        platform: "XiaomiCamera",
        name: "Xiaomi Camera",
        debug: true,
        accounts: [{ userId: t.userId, passToken: t.passToken, region: t.region || "cn" }],
      }],
    }
    fs.writeFileSync(process.argv[2], JSON.stringify(config, null, 2) + "\n", { mode: 0o600 })
  ' "$root/.xiaomi-token.json" "$storage/config.json"
  echo "Created $storage/config.json"
fi

# The Homebridge UI (homebridge-config-ui-x, a dev dependency) shows the
# plugin's settings page at http://localhost:8581. Plugins are loaded from the
# repo's node_modules, where npm links this package as homebridge-xiaomi-camera.
node -e '
  const fs = require("fs")
  const [file, pluginPath] = process.argv.slice(1)
  const c = JSON.parse(fs.readFileSync(file, "utf8"))
  if (!c.platforms.some((p) => p.platform === "config")) {
    c.platforms.unshift({ platform: "config", name: "Config", port: 8581, customPluginPath: pluginPath })
    fs.writeFileSync(file, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 })
    console.log("Added the Homebridge UI on port 8581 to " + file)
  }
' "$storage/config.json" "$root/node_modules"

npm run build >/dev/null

# Homebridge UI v5 runs as its own process (normally started by hb-service).
ui="$root/node_modules/homebridge-config-ui-x/dist/bin/standalone.js"
if [ -f "$ui" ] && ! curl -s -o /dev/null http://localhost:8581/; then
  UIX_PLUGIN_NAME=homebridge-config-ui-x node "$ui" -U "$storage" -P "$root/node_modules" -I >"$storage/ui.log" 2>&1 &
  ui_pid=$!
  trap 'kill $ui_pid 2>/dev/null' EXIT
  echo "Homebridge UI: http://localhost:8581 (log: $storage/ui.log)"
fi

node ../../node_modules/homebridge/bin/homebridge.js -D -I -U "$storage" -P "$root/node_modules" "$@"
