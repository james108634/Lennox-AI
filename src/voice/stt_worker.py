import atexit
from collections import deque
import json
import queue
import re
import subprocess
import sys
import threading
import time
import wave
import numpy as np
from faster_whisper import WhisperModel

MODEL_SIZE = sys.argv[1] if len(sys.argv) > 1 else "tiny.en"
SAMPLE_RATE = 16000
FRAME_SAMPLES = 1600  # 100 ms
FRAME_BYTES = FRAME_SAMPLES * 2  # s16le mono

LINUX_PROMPT = (
    "Hey Lennox, Lennox, Ubuntu, Linux, Debian, restart, Bluetooth, Wi-Fi, "
    "NetworkManager, systemd, drivers, hardware, kernel, apt, Polkit, "
    "screenshot, flush DNS, nginx, docker."
)

# Matches "Hey/Hi/Okay Lennox" (including common tiny.en phonetic slips like "Hey Linux")
# or standalone "Lennox", while ignoring plain "Linux" in normal conversation.
WAKE_RE = re.compile(
    r"(?:^|\b)(?:(?:hey|hi|okay|ok|yo)\s*[,!]?\s*"
    r"(?:lennox|lenox|lenix|lennux|lenex|lennon|linux)"
    r"|(?:lennox|lenox|lenix|lennux))\b[,!?:.\s]*",
    re.IGNORECASE,
)

emit_lock = threading.Lock()
state_lock = threading.Lock()
job_queue = queue.Queue(maxsize=4)
stop_all = threading.Event()

state = {
    "wake_enabled": False,
    "paused": False,
    "mode": "idle",           # "idle" | "wake" | "capture"
    "capture_origin": "manual",  # "manual" | "wake"
    "manual_stop": False,
    "mute_until": 0.0,
    "transcribing": False,
}

pw_proc = None


def emit(obj):
    with emit_lock:
        print(json.dumps(obj), flush=True)


def close_pw():
    global pw_proc
    if pw_proc is not None:
        try:
            pw_proc.terminate()
            pw_proc.wait(timeout=1.0)
        except Exception:
            try:
                pw_proc.kill()
            except Exception:
                pass
        pw_proc = None


atexit.register(close_pw)


def load_wav_16k(wav_path):
    try:
        with wave.open(wav_path, "rb") as wf:
            frames = wf.readframes(wf.getnframes())
            if frames:
                return np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    except Exception:
        pass

    with open(wav_path, "rb") as f:
        raw = f.read()
    idx = raw.find(b"data")
    pcm = raw[idx + 8:] if idx != -1 else raw[44:]
    pcm = pcm[: len(pcm) - (len(pcm) % 2)]
    return np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0


def read_exact(stream, size):
    chunks = []
    remaining = size
    while remaining > 0:
        chunk = stream.read(remaining)
        if not chunk:
            return b""
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


model = WhisperModel(MODEL_SIZE, device="cpu", compute_type="int8", cpu_threads=4)


def transcribe_audio(audio):
    if audio.size < 3200:  # < 200 ms
        return ""
    segments, _ = model.transcribe(
        audio,
        beam_size=1,
        language="en",
        vad_filter=True,
        initial_prompt=LINUX_PROMPT,
    )
    return " ".join(seg.text.strip() for seg in segments).strip()


def transcribe_loop():
    while not stop_all.is_set():
        try:
            job = job_queue.get(timeout=0.25)
        except queue.Empty:
            continue

        kind = job["kind"]
        try:
            if kind == "file":
                audio = load_wav_16k(job["path"])
                text = transcribe_audio(audio)
                emit({"event": "file_result", "id": job.get("id"), "ok": True, "text": text})
                continue

            with state_lock:
                state["transcribing"] = True

            text = transcribe_audio(job["audio"])

            if kind == "wake_utterance":
                m = WAKE_RE.search(text)
                if m:
                    remainder = text[m.end():].strip(" ,.!?:;")
                    if len(remainder) >= 3:
                        emit({"event": "wake_command", "text": remainder, "raw": text})
                    else:
                        with state_lock:
                            state["mode"] = "capture"
                            state["capture_origin"] = "wake"
                            state["manual_stop"] = False
                            state["mute_until"] = time.monotonic() + 0.45
                        emit({"event": "wake_triggered", "raw": text})
                        emit({"event": "state_change", "state": "recording"})
            elif kind == "capture":
                origin = job.get("origin", "manual")
                with state_lock:
                    state["mode"] = "wake" if state["wake_enabled"] else "idle"
                if origin == "wake":
                    if text:
                        emit({"event": "wake_command", "text": text, "raw": text})
                    else:
                        emit({"event": "capture_timeout"})
                else:
                    emit({"event": "capture_result", "ok": True, "text": text})
                with state_lock:
                    next_st = "listening" if (state["wake_enabled"] and not state["paused"]) else "idle"
                emit({"event": "state_change", "state": next_st})
        except Exception as e:
            if kind == "file":
                emit({"event": "file_result", "id": job.get("id"), "ok": False, "error": str(e)})
            else:
                emit({"event": "error", "message": str(e)})
        finally:
            with state_lock:
                state["transcribing"] = False


def audio_loop():
    global pw_proc
    noise_floor = 0.010
    pre_buffer = deque(maxlen=5)  # 500 ms pre-roll
    speech_frames = []
    speaking = False
    quiet_count = 0
    capture_started_at = 0.0
    prev_mode = "idle"

    while not stop_all.is_set():
        with state_lock:
            need_mic = state["wake_enabled"] or state["mode"] == "capture"
            mode = state["mode"]
            paused = state["paused"]
            transcribing = state["transcribing"]
            manual_stop = state["manual_stop"]
            mute_until = state["mute_until"]
            capture_origin = state["capture_origin"]

        if not need_mic:
            if pw_proc is not None:
                close_pw()
            speech_frames.clear()
            pre_buffer.clear()
            speaking = False
            quiet_count = 0
            prev_mode = "idle"
            time.sleep(0.1)
            continue

        if pw_proc is None or pw_proc.poll() is not None:
            close_pw()
            try:
                pw_proc = subprocess.Popen(
                    [
                        "pw-record",
                        "--raw",
                        f"--rate={SAMPLE_RATE}",
                        "--channels=1",
                        "--format=s16",
                        "--latency=100ms",
                        "-",
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    bufsize=0,
                )
            except Exception as e:
                emit({"event": "error", "message": f"pw-record failed: {e}"})
                time.sleep(1.0)
                continue

        raw = read_exact(pw_proc.stdout, FRAME_BYTES)
        if not raw:
            close_pw()
            time.sleep(0.2)
            continue

        now = time.monotonic()

        # Reset buffers cleanly on mode transitions
        if mode != prev_mode:
            speech_frames.clear()
            pre_buffer.clear()
            speaking = False
            quiet_count = 0
            if mode == "capture":
                capture_started_at = now
            prev_mode = mode

        # Handle manual stop button during capture
        if mode == "capture" and manual_stop:
            with state_lock:
                state["manual_stop"] = False
                state["mode"] = "wake" if state["wake_enabled"] else "idle"
            audio = np.concatenate(speech_frames) if speech_frames else np.zeros(0, dtype=np.float32)
            speech_frames.clear()
            speaking = False
            quiet_count = 0
            emit({"event": "state_change", "state": "transcribing"})
            job_queue.put({"kind": "capture", "origin": capture_origin, "audio": audio})
            prev_mode = "transition"
            continue

        # Discard audio while paused (Piper speaking / busy), chime playing, or transcribing
        if (paused and mode != "capture") or now < mute_until or transcribing:
            speech_frames.clear()
            pre_buffer.clear()
            speaking = False
            quiet_count = 0
            if mode == "capture" and now < mute_until:
                capture_started_at = now
            continue

        frame = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
        rms = float(np.sqrt(np.mean(frame * frame)))
        speech_thresh = max(0.015, noise_floor * 2.6)
        is_voice = rms >= speech_thresh

        if not speaking:
            noise_floor = min(0.035, max(0.004, noise_floor * 0.96 + rms * 0.04))
            pre_buffer.append(frame)

            if is_voice:
                speaking = True
                quiet_count = 0
                speech_frames = list(pre_buffer)
                pre_buffer.clear()
            elif mode == "capture" and (now - capture_started_at) >= 5.5:
                with state_lock:
                    state["mode"] = "wake" if state["wake_enabled"] else "idle"
                if capture_origin == "wake":
                    emit({"event": "capture_timeout"})
                else:
                    emit({"event": "capture_result", "ok": True, "text": ""})
                with state_lock:
                    next_st = "listening" if (state["wake_enabled"] and not state["paused"]) else "idle"
                emit({"event": "state_change", "state": next_st})
                prev_mode = "transition"
        else:
            speech_frames.append(frame)
            if is_voice:
                quiet_count = 0
            else:
                quiet_count += 1

            silence_limit = 12 if mode == "capture" else 9   # 1.2s for command, 0.9s for wake
            max_frames = 120 if mode == "capture" else 70    # 12s max command, 7s max wake

            if quiet_count >= silence_limit or len(speech_frames) >= max_frames:
                audio = np.concatenate(speech_frames)
                speech_frames.clear()
                speaking = False
                quiet_count = 0

                if mode == "capture":
                    with state_lock:
                        state["mode"] = "wake" if state["wake_enabled"] else "idle"
                    emit({"event": "state_change", "state": "transcribing"})
                    job_queue.put({"kind": "capture", "origin": capture_origin, "audio": audio})
                    prev_mode = "transition"
                elif mode == "wake" and audio.size >= 4800:  # >= 300 ms
                    if not job_queue.full():
                        job_queue.put({"kind": "wake_utterance", "audio": audio})


t_transcribe = threading.Thread(target=transcribe_loop, daemon=True)
t_audio = threading.Thread(target=audio_loop, daemon=True)
t_transcribe.start()
t_audio.start()

emit({"ready": True, "model": MODEL_SIZE})

for raw_line in sys.stdin:
    line = raw_line.strip()
    if not line:
        continue
    if line == "__EXIT__":
        break

    # Support both new JSON commands and legacy plain wav_path lines
    if line.startswith("{"):
        try:
            msg = json.loads(line)
        except Exception:
            continue
        cmd = msg.get("cmd")
        if cmd == "exit":
            break
        elif cmd == "set_wake":
            enabled = bool(msg.get("enabled"))
            with state_lock:
                state["wake_enabled"] = enabled
                if state["mode"] != "capture":
                    state["mode"] = "wake" if enabled else "idle"
                st = "listening" if (enabled and not state["paused"]) else ("paused" if enabled else "idle")
            emit({"event": "state_change", "state": st, "wakeEnabled": enabled})
        elif cmd == "pause":
            with state_lock:
                state["paused"] = True
            emit({"event": "state_change", "state": "paused"})
        elif cmd == "resume":
            with state_lock:
                state["paused"] = False
                state["mute_until"] = time.monotonic() + 0.45
                st = "listening" if state["wake_enabled"] else "idle"
            emit({"event": "state_change", "state": st})
        elif cmd == "start_capture":
            with state_lock:
                state["mode"] = "capture"
                state["capture_origin"] = "manual"
                state["manual_stop"] = False
                state["mute_until"] = 0.0
            emit({"event": "state_change", "state": "recording"})
        elif cmd == "stop_capture":
            with state_lock:
                if state["mode"] == "capture":
                    state["manual_stop"] = True
        elif cmd == "transcribe_file":
            job_queue.put({"kind": "file", "id": msg.get("id"), "path": msg.get("path")})
    else:
        job_queue.put({"kind": "file", "id": None, "path": line})

stop_all.set()
close_pw()
