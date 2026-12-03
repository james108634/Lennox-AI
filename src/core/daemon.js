import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSystemScan } from '../profiler/scan.js';
import { chatWithOllama, warmModel } from './ollama.js';
import { planActions } from './router.js';
import { executeTool } from '../tools/registry.js';
import { readRecentAudit } from '../tools/audit.js';
import { VoiceListener } from '../voice/listen.js';
import { speak, playChime } from '../voice/speak.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const CONFIG_PATH = path.resolve(ROOT_DIR, 'config/lennox.json');
const UI_SCRIPT = path.resolve(ROOT_DIR, 'src/ui/app.py');
const PORT = Number(process.env.LENNOX_PORT || 47821);
const HOST = '127.0.0.1';
const IS_HEADLESS = ['1', 'true', 'yes'].includes(String(process.env.LENNOX_HEADLESS || '').toLowerCase());
const MAX_HISTORY_MESSAGES = 4;

let profile = null;
let config = null;
let messages = [];
let listener = null;
let voiceInitPromise = null;
let modelReady = false;
let wakeEnabled = !IS_HEADLESS;
let voiceState = 'idle';
let queuedWakeCommand = null;
const pendingApprovals = new Map();
const eventClients = new Set();

function buildSystemPrompt(prof) {
  const domain = prof?.domain || 'thefortress.tech';
  return `You are Lennox, a local-first native AI assistant on ${prof.os.prettyName} (${prof.adapter.family}/${prof.adapter.pkgManager}, ${prof.hardware.totalRamGB}GB RAM) for ${domain}.
You DO have local Linux diagnostic access and Polkit-gated control when tools execute. Never claim a command, service restart, URL open, or file change occurred unless an executed tool result in this turn confirms it.
Keep answers natural and brief (2 sentences max for system summaries, suitable for speaking aloud). Never repeat bullet lists already shown on screen.`;
}

function selectModel(route) {
  if (route === 'coding' && config?.models?.code) {
    return config.models.code;
  }
  return config?.models?.chat || 'qwen2.5:1.5b';
}

function trimHistory() {
  if (messages.length <= MAX_HISTORY_MESSAGES + 1) return;
  const systemMsg = messages[0];
  messages = [systemMsg, ...messages.slice(-MAX_HISTORY_MESSAGES)];
}

function broadcastEvent(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of eventClients) {
    if (!client.writableEnded) {
      client.write(frame);
    } else {
      eventClients.delete(client);
    }
  }
}

function ensureUiVisible() {
  if (IS_HEADLESS || eventClients.size > 0) return;
  try {
    const child = spawn('/usr/bin/python3', [UI_SCRIPT], {
      detached: true,
      stdio: 'ignore',
      env: process.env
    });
    child.unref();
    console.log('[Daemon] Launched Lennox UI on wake trigger');
  } catch (err) {
    console.error('[Daemon] Failed to launch UI:', err.message);
  }
}

async function ensureVoice() {
  if (IS_HEADLESS) return null;
  if (listener) return listener;
  if (!voiceInitPromise) {
    voiceInitPromise = (async () => {
      const vl = new VoiceListener('tiny.en');
      await vl.start();

      vl.on('state_change', (msg) => {
        voiceState = msg.state || voiceState;
        broadcastEvent('state_change', { state: voiceState, wakeEnabled });
      });

      vl.on('wake_triggered', () => {
        console.log('[Daemon] Wake word detected ("Hey Lennox") — listening for command...');
        playChime();
        ensureUiVisible();
        broadcastEvent('wake_triggered', {});
      });

      vl.on('wake_command', (msg) => {
        const text = (msg.text || '').trim();
        if (!text) return;
        console.log(`[Daemon] Wake command heard: "${text}"`);
        playChime();
        if (eventClients.size === 0) {
          queuedWakeCommand = { text, ts: Date.now() };
          ensureUiVisible();
        } else {
          broadcastEvent('wake_command', { text });
        }
      });

      vl.on('capture_result', (msg) => {
        broadcastEvent('capture_result', { text: (msg.text || '').trim() });
      });

      vl.on('capture_timeout', () => {
        broadcastEvent('capture_timeout', {});
      });

      vl.on('error', (msg) => {
        console.error('[Daemon] Voice worker error:', msg.message);
      });

      listener = vl;
      vl.setWakeEnabled(wakeEnabled);
      console.log(`[Daemon] faster-whisper (tiny.en) ready | Wake word: ${wakeEnabled ? 'ON' : 'OFF'}`);
      return vl;
    })().catch((err) => {
      voiceInitPromise = null;
      throw err;
    });
  }
  return voiceInitPromise;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk.toString('utf8')));
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        headless: IS_HEADLESS,
        os: profile.os.prettyName,
        adapter: `${profile.adapter.family}/${profile.adapter.pkgManager}`,
        desktop: profile.environment.desktop,
        model: config.models.chat,
        codeModel: config.models.code || config.models.chat,
        modelReady,
        voiceReady: Boolean(listener),
        wakeEnabled,
        voiceState,
        polkitAvailable: profile.environment.polkitAvailable
      });
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.write(`event: state_change\ndata: ${JSON.stringify({ state: voiceState, wakeEnabled })}\n\n`);
      eventClients.add(res);

      if (queuedWakeCommand && Date.now() - queuedWakeCommand.ts < 8000) {
        const cmd = queuedWakeCommand.text;
        queuedWakeCommand = null;
        res.write(`event: wake_command\ndata: ${JSON.stringify({ text: cmd })}\n\n`);
      }

      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 20000);

      req.on('close', () => {
        clearInterval(heartbeat);
        eventClients.delete(res);
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/audit') {
      const logs = await readRecentAudit(20);
      return sendJson(res, 200, { ok: true, logs });
    }

    if (req.method === 'POST' && url.pathname === '/clear') {
      messages = [{ role: 'system', content: buildSystemPrompt(profile) }];
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/scan') {
      profile = await runSystemScan();
      if (config?.domain) profile.domain = config.domain;
      messages[0] = { role: 'system', content: buildSystemPrompt(profile) };
      return sendJson(res, 200, { ok: true, profile });
    }

    if (req.method === 'POST' && url.pathname === '/wake') {
      const { enabled } = await readJsonBody(req);
      wakeEnabled = Boolean(enabled);
      if (!IS_HEADLESS) {
        const vl = await ensureVoice();
        if (vl) vl.setWakeEnabled(wakeEnabled);
      }
      broadcastEvent('state_change', { state: wakeEnabled ? 'listening' : 'idle', wakeEnabled });
      return sendJson(res, 200, { ok: true, wakeEnabled });
    }

    if (req.method === 'POST' && url.pathname === '/approve') {
      const { id, approved } = await readJsonBody(req);
      const pending = pendingApprovals.get(id);
      if (!pending) return sendJson(res, 404, { ok: false, error: 'Approval ID not found' });
      pendingApprovals.delete(id);
      pending.resolve(Boolean(approved));
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/voice/capture/start') {
      if (IS_HEADLESS) return sendJson(res, 400, { ok: false, error: 'Voice capture disabled in headless mode' });
      const vl = await ensureVoice();
      vl.startAutoCapture();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/voice/capture/stop') {
      if (IS_HEADLESS) return sendJson(res, 400, { ok: false, error: 'Voice capture disabled in headless mode' });
      const vl = await ensureVoice();
      vl.stopAutoCapture();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/voice/start') {
      if (IS_HEADLESS) return sendJson(res, 400, { ok: false, error: 'Voice capture disabled in headless mode' });
      const vl = await ensureVoice();
      vl.startRecording();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/voice/stop') {
      if (IS_HEADLESS) return sendJson(res, 400, { ok: false, error: 'Voice capture disabled in headless mode' });
      const vl = await ensureVoice();
      const text = await vl.stopRecordingAndTranscribe();
      return sendJson(res, 200, { ok: true, text });
    }

    if (req.method === 'POST' && url.pathname === '/chat') {
      const { text, speak: shouldSpeak = !IS_HEADLESS } = await readJsonBody(req);
      const userText = (text || '').trim();
      if (!userText) return sendJson(res, 400, { ok: false, error: 'Empty prompt' });

      const allowSpeak = Boolean(shouldSpeak) && !IS_HEADLESS;
      if (listener) listener.pauseWake();
      let resumedAfterTts = false;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });

      const sendEvent = (event, data) => {
        if (!res.writableEnded) {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        }
      };

      const activeApprovalIds = [];
      res.on('close', () => {
        if (!res.writableEnded) {
          for (const id of activeApprovalIds) {
            const p = pendingApprovals.get(id);
            if (p) {
              pendingApprovals.delete(id);
              p.resolve(false);
            }
          }
        }
        if (!resumedAfterTts && listener) listener.resumeWake();
      });

      const askApproval = async ({ tier, tool, command, reason }) => {
        const id = crypto.randomUUID();
        activeApprovalIds.push(id);
        sendEvent('approval_required', { id, tier, tool, command, reason });
        if (allowSpeak) {
          speak(`Approval required. ${reason}. Check the window to confirm.`).catch(() => {});
        }
        return new Promise((resolve) => {
          pendingApprovals.set(id, { resolve });
        });
      };

      const announce = (msg) => sendEvent('status', { message: msg });

      const plan = planActions(userText);
      const activeModel = selectModel(plan.route);
      sendEvent('route', {
        route: plan.route,
        model: activeModel,
        actions: plan.actions.map((a) => a.name)
      });

      let promptForModel = userText;
      let maxTokens = plan.route === 'coding' ? 320 : 160;
      const executedActions = [];

      if (plan.actions.length > 0) {
        const results = [];
        for (const action of plan.actions) {
          sendEvent('tool_start', { name: action.name, args: action.args });
          try {
            const out = await executeTool(action.name, action.args, {
              profile,
              askApproval,
              announce
            });
            results.push(out);
            executedActions.push({ name: action.name, args: action.args, ok: true, output: out });
            sendEvent('tool_result', { name: action.name, output: out });
          } catch (toolErr) {
            const errMsg = `Error: ${toolErr.message}`;
            results.push(errMsg);
            executedActions.push({ name: action.name, args: action.args, ok: false, error: toolErr.message });
            sendEvent('tool_result', { name: action.name, output: errMsg });
          }
        }
        promptForModel = `User asked: "${userText}"\nThe live Linux output is already displayed to the user:\n${results.join('\n')}\nGive a 2-sentence spoken summary of the key takeaway (do NOT repeat the full list).`;
        maxTokens = 85;
      }

      messages.push({ role: 'user', content: promptForModel });
      trimHistory();

      const t0 = Date.now();
      try {
        const response = await chatWithOllama({
          baseUrl: config.ollamaUrl,
          model: activeModel,
          messages,
          executedActions,
          maxTokens,
          onToken: (tok) => sendEvent('token', { text: tok })
        });

        const elapsed = Number(((Date.now() - t0) / 1000).toFixed(1));
        messages.push(response.message);
        trimHistory();

        sendEvent('done', { elapsed, text: response.message.content });
        res.end();

        if (allowSpeak && response.message.content) {
          resumedAfterTts = true;
          speak(response.message.content)
            .catch((e) => console.error('[Daemon] TTS error:', e.message))
            .finally(() => {
              if (listener) listener.resumeWake();
            });
        } else if (listener) {
          resumedAfterTts = true;
          listener.resumeWake();
        }
      } catch (err) {
        messages.pop();
        sendEvent('error', { message: err.message });
        res.end();
        if (listener) {
          resumedAfterTts = true;
          listener.resumeWake();
        }
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    console.error('[Daemon] Request error:', err);
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: err.message });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

async function startDaemon() {
  console.log('[Daemon] Running pre-flight system scan...');
  profile = await runSystemScan();
  config = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf8'));
  if (config.domain) profile.domain = config.domain;
  messages = [{ role: 'system', content: buildSystemPrompt(profile) }];

  server.listen(PORT, HOST, () => {
    console.log(`[Daemon] Lennox API listening on http://${HOST}:${PORT} (headless=${IS_HEADLESS})`);
  });

  warmModel(config.ollamaUrl, config.models.chat).then(() => {
    modelReady = true;
    console.log(`[Daemon] Model ${config.models.chat} warm in RAM`);
  });

  if (!IS_HEADLESS) {
    ensureVoice().catch((err) => {
      console.error('[Daemon] Background voice init warning:', err.message);
    });
  }
}

process.on('SIGINT', () => {
  if (listener) listener.stop();
  server.close(() => process.exit(0));
});
process.on('SIGTERM', () => {
  if (listener) listener.stop();
  server.close(() => process.exit(0));
});

startDaemon();
