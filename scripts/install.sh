#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

echo "=== Lennox AI — Ubuntu Desktop Installer ==="

MISSING=()
for bin in node npm python3 pw-record pw-play pkexec curl lspci nmcli; do
  command -v "$bin" >/dev/null 2>&1 || MISSING+=("$bin")
done

if [ "${#MISSING[@]}" -gt 0 ]; then
  echo "[Error] Missing required system binaries: ${MISSING[*]}"
  echo "Install Ubuntu prerequisites first:"
  echo "  sudo apt update && sudo apt install -y nodejs npm python3 python3-venv python3-gi gir1.2-gtk-4.0 gir1.2-adw-1 pipewire-bin policykit-1 pciutils network-manager curl"
  exit 1
fi

/usr/bin/python3 - << 'PYCHECK'
import gi
gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Gtk, Adw
print("[OK] Native GTK 4.0 and Libadwaita 1 bindings detected")
PYCHECK

mkdir -p logs models/voices bin
if [ ! -d node_modules ]; then
  echo "[Install] Installing Node dependencies..."
  npm install
fi

if [ ! -x "$ROOT_DIR/.venv/bin/python" ]; then
  echo "[Install] Creating Python venv for local faster-whisper..."
  python3 -m venv "$ROOT_DIR/.venv"
fi
if ! "$ROOT_DIR/.venv/bin/python" -c "import faster_whisper, numpy" >/dev/null 2>&1; then
  echo "[Install] Installing faster-whisper and numpy into .venv..."
  "$ROOT_DIR/.venv/bin/pip" install --upgrade pip
  "$ROOT_DIR/.venv/bin/pip" install faster-whisper numpy
fi

if [ ! -x "$ROOT_DIR/bin/piper/piper" ]; then
  ARCH="$(uname -m)"
  if [ "$ARCH" = "x86_64" ]; then
    echo "[Install] Downloading Piper TTS runtime (linux_x86_64)..."
    curl -fL "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz" -o /tmp/piper.tar.gz
    tar -xzf /tmp/piper.tar.gz -C "$ROOT_DIR/bin"
    rm -f /tmp/piper.tar.gz
  else
    echo "[Warn] Non-x86_64 architecture ($ARCH): install Piper manually into bin/piper/piper"
  fi
fi

VOICE_BASE="https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/en/en_US/lessac/medium"
if [ ! -f "$ROOT_DIR/models/voices/en_US-lessac-medium.onnx" ]; then
  echo "[Install] Downloading Piper voice model (en_US-lessac-medium)..."
  curl -fL "$VOICE_BASE/en_US-lessac-medium.onnx" -o "$ROOT_DIR/models/voices/en_US-lessac-medium.onnx"
  curl -fL "$VOICE_BASE/en_US-lessac-medium.onnx.json" -o "$ROOT_DIR/models/voices/en_US-lessac-medium.onnx.json"
fi

if command -v ollama >/dev/null 2>&1; then
  if ! ollama list 2>/dev/null | grep -q "qwen2.5:1.5b"; then
    echo "[Install] Pulling local model qwen2.5:1.5b via Ollama..."
    ollama pull qwen2.5:1.5b
  else
    echo "[OK] Ollama model qwen2.5:1.5b already available"
  fi
else
  echo "[Warn] Ollama not found. Install from https://ollama.com then run: ollama pull qwen2.5:1.5b"
fi

NODE_BIN="$(command -v node)"
ICON_DIR="$HOME/.local/share/icons/hicolor/scalable/apps"
APP_DIR="$HOME/.local/share/applications"
SYSTEMD_DIR="$HOME/.config/systemd/user"

mkdir -p "$ICON_DIR" "$APP_DIR" "$SYSTEMD_DIR"
chmod +x "$ROOT_DIR/scripts/launch-ui.sh" "$ROOT_DIR/src/ui/app.py" "$ROOT_DIR/src/tools/portal_screenshot.py"

cat << 'SVGEOF' > "$ICON_DIR/com.lamberttech.LennoxAI.svg"
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#222631"/>
      <stop offset="100%" stop-color="#111318"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#ff6b35"/>
      <stop offset="100%" stop-color="#E95420"/>
    </linearGradient>
  </defs>
  <rect x="6" y="6" width="116" height="116" rx="28" fill="url(#bg)" stroke="#E95420" stroke-width="4"/>
  <path d="M36 30 H52 V82 H88 V98 H36 Z" fill="url(#accent)"/>
  <rect x="68" y="42" width="10" height="28" rx="5" fill="#eceff4"/>
  <rect x="84" y="32" width="10" height="38" rx="5" fill="#2ecc71"/>
</svg>
SVGEOF

cat << DESKTOPEOF > "$APP_DIR/com.lamberttech.LennoxAI.desktop"
[Desktop Entry]
Type=Application
Name=Lennox AI
Comment=Local-first, voice-first native AI assistant for Ubuntu and Linux
Exec=$ROOT_DIR/scripts/launch-ui.sh
Icon=com.lamberttech.LennoxAI
Terminal=false
Categories=Utility;System;
Keywords=AI;Assistant;Linux;Voice;Ollama;Lennox;
StartupNotify=true
StartupWMClass=com.lamberttech.LennoxAI
DESKTOPEOF

cat << SERVICEEOF > "$SYSTEMD_DIR/lennox-daemon.service"
[Unit]
Description=Lennox AI Local Linux Assistant Daemon
After=graphical-session.target pipewire.service network.target
PartOf=graphical-session.target

[Service]
Type=simple
WorkingDirectory=$ROOT_DIR
ExecStart=$NODE_BIN $ROOT_DIR/src/core/daemon.js
Restart=on-failure
RestartSec=3
Environment=NODE_ENV=production
Environment=LENNOX_PORT=47821

[Install]
WantedBy=graphical-session.target
SERVICEEOF

update-desktop-database "$APP_DIR" 2>/dev/null || true
gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor" 2>/dev/null || true

if command -v gsettings >/dev/null 2>&1; then
  LENNOX_ROOT="$ROOT_DIR" /usr/bin/python3 - << 'PYEOF'
import ast, os, subprocess
schema = "org.gnome.settings-daemon.plugins.media-keys"
key = "custom-keybindings"
slot = "/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/lennox-ai/"
cmd = os.path.join(os.environ["LENNOX_ROOT"], "scripts/launch-ui.sh")
raw = subprocess.check_output(["gsettings", "get", schema, key], text=True).strip()
current = [] if raw.startswith("@as") else ast.literal_eval(raw)
if slot not in current:
    current.append(slot)
    subprocess.check_call(["gsettings", "set", schema, key, str(current)])
base = f"{schema}.custom-keybinding:{slot}"
subprocess.check_call(["gsettings", "set", base, "name", "Open Lennox AI"])
subprocess.check_call(["gsettings", "set", base, "command", cmd])
subprocess.check_call(["gsettings", "set", base, "binding", "<Super><Alt>l"])
print("[OK] Bound global shortcut: Super + Alt + L")
PYEOF
fi

systemctl --user import-environment DISPLAY WAYLAND_DISPLAY XDG_CURRENT_DESKTOP XDG_SESSION_TYPE XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS 2>/dev/null || true
systemctl --user daemon-reload
systemctl --user enable --now lennox-daemon.service
systemctl --user restart lennox-daemon.service

echo ""
echo "=== Install Complete ==="
echo "Launch with Super + Alt + L or search 'Lennox AI' in the Ubuntu Apps menu."
