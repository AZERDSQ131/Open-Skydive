#!/usr/bin/env bash
# Install / update the Skydive HUD Omarchy Shell plugin from this directory.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
PLUGIN_DIR="$CONFIG_HOME/omarchy/plugins/skydive.logo"
SKYDIVE_DIR="$CONFIG_HOME/skydive"
SHELL_JSON="$CONFIG_HOME/omarchy/shell.json"

mkdir -p "$PLUGIN_DIR" "$SKYDIVE_DIR"
install -m 0644 "$ROOT/manifest.json" "$PLUGIN_DIR/manifest.json"
install -m 0644 "$ROOT/Service.qml" "$PLUGIN_DIR/Service.qml"
install -m 0644 "$ROOT/logo.png" "$PLUGIN_DIR/skydive-logo.png"

if [ ! -f "$SKYDIVE_DIR/settings.json" ]; then
  cat > "$SKYDIVE_DIR/settings.json" <<'JSON'
{
  "aiModel": "opencode-go/deepseek-v4.1-flash",
  "transcriptionModel": "voxtral-mini-transcribe-3",
  "widgetHidden": false
}
JSON
fi

if [ -f "$SHELL_JSON" ]; then
  python3 - "$SHELL_JSON" <<'PY'
import json, os, shutil, sys, time
p = sys.argv[1]
try:
    cfg = json.load(open(p))
except Exception:
    sys.exit(0)
plugins = cfg.setdefault("plugins", [])
if not any(isinstance(e, dict) and e.get("id") == "skydive.logo" for e in plugins):
    backup = p + ".bak." + str(int(time.time()))
    shutil.copy2(p, backup)
    plugins.append({"id": "skydive.logo"})
    tmp = p + ".tmp"
    with open(tmp, "w") as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, p)
    print("Enabled skydive.logo in", p, "(backup:", backup + ")")
PY
fi

echo "Installed Skydive HUD into $PLUGIN_DIR"
echo "Apply with: omarchy restart shell"
