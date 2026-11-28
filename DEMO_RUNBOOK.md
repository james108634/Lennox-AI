# Lennox AI — Canonical / Ubuntu Desktop Demo Runbook

**Target Runtime:** 2 minutes 30 seconds – 3 minutes 00 seconds  
**Core Message:** A native, zero-cloud Ubuntu AI assistant built on GTK4/Libadwaita, PipeWire, XDG Desktop Portals, and Polkit—running locally on modest consumer CPU hardware.

---

## Pre-Flight Checklist (2 Minutes Before Recording)

1. Verify daemon & models are warm:
   ~~~bash
   curl -s http://127.0.0.1:47821/health | python3 -m json.tool
   ~~~
   Confirm `"modelReady": true`, `"voiceReady": true`, `"wakeEnabled": true`, `"voiceState": "listening"`.
2. Open Lennox once, click **Clear**, verify **`Voice ON`** and **`Wake ON`** are active, then **close** the window so the demo starts on a clean Ubuntu desktop.
3. Optional: Disconnect Wi-Fi or show `127.0.0.1:47821` to prove 100% offline execution.
4. Set system volume so Piper's spoken responses record cleanly without mic feedback.

---

## Shot-by-Shot Script

| Time | Action | What Appears on Screen | Narration / Key Point |
| :--- | :--- | :--- | :--- |
| **0:00 – 0:25** | Start on a clean Ubuntu 26.04 desktop (Lennox closed, icon pinned in dock). Say aloud: **"Hey Lennox, check my status."** | Two-tone chime plays → GTK4/Libadwaita window opens automatically → green `get_system_status` card renders instantly → local Piper voice speaks 2-sentence summary. | *"Lennox runs as a lightweight `systemd --user` daemon (~130 MB RSS) with adaptive PipeWire wake detection. No cloud APIs, no Electron—native GTK4 and Libadwaita."* |
| **0:25 – 1:00** | Click **Check Drivers** (or say **"Hey Lennox, check all of my drivers"**). | Green `check_drivers_hardware` card shows kernel version, `amdgpu`, `iwlwifi`, `r8169`, `snd_hda_intel`, `btusb`, and `Unclaimed devices: 0`. | *"Deterministic local tool routing parses live kernel modules in milliseconds, so the small local LLM only summarizes verified OS output instead of hallucinating."* |
| **1:00 – 1:35** | Say **"Hey Lennox, take a screenshot of this window."** Pick the window in GNOME's native overlay. | Ubuntu's Wayland screenshot portal appears → saves PNG to `~/Pictures/Screenshots/` → green card prints exact file path → Piper confirms filename. | *"Instead of breaking Wayland isolation, Lennox delegates capture to `org.freedesktop.portal.Screenshot` over D-Bus—ready for strict Snap confinement."* |
| **1:35 – 2:15** | Click **Restart Bluetooth (Polkit)** → click **Approve via Polkit** → enter Ubuntu password. | Orange Tier 3 card displays exact command (`pkexec systemctl restart bluetooth`) → Ubuntu native auth dialog pops → card flips to **`Approved & executed.`** → green card confirms restart. | *"Privileged system changes never run silently. Tier 3 actions require explicit UI confirmation plus native Ubuntu Polkit authentication."* |
| **2:15 – 2:45** | Click **Audit** in the HeaderBar, scroll briefly, then toggle **Wake OFF** and press `Super + Alt + L`. | Modal shows timestamped `logs/audit.jsonl` trail across Tiers 1–3; `Wake OFF` immediately releases PipeWire mic. | *"Every read, portal call, and Polkit action is logged locally, and users have a one-click privacy cutoff on the microphone."* |

---

## Likely Canonical Engineering Q&A

* **Why Node.js + GTK4 Python instead of Electron?**  
  Avoids bundling Chromium (~300+ MB idle overhead) while keeping native GNOME dark mode, Wayland HiDPI scaling, and standard D-Bus/Gio bindings.
* **Can this be packaged as a Snap?**  
  Yes. UI/daemon communicate over loopback (`127.0.0.1`), audio uses PipeWire, screenshots already use `org.freedesktop.portal.Screenshot`, and Tier 3 operations delegate cleanly to Polkit.
* **What about non-Ubuntu distros or larger GPUs?**  
  The pre-flight profiler abstracts distro package managers (`apt`, `dnf`, `pacman`, `zypper`) and Ollama swaps seamlessly to larger GPU-accelerated models when VRAM is present.
