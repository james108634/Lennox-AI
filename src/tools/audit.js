import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOG_DIR = path.resolve(__dirname, '../../logs');
const AUDIT_FILE = path.join(LOG_DIR, 'audit.jsonl');

export async function logAudit(entry) {
  await fs.mkdir(LOG_DIR, { recursive: true });
  const record = {
    timestamp: new Date().toISOString(),
    ...entry
  };
  await fs.appendFile(AUDIT_FILE, JSON.stringify(record) + '\n', 'utf8');
}

export async function readRecentAudit(limit = 10) {
  try {
    const raw = await fs.readFile(AUDIT_FILE, 'utf8');
    const lines = raw.trim().split('\n').filter(Boolean);
    return lines.slice(-limit).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
