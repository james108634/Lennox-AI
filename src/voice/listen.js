import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const PYTHON_BIN = path.join(ROOT_DIR, '.venv/bin/python');
const WORKER_SCRIPT = path.join(__dirname, 'stt_worker.py');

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
    return new Promise((resolve, reject) => {
      this.proc = spawn(PYTHON_BIN, [WORKER_SCRIPT, this.modelSize], {
        stdio: ['pipe', 'pipe', 'pipe']
      });

      this.rl = readline.createInterface({ input: this.proc.stdout });
      let ready = false;
      let errBuf = '';

      this.proc.stderr.on('data', (d) => (errBuf += d.toString('utf8')));

      this.rl.on('line', (line) => {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (!ready && msg.ready) {
          ready = true;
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
        if (!ready) reject(new Error(`STT worker failed (${code}): ${errBuf}`));
      });
    });
  }

  sendCmd(obj) {
    if (this.proc && !this.proc.killed) {
      this.proc.stdin.write(JSON.stringify(obj) + '\n');
    }
  }

  setWakeEnabled(enabled) {
    this.wakeEnabled = Boolean(enabled);
    this.sendCmd({ cmd: 'set_wake', enabled: this.wakeEnabled });
  }

  pauseWake() {
    this.sendCmd({ cmd: 'pause' });
  }

  resumeWake() {
    this.sendCmd({ cmd: 'resume' });
  }

  startAutoCapture() {
    this.sendCmd({ cmd: 'start_capture' });
  }

  stopAutoCapture() {
    this.sendCmd({ cmd: 'stop_capture' });
  }

  transcribeFile(wavPath) {
    return new Promise((res, rej) => {
      this.pendingFile = { res, rej };
      this.sendCmd({ cmd: 'transcribe_file', path: wavPath });
    });
  }

  startRecording() {
    if (this.activeRec) throw new Error('Already recording');
    const tmpWav = path.join(os.tmpdir(), `lennox-rec-${Date.now()}.wav`);
    const proc = spawn(
      'pw-record',
      ['--rate=16000', '--channels=1', '--format=s16', tmpWav],
      { stdio: 'ignore' }
    );
    this.activeRec = { proc, tmpWav };
  }

  async stopRecordingAndTranscribe() {
    if (!this.activeRec) return '';
    const { proc, tmpWav } = this.activeRec;
    this.activeRec = null;

    try {
      await new Promise((resolve) => {
        if (proc.exitCode !== null) return resolve();
        proc.once('close', resolve);
        proc.kill('SIGINT');
      });

      const stat = await fs.stat(tmpWav).catch(() => null);
      if (!stat || stat.size <= 44) return '';

      return await this.transcribeFile(tmpWav);
    } finally {
      await fs.unlink(tmpWav).catch(() => {});
    }
  }

  async recordAndTranscribe(waitForStop) {
    this.startRecording();
    await waitForStop();
    return this.stopRecordingAndTranscribe();
  }

  stop() {
    if (this.activeRec) {
      try {
        this.activeRec.proc.kill('SIGINT');
      } catch {}
      this.activeRec = null;
    }
    if (this.proc && !this.proc.killed) {
      try {
        this.sendCmd({ cmd: 'exit' });
      } catch {}
      this.proc.kill();
    }
    if (this.rl) this.rl.close();
  }
}
