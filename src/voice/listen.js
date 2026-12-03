import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const PYTHON_BIN = path.join(ROOT_DIR, '.venv/bin/python');
const WORKER_SCRIPT = path.join(__dirname, 'stt_worker.py');
const IS_HEADLESS = ['1', 'true', 'yes'].includes(String(process.env.LENNOX_HEADLESS || '').toLowerCase());

export class VoiceListener extends EventEmitter {
  constructor(modelSize = 'tiny.en') {
    super();
    this.modelSize = modelSize;
    this.proc = null;
    this.rl = null;
    this.pendingFile = null;
    this.activeRec = null;
    this.wakeEnabled = false;
  }

  start() {
    if (IS_HEADLESS) {
      return Promise.resolve({ ready: true, headless: true });
    }

    if (!fs.existsSync(PYTHON_BIN)) {
      return Promise.reject(new Error(`Voice Python environment not found at ${PYTHON_BIN}`));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      this.proc = spawn(PYTHON_BIN, [WORKER_SCRIPT, this.modelSize], {
        stdio: ['pipe', 'pipe', 'pipe']
      });

      this.rl = readline.createInterface({ input: this.proc.stdout });
      let ready = false;
      let errBuf = '';

      this.proc.stderr.on('data', (d) => (errBuf += d.toString('utf8')));

      this.proc.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(new Error(`STT worker spawn error: ${err.message}`));
        }
      });

      this.rl.on('line', (line) => {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (!ready && msg.ready) {
          ready = true;
          settled = true;
          resolve(msg);
          return;
        }

        if (msg.event === 'file_result' || (!msg.event && this.pendingFile)) {
          if (this.pendingFile) {
            const { res, rej } = this.pendingFile;
            this.pendingFile = null;
            if (msg.ok) res(msg.text);
            else rej(new Error(msg.error || 'STT failed'));
          }
          return;
        }

        if (msg.event) {
          this.emit(msg.event, msg);
        }
      });

      this.proc.on('exit', (code) => {
        if (!ready && !settled) {
          settled = true;
          reject(new Error(`STT worker failed (${code}): ${errBuf}`));
        }
      });
    });
  }

  sendCmd(obj) {
    if (this.proc && !this.proc.killed && this.proc.stdin) {
      this.proc.stdin.write(JSON.stringify(obj) + '\n');
    }
  }

  setWakeEnabled(enabled) {
    this.wakeEnabled = Boolean(enabled);
    if (!IS_HEADLESS) {
      this.sendCmd({ cmd: 'set_wake', enabled: this.wakeEnabled });
    }
  }

  pauseWake() {
    if (!IS_HEADLESS) {
      this.sendCmd({ cmd: 'pause' });
    }
  }

  resumeWake() {
    if (!IS_HEADLESS) {
      this.sendCmd({ cmd: 'resume' });
    }
  }

  startAutoCapture() {
    if (!IS_HEADLESS) {
      this.sendCmd({ cmd: 'start_capture' });
    }
  }

  stopAutoCapture() {
    if (!IS_HEADLESS) {
      this.sendCmd({ cmd: 'stop_capture' });
    }
  }

  transcribeFile(wavPath) {
    if (IS_HEADLESS) {
      return Promise.reject(new Error('Voice transcription unavailable in headless mode'));
    }
    return new Promise((res, rej) => {
      this.pendingFile = { res, rej };
      this.sendCmd({ cmd: 'transcribe_file', path: wavPath });
    });
  }

  startRecording() {
    if (IS_HEADLESS) {
      throw new Error('Voice recording unavailable in headless mode');
    }
    if (this.activeRec) throw new Error('Already recording');
    const tmpWav = path.join(os.tmpdir(), `lennox-rec-${Date.now()}.wav`);
    const proc = spawn(
      'pw-record',
      ['--rate=16000', '--channels=1', '--format=s16', tmpWav],
      { stdio: 'ignore' }
    );
    proc.on('error', () => {});
    this.activeRec = { proc, tmpWav };
  }

  async stopRecordingAndTranscribe() {
    if (!this.activeRec) return '';
    const { proc, tmpWav } = this.activeRec;
    this.activeRec = null;
    try {
      proc.kill('SIGTERM');
    } catch {}
    try {
      await fs.promises.unlink(tmpWav);
    } catch {}
    return '';
  }

  stop() {
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill('SIGTERM');
      } catch {}
      this.proc = null;
    }
  }
}
