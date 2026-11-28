# Lennox AI

**Local-first, voice-first native AI assistant for Ubuntu Desktop (GNOME / Wayland).**

Lennox AI integrates directly with Ubuntu's native desktop stack—GTK4/Libadwaita, PipeWire, `systemd --user`, Polkit (`pkexec`), and XDG Desktop Portals—running 100% locally on CPU without cloud APIs, telemetry, or Electron overhead.

---

## Architecture

~~~text
┌────────────────────────────────────────────────────────────────────┐
│  Native Ubuntu UI  (src/ui/app.py · GTK4 + Libadwaita)             │
│  Dark-mode GNOME window · Dock launcher · Super+Alt+L hotkey       │
└───────────────────────────────┬────────────────────────────────────┘
                                │ HTTP + SSE (127.0.0.1:47821 only)
┌───────────────────────────────▼────────────────────────────────────┐
│  Lennox Background Daemon  (lennox-daemon.service · Node.js)       │
│  ├── Pre-flight System Profiler  (OS, kernel, apt/distro adapter)  │
│  ├── Deterministic Action Router (low-latency local intent match)  │
│  ├── Tiered Linux Tool Registry  (Read-Only / Portal / Polkit)     │
│  └── Security Audit Logger       (logs/audit.jsonl)                │
├───────────────────────────────┬────────────────────────────────────┤
│  Local LLM (Ollama)           │  Local Voice Pipeline (PipeWire)   │
│  qwen2.5:1.5b (warm in RAM)   │  • Adaptive VAD + "Hey Lennox"     │
│                               │  • faster-whisper (tiny.en, int8)  │
│                               │  • Piper TTS (lessac-medium)       │
└───────────────────────────────┴────────────────────────────────────┘
~~~

## Security & Wayland Compliance

| Tier | Scope | Examples | Enforcement |
| :--- | :--- | :--- | :--- |
| **Tier 1** | Read-only diagnostics | `get_system_status`, `check_drivers_hardware`, `check_network_wifi`, `check_service_logs` | Whitelisted `execFile` args (no shell interpolation) |
| **Tier 2** | Safe / Portal actions | `flush_dns_cache`, `take_screenshot` | Native `org.freedesktop.portal.Screenshot` over D-Bus (Wayland-safe, Snap-compatible) |
| **Tier 3** | Privileged changes | `restart_service`, `install_package` | Explicit UI confirmation card + native Ubuntu **Polkit (`pkexec`)** auth |

Every tool execution—approved, denied, or failed—is appended to `logs/audit.jsonl` and inspectable from the in-app **Audit** viewer.

## Resource Footprint (Measured on Ubuntu 26.04.1 LTS)

* **Daemon + STT Worker:** ~80–130 MB RSS idle (~265 MB peak under active transcription)
* **Idle Wake Listening:** Adaptive RMS noise-floor gating over PipeWire (`faster-whisper` stays idle during silence)
* **Privacy Controls:** Hardware-level mic close when `Wake OFF` is toggled; automatic wake-pause during Piper TTS playback

---

## Quick Install (Ubuntu 24.04 / 26.04 LTS)

~~~bash
git clone https://github.com/james108634/Lennox-AI.git ~/lennox-ai
cd ~/lennox-ai
bash scripts/install.sh
~~~

The installer verifies system packages, installs Node and Python dependencies, fetches the local Piper TTS voice and `qwen2.5:1.5b` model if needed, registers `lennox-daemon.service` under `systemd --user`, installs the desktop icon/launcher, and binds **`Super + Alt + L`**.

## Usage

* **Hands-Free:** Say *"Hey Lennox, check my status"* (one-shot) or *"Hey Lennox"* → wait for chime → speak your request (auto-stops on pause).
* **Global Hotkey:** Press **`Super + Alt + L`** from anywhere on Ubuntu Desktop.
* **Push-to-Talk:** Click **`🎙 Talk`** (auto-stops on silence, or click **`⏹ Stop`** early).
* **CLI Modes:** `npm start` (text) or `npm run voice` (terminal voice mode).

## Service Management

~~~bash
systemctl --user status lennox-daemon.service
systemctl --user restart lennox-daemon.service
journalctl --user -u lennox-daemon.service -f
curl -s http://127.0.0.1:47821/health
~~~
# Lennox-AI
# Lennox-AI
