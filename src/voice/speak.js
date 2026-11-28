import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const PIPER_BIN = path.join(ROOT_DIR, 'bin/piper/piper');
const VOICE_MODEL = path.join(ROOT_DIR, 'models/voices/en_US-lessac-medium.onnx');
const CHIME_WAV = path.join(os.tmpdir(), 'lennox-wake-chime.wav');

function runPipe(cmd, args, stdinText = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: [stdinText !== null ? 'pipe' : 'ignore', 'ignore', 'pipe']
    });
    let errText = '';
    child.stderr.on('data', (d) => (errText += d.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with ${code}: ${errText.trim()}`));
    });
    if (stdinText !== null) {
      child.stdin.write(stdinText);
      child.stdin.end();
    }
  });
}

function buildChimeBuffer() {
  const sampleRate = 16000;
  const durationSec = 0.18;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  const split = Math.floor(numSamples * 0.45);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const freq = i < split ? 587.33 : 880.0; // D5 -> A5 soft chime
    const env = Math.sin(Math.PI * (i / numSamples));
    const sample = Math.round(Math.sin(2 * Math.PI * freq * t) * env * 0.25 * 32767);
    buf.writeInt16LE(sample, 44 + i * 2);
  }
  return buf;
}

export async function playChime() {
  try {
    await fs.access(CHIME_WAV).catch(async () => {
      await fs.writeFile(CHIME_WAV, buildChimeBuffer());
    });
    await runPipe('pw-play', [CHIME_WAV]);
  } catch {
    // Non-fatal if audio sink is momentarily unavailable
  }
}

function cleanForSpeech(text) {
  return text
    .replace(/```[\s\S]*?```/g, ' Code block omitted. ')
    .replace(/[`*_#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function speak(text) {
  const spoken = cleanForSpeech(text);
  if (!spoken) return;

  const tmpWav = path.join(os.tmpdir(), `lennox-tts-${Date.now()}.wav`);
  try {
    await runPipe(PIPER_BIN, ['--model', VOICE_MODEL, '--output_file', tmpWav], spoken);
    await runPipe('pw-play', [tmpWav]);
  } finally {
    await fs.unlink(tmpWav).catch(() => {});
  }
}
