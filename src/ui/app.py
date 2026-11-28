#!/usr/bin/env python3
import json
import sys
import threading
import time
import urllib.error
import urllib.request

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
from gi.repository import Adw, Gdk, GLib, Gtk, Pango

API_BASE = "http://127.0.0.1:47821"

CSS = """
window {
    background-color: #13151a;
}
.lennox-header {
    background-color: #1a1d24;
    border-bottom: 1px solid #282d38;
}
.chip-btn {
    background-color: #1e222b;
    color: #d8dee9;
    border: 1px solid #2e3440;
    border-radius: 16px;
    padding: 5px 12px;
    font-size: 12px;
}
.chip-btn:hover {
    background-color: #2b313e;
    border-color: #E95420;
}
.bubble-user {
    background-color: #3b1e14;
    border: 1px solid #E95420;
    border-radius: 14px;
    padding: 10px 14px;
    color: #ffffff;
}
.bubble-ai {
    background-color: #1d212a;
    border: 1px solid #2c3240;
    border-radius: 14px;
    padding: 10px 14px;
    color: #eceff4;
}
.linux-card {
    background-color: #0d0f13;
    border: 1px solid #252b36;
    border-left: 3px solid #2ecc71;
    border-radius: 8px;
    padding: 10px 12px;
}
.linux-title {
    color: #2ecc71;
    font-weight: 700;
    font-size: 11px;
}
.linux-mono {
    font-family: monospace;
    font-size: 12px;
    color: #cbd5e1;
}
.polkit-card {
    background-color: #261812;
    border: 2px solid #E95420;
    border-radius: 10px;
    padding: 12px 14px;
}
.polkit-title {
    color: #ff7a45;
    font-weight: 700;
    font-size: 13px;
}
.polkit-cmd {
    background-color: #120d0a;
    border-radius: 6px;
    padding: 6px 10px;
    font-family: monospace;
    font-size: 12px;
    color: #ffd166;
}
.btn-approve {
    background-color: #E95420;
    color: #ffffff;
    font-weight: 700;
    border-radius: 8px;
    padding: 6px 14px;
}
.btn-approve:hover {
    background-color: #f46835;
}
.btn-deny {
    background-color: #2e3440;
    color: #e5e9f0;
    border-radius: 8px;
    padding: 6px 14px;
}
.status-label {
    color: #8b949e;
    font-size: 12px;
}
.input-bar {
    background-color: #1a1d24;
    border-top: 1px solid #282d38;
    padding: 10px 14px;
}
.mic-recording {
    background-color: #d93838;
    color: #ffffff;
    font-weight: 700;
}
.wake-active {
    color: #2ecc71;
}
.send-btn {
    background-color: #E95420;
    color: #ffffff;
    font-weight: 700;
}
"""


def api_request(method, path, payload=None, timeout=15):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(f"{API_BASE}{path}", data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


class LennoxWindow(Adw.ApplicationWindow):
    def __init__(self, app):
        super().__init__(application=app, title="Lennox AI")
        self.set_default_size(760, 680)

        self.speak_enabled = True
        self.wake_enabled = True
        self.is_recording = False
        self.is_busy = False
        self.active_polkit_note = None
        self.syncing_wake_btn = False

        root = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        self.set_content(root)

        # Native GNOME HeaderBar
        header = Adw.HeaderBar()
        header.add_css_class("lennox-header")
        self.title_widget = Adw.WindowTitle(title="Lennox AI", subtitle="Connecting to local daemon...")
        header.set_title_widget(self.title_widget)

        # Voice TTS Toggle
        self.tts_btn = Gtk.ToggleButton(label="Voice ON")
        self.tts_btn.set_active(True)
        self.tts_btn.set_tooltip_text("Toggle local Piper spoken replies")
        self.tts_btn.connect("toggled", self.on_toggle_tts)
        header.pack_start(self.tts_btn)

        # Hands-Free Wake Toggle
        self.wake_btn = Gtk.ToggleButton(label="Wake ON")
        self.wake_btn.set_active(True)
        self.wake_btn.add_css_class("wake-active")
        self.wake_btn.set_tooltip_text("Hands-free 'Hey Lennox' wake-word detection over PipeWire")
        self.wake_btn.connect("toggled", self.on_toggle_wake)
        header.pack_start(self.wake_btn)

        # Audit Log Button
        audit_btn = Gtk.Button(label="Audit")
        audit_btn.set_tooltip_text("View Polkit & OS tool audit log")
        audit_btn.connect("clicked", self.on_show_audit)
        header.pack_end(audit_btn)

        # Clear Chat Button
        clear_btn = Gtk.Button(label="Clear")
        clear_btn.connect("clicked", self.on_clear)
        header.pack_end(clear_btn)

        root.append(header)

        # Quick Demo Chips Row
        chips_bar = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        chips_bar.set_margin_top(10)
        chips_bar.set_margin_bottom(6)
        chips_bar.set_margin_start(14)
        chips_bar.set_margin_end(14)

        quick_prompts = [
            ("System Status", "Check my system status and disk health."),
            ("Check Drivers", "Check all of my drivers."),
            ("Wi-Fi Health", "Check my Wi-Fi connection."),
            ("Restart Bluetooth (Polkit)", "Restart my bluetooth service."),
        ]
        for label_text, prompt_text in quick_prompts:
            btn = Gtk.Button(label=label_text)
            btn.add_css_class("chip-btn")
            btn.connect("clicked", lambda _b, p=prompt_text: self.submit_prompt(p))
            chips_bar.append(btn)

        root.append(chips_bar)

        # Scrollable Chat Area
        self.scrolled = Gtk.ScrolledWindow()
        self.scrolled.set_vexpand(True)
        self.scrolled.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)

        self.chat_box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
        self.chat_box.set_margin_top(12)
        self.chat_box.set_margin_bottom(16)
        self.chat_box.set_margin_start(16)
        self.chat_box.set_margin_end(16)
        self.scrolled.set_child(self.chat_box)
        root.append(self.scrolled)

        # Status Line
        self.status_label = Gtk.Label(label="Listening for 'Hey Lennox' · 100% local on Ubuntu")
        self.status_label.add_css_class("status-label")
        self.status_label.set_xalign(0)
        self.status_label.set_margin_start(16)
        self.status_label.set_margin_bottom(6)
        root.append(self.status_label)

        # Bottom Input Bar
        input_bar = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        input_bar.add_css_class("input-bar")

        self.mic_btn = Gtk.Button(label="🎙 Talk")
        self.mic_btn.set_tooltip_text("Click to speak — auto-stops when you pause (or click Stop early)")
        self.mic_btn.connect("clicked", self.on_mic_clicked)
        input_bar.append(self.mic_btn)

        self.entry = Gtk.Entry()
        self.entry.set_hexpand(True)
        self.entry.set_placeholder_text("Say 'Hey Lennox' or type a prompt...")
        self.entry.connect("activate", self.on_send_clicked)
        input_bar.append(self.entry)

        self.send_btn = Gtk.Button(label="Send")
        self.send_btn.add_css_class("send-btn")
        self.send_btn.connect("clicked", self.on_send_clicked)
        input_bar.append(self.send_btn)

        root.append(input_bar)

        self.add_assistant_bubble(
            "Lennox AI is online locally. Say \"Hey Lennox\" hands-free, click Talk, or type a request below."
        )
        threading.Thread(target=self.refresh_health, daemon=True).start()
        threading.Thread(target=self.listen_daemon_events, daemon=True).start()

    def scroll_to_bottom(self):
        def _do_scroll():
            adj = self.scrolled.get_vadjustment()
            adj.set_value(adj.get_upper() - adj.get_page_size())
            return False

        GLib.idle_add(_do_scroll)

    def set_status(self, text):
        GLib.idle_add(self.status_label.set_label, text)

    def idle_status_text(self):
        if self.wake_enabled:
            return "Listening for 'Hey Lennox' · 100% local on Ubuntu"
        return "Ready · 100% local on Ubuntu"

    def refresh_health(self):
        try:
            info = api_request("GET", "/health")
            subtitle = f"{info['os']} · {info['model']} · Local"
            GLib.idle_add(self.title_widget.set_subtitle, subtitle)
            GLib.idle_add(self._sync_wake_toggle, bool(info.get("wakeEnabled", True)))
            if not info.get("modelReady"):
                self.set_status("Warming up local Qwen model in RAM...")
        except Exception as e:
            GLib.idle_add(self.title_widget.set_subtitle, "Daemon offline")
            self.set_status(f"Cannot reach Lennox daemon: {e}")

    def _sync_wake_toggle(self, enabled):
        self.wake_enabled = enabled
        self.syncing_wake_btn = True
        self.wake_btn.set_active(enabled)
        self.wake_btn.set_label("Wake ON" if enabled else "Wake OFF")
        if enabled:
            self.wake_btn.add_css_class("wake-active")
        else:
            self.wake_btn.remove_css_class("wake-active")
        self.syncing_wake_btn = False
        if not self.is_busy and not self.is_recording:
            self.status_label.set_label(self.idle_status_text())
        return False

    def listen_daemon_events(self):
        while True:
            try:
                req = urllib.request.Request(f"{API_BASE}/events", method="GET")
                with urllib.request.urlopen(req, timeout=None) as resp:
                    current_event = "message"
                    for raw_line in resp:
                        line = raw_line.decode("utf-8").rstrip("\r\n")
                        if line.startswith("event: "):
                            current_event = line[7:].strip()
                        elif line.startswith("data: "):
                            payload = json.loads(line[6:])
                            if current_event == "wake_triggered":
                                GLib.idle_add(self._on_wake_triggered)
                            elif current_event == "wake_command":
                                cmd = (payload.get("text") or "").strip()
                                if cmd:
                                    GLib.idle_add(self._on_wake_command, cmd)
                            elif current_event == "capture_result":
                                text = (payload.get("text") or "").strip()
                                GLib.idle_add(self._on_capture_result, text)
                            elif current_event == "capture_timeout":
                                GLib.idle_add(self._on_capture_timeout)
                            elif current_event == "state_change":
                                st = payload.get("state")
                                if "wakeEnabled" in payload:
                                    GLib.idle_add(self._sync_wake_toggle, bool(payload["wakeEnabled"]))
                                if st == "transcribing":
                                    GLib.idle_add(self._set_mic_transcribing)
            except Exception:
                time.sleep(2.0)

    def _on_wake_triggered(self):
        self.present()
        self.is_recording = True
        self.mic_btn.set_sensitive(True)
        self.mic_btn.set_label("⏹ Listening")
        self.mic_btn.add_css_class("mic-recording")
        self.status_label.set_label("Hey Lennox heard — speak now (auto-stops when you pause)...")
        return False

    def _on_wake_command(self, text):
        self.present()
        self._reset_mic()
        if not self.is_busy:
            self.submit_prompt(text)
        return False

    def _on_capture_result(self, text):
        self._reset_mic()
        if text:
            self.submit_prompt(text)
        else:
            self.status_label.set_label(f"Heard nothing — {self.idle_status_text()}")
        return False

    def _on_capture_timeout(self):
        self._reset_mic()
        if not self.is_busy:
            self.status_label.set_label(self.idle_status_text())
        return False

    def _set_mic_transcribing(self):
        if self.is_recording:
            self.is_recording = False
            self.mic_btn.set_sensitive(False)
            self.mic_btn.set_label("Transcribing...")
            self.mic_btn.remove_css_class("mic-recording")
            self.status_label.set_label("Transcribing locally with faster-whisper...")
        return False

    def on_toggle_tts(self, btn):
        self.speak_enabled = btn.get_active()
        btn.set_label("Voice ON" if self.speak_enabled else "Voice OFF")

    def on_toggle_wake(self, btn):
        if self.syncing_wake_btn:
            return
        enabled = btn.get_active()
        self.wake_enabled = enabled
        btn.set_label("Wake ON" if enabled else "Wake OFF")
        if enabled:
            btn.add_css_class("wake-active")
        else:
            btn.remove_css_class("wake-active")
        if not self.is_busy and not self.is_recording:
            self.status_label.set_label(self.idle_status_text())
        threading.Thread(
            target=lambda: api_request("POST", "/wake", {"enabled": enabled}),
            daemon=True,
        ).start()

    def on_clear(self, _btn):
        while child := self.chat_box.get_first_child():
            self.chat_box.remove(child)
        self.active_polkit_note = None
        threading.Thread(target=lambda: api_request("POST", "/clear"), daemon=True).start()
        self.add_assistant_bubble("Conversation cleared.")

    def on_show_audit(self, _btn):
        def _fetch():
            try:
                data = api_request("GET", "/audit")
                logs = data.get("logs", [])
                lines = []
                for e in reversed(logs):
                    cmd = f" | {e['command']}" if e.get("command") else ""
                    lines.append(f"{e['timestamp'][:19]}Z | Tier {e['tier']} | {e['tool']} | {e['status']}{cmd}")
                body = "\n".join(lines) if lines else "(No actions logged yet)"
            except Exception as e:
                body = f"Failed to load audit log: {e}"
            GLib.idle_add(self._open_audit_window, body)

        threading.Thread(target=_fetch, daemon=True).start()

    def _open_audit_window(self, body_text):
        win = Adw.Window(transient_for=self, modal=True, title="Lennox Security Audit Log")
        win.set_default_size(640, 400)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        win.set_content(box)

        hb = Adw.HeaderBar()
        hb.set_title_widget(Adw.WindowTitle(title="Security Audit Log", subtitle="logs/audit.jsonl"))
        box.append(hb)

        sc = Gtk.ScrolledWindow()
        sc.set_vexpand(True)
        lbl = Gtk.Label(label=body_text)
        lbl.add_css_class("linux-mono")
        lbl.set_xalign(0)
        lbl.set_yalign(0)
        lbl.set_selectable(True)
        lbl.set_wrap(True)
        lbl.set_margin_top(12)
        lbl.set_margin_bottom(12)
        lbl.set_margin_start(14)
        lbl.set_margin_end(14)
        sc.set_child(lbl)
        box.append(sc)
        win.present()
        return False

    def add_user_bubble(self, text):
        row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL)
        row.set_halign(Gtk.Align.END)

        lbl = Gtk.Label(label=text)
        lbl.set_wrap(True)
        lbl.set_wrap_mode(Pango.WrapMode.WORD_CHAR)
        lbl.set_max_width_chars(56)
        lbl.set_xalign(0)
        lbl.set_selectable(True)
        lbl.add_css_class("bubble-user")

        row.append(lbl)
        self.chat_box.append(row)
        self.scroll_to_bottom()

    def add_assistant_bubble(self, initial_text=""):
        row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL)
        row.set_halign(Gtk.Align.START)

        lbl = Gtk.Label(label=initial_text)
        lbl.set_wrap(True)
        lbl.set_wrap_mode(Pango.WrapMode.WORD_CHAR)
        lbl.set_max_width_chars(62)
        lbl.set_xalign(0)
        lbl.set_selectable(True)
        lbl.add_css_class("bubble-ai")

        row.append(lbl)
        self.chat_box.append(row)
        self.scroll_to_bottom()
        return lbl

    def add_linux_card(self, tool_name, output_text):
        # Update lingering Polkit card label once the privileged tool finishes
        if self.active_polkit_note is not None:
            low = output_text.lower()
            if "failed" in low or "cancelled" in low or "error" in low:
                self.active_polkit_note.set_label("Auth failed or cancelled.")
            else:
                self.active_polkit_note.set_label("Approved & executed.")
            self.active_polkit_note = None

        card = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        card.add_css_class("linux-card")

        title = Gtk.Label(label=f"LIVE LINUX OUTPUT · {tool_name}")
        title.add_css_class("linux-title")
        title.set_xalign(0)
        card.append(title)

        body = Gtk.Label(label=output_text)
        body.add_css_class("linux-mono")
        body.set_wrap(True)
        body.set_wrap_mode(Pango.WrapMode.WORD_CHAR)
        body.set_xalign(0)
        body.set_selectable(True)
        card.append(body)

        self.chat_box.append(card)
        self.scroll_to_bottom()
        return False

    def add_polkit_card(self, payload):
        card = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
        card.add_css_class("polkit-card")

        title = Gtk.Label(label=f"APPROVAL REQUIRED · TIER {payload['tier']} ({payload['tool']})")
        title.add_css_class("polkit-title")
        title.set_xalign(0)
        card.append(title)

        reason = Gtk.Label(label=payload["reason"])
        reason.set_xalign(0)
        reason.set_wrap(True)
        card.append(reason)

        cmd = Gtk.Label(label=payload["command"])
        cmd.add_css_class("polkit-cmd")
        cmd.set_xalign(0)
        cmd.set_selectable(True)
        card.append(cmd)

        btn_row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        approve_btn = Gtk.Button(label="Approve via Polkit")
        approve_btn.add_css_class("btn-approve")
        deny_btn = Gtk.Button(label="Deny")
        deny_btn.add_css_class("btn-deny")
        status_note = Gtk.Label(label="")
        status_note.add_css_class("status-label")

        def decide(approved):
            approve_btn.set_sensitive(False)
            deny_btn.set_sensitive(False)
            if approved:
                self.active_polkit_note = status_note
                status_note.set_label("Waiting for Ubuntu Polkit auth...")
            else:
                self.active_polkit_note = None
                status_note.set_label("Denied by user.")
            threading.Thread(
                target=lambda: api_request("POST", "/approve", {"id": payload["id"], "approved": approved}),
                daemon=True,
            ).start()

        approve_btn.connect("clicked", lambda _b: decide(True))
        deny_btn.connect("clicked", lambda _b: decide(False))

        btn_row.append(approve_btn)
        btn_row.append(deny_btn)
        btn_row.append(status_note)
        card.append(btn_row)

        self.chat_box.append(card)
        self.scroll_to_bottom()
        return False

    def on_mic_clicked(self, _btn):
        if self.is_busy and not self.is_recording:
            return

        if not self.is_recording:
            self.is_recording = True
            self.mic_btn.set_label("⏹ Stop")
            self.mic_btn.add_css_class("mic-recording")
            self.set_status("Listening on PipeWire mic — auto-stops when you pause...")

            def _start():
                try:
                    api_request("POST", "/voice/capture/start", timeout=30)
                except Exception as e:
                    GLib.idle_add(self._reset_mic)
                    self.set_status(f"Mic error: {e}")

            threading.Thread(target=_start, daemon=True).start()
        else:
            self.is_recording = False
            self.mic_btn.set_sensitive(False)
            self.mic_btn.set_label("Transcribing...")
            self.mic_btn.remove_css_class("mic-recording")
            self.set_status("Transcribing locally with faster-whisper...")

            def _stop():
                try:
                    api_request("POST", "/voice/capture/stop", timeout=15)
                except Exception as e:
                    GLib.idle_add(self._reset_mic)
                    self.set_status(f"Stop error: {e}")

            threading.Thread(target=_stop, daemon=True).start()

    def _reset_mic(self):
        self.is_recording = False
        self.mic_btn.set_sensitive(not self.is_busy)
        self.mic_btn.set_label("🎙 Talk")
        self.mic_btn.remove_css_class("mic-recording")
        return False

    def on_send_clicked(self, _widget):
        text = self.entry.get_text().strip()
        if not text:
            return
        self.entry.set_text("")
        self.submit_prompt(text)

    def submit_prompt(self, text):
        if self.is_busy:
            return False
        self.is_busy = True
        self.send_btn.set_sensitive(False)
        self.mic_btn.set_sensitive(False)
        self.add_user_bubble(text)
        self.set_status("Lennox thinking locally...")

        threading.Thread(target=self._stream_chat, args=(text,), daemon=True).start()
        return False

    def _stream_chat(self, text):
        bubble_holder = {"label": None, "buffer": ""}

        def append_token(tok):
            if bubble_holder["label"] is None:
                bubble_holder["label"] = self.add_assistant_bubble("")
            bubble_holder["buffer"] += tok
            bubble_holder["label"].set_label(bubble_holder["buffer"])
            self.scroll_to_bottom()
            return False

        def finish_ui(status_msg):
            self.is_busy = False
            self.active_polkit_note = None
            self.send_btn.set_sensitive(True)
            self.mic_btn.set_sensitive(True)
            self.status_label.set_label(status_msg)
            self.entry.grab_focus()
            return False

        try:
            body = json.dumps({"text": text, "speak": self.speak_enabled}).encode("utf-8")
            req = urllib.request.Request(
                f"{API_BASE}/chat",
                data=body,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=None) as resp:
                current_event = "message"
                for raw_line in resp:
                    line = raw_line.decode("utf-8").rstrip("\r\n")
                    if line.startswith("event: "):
                        current_event = line[7:].strip()
                    elif line.startswith("data: "):
                        payload = json.loads(line[6:])
                        if current_event == "route":
                            acts = payload.get("actions") or []
                            if acts:
                                self.set_status(f"Running Linux tools: {', '.join(acts)}...")
                        elif current_event == "tool_result":
                            GLib.idle_add(self.add_linux_card, payload["name"], payload["output"])
                            self.set_status("Summarizing live system data locally...")
                        elif current_event == "approval_required":
                            GLib.idle_add(self.add_polkit_card, payload)
                            self.set_status("Approval required — confirm Tier 3 action above.")
                        elif current_event == "token":
                            GLib.idle_add(append_token, payload["text"])
                        elif current_event == "done":
                            elapsed = payload.get("elapsed", 0)
                            wake_hint = " · Listening for 'Hey Lennox'" if self.wake_enabled else ""
                            GLib.idle_add(finish_ui, f"Done in {elapsed}s{wake_hint}")
                        elif current_event == "error":
                            GLib.idle_add(append_token, f"\n[Error] {payload.get('message')}")
                            GLib.idle_add(finish_ui, "Error during inference.")
        except Exception as e:
            GLib.idle_add(append_token, f"[Connection Error] {e}")
            GLib.idle_add(finish_ui, "Disconnected from local daemon.")


class LennoxApp(Adw.Application):
    def __init__(self):
        super().__init__(application_id="com.lamberttech.LennoxAI")

    def do_activate(self):
        Adw.StyleManager.get_default().set_color_scheme(Adw.ColorScheme.FORCE_DARK)
        provider = Gtk.CssProvider()
        if hasattr(provider, "load_from_string"):
            provider.load_from_string(CSS)
        else:
            provider.load_from_data(CSS.encode("utf-8"))
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(),
            provider,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION,
        )

        win = self.props.active_window
        if not win:
            win = LennoxWindow(self)
        win.present()


if __name__ == "__main__":
    app = LennoxApp()
    sys.exit(app.run(sys.argv))
