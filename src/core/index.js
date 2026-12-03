import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSystemScan } from '../profiler/scan.js';
import { chatWithOllama, warmModel } from './ollama.js';
import { planActions } from './router.js';
import { executeTool } from '../tools/registry.js';
import { readRecentAudit } from '../tools/audit.js';
import { VoiceListener } from '../voice/listen.js';
import { speak } from '../voice/speak.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_PATH = path.resolve(__dirname, '../../config/lennox.json');
const MAX_HISTORY_MESSAGES = 4;

function buildSystemPrompt(profile) {
  const domain = profile?.domain || 'thefortress.tech';
  return `You are Lennox, a local-first native AI assistant on ${profile.os.prettyName} (${profile.adapter.family}/${profile.adapter.pkgManager}, ${profile.hardware.totalRamGB}GB RAM) for ${domain}.
You DO have local Linux diagnostic access and Polkit-gated control when tools execute. Never claim a command, service restart, URL open, or file change occurred unless an executed tool result in this turn confirms it.
Keep answers natural and brief (2 sentences max for system summaries, suitable for speaking aloud). Never repeat bullet lists already shown on screen.`;
}

function selectModel(config, route) {
  if (route === 'coding' && config.models?.code) {
    return config.models.code;
  }
  return config.models?.chat || 'qwen2.5:1.5b';
}

async function loadConfig() {
  const raw = await fs.readFile(CONFIG_PATH, 'utf8');
  return JSON.parse(raw);
}

function trimHistory(messages) {
  if (messages.length <= MAX_HISTORY_MESSAGES + 1) return;
  const systemMsg = messages[0];
  const recent = messages.slice(-MAX_HISTORY_MESSAGES);
  messages.length = 0;
  messages.push(systemMsg, ...recent);
}

async function main() {
  const voiceMode = process.argv.includes('--voice');
  let speakEnabled = voiceMode;
  let listener = null;

  console.log('\n[Lennox] Running pre-flight system check...');
  const profile = await runSystemScan();
  const config = await loadConfig();
  if (config.domain) profile.domain = config.domain;

  process.stdout.write(`[Lennox] Warming up ${config.models.chat} in RAM...`);
  await warmModel(config.ollamaUrl, config.models.chat);
  process.stdout.write(' Ready!\n');

  if (voiceMode) {
    console.log('[Lennox] Loading local faster-whisper (tiny.en, int8 CPU)...');
    listener = new VoiceListener('tiny.en');
    await listener.start();
    console.log('[Lennox] Local Voice Ready (faster-whisper + Piper)');
  }

  console.log(`[Lennox] Online on ${profile.os.prettyName} (${profile.adapter.family}/${profile.adapter.pkgManager})`);
  console.log(`[Lennox] Models: chat=${config.models.chat}, code=${config.models.code || config.models.chat} | Streaming: ON | Polkit: ${profile.environment.polkitAvailable ? 'Ready' : 'Missing'} | Voice: ${speakEnabled ? 'ON' : 'OFF'}`);
  console.log('[Lennox] Commands: /talk (or v) to speak, /speak to toggle TTS, /scan, /audit, /model <name>, /clear, /exit\n');

  if (speakEnabled) {
    await speak('Lennox is online on Ubuntu. Ready when you are.').catch(() => {});
  }

  const rl = readline.createInterface({ input, output });
  const messages = [{ role: 'system', content: buildSystemPrompt(profile) }];

  const askApproval = async ({ tier, tool, command, reason }) => {
    console.log('\n┌─────────────────────────────────────────────────────');
    console.log(`│ APPROVAL REQUIRED — TIER ${tier} (${tool})`);
    console.log(`│ Reason:  ${reason}`);
    console.log(`│ Command: ${command}`);
    console.log('└─────────────────────────────────────────────────────');
    if (speakEnabled) {
      await speak(`Approval required. ${reason}. Check the screen to confirm.`).catch(() => {});
    }
    const answer = await rl.question('Approve and authenticate via Polkit? [y/N]: ');
    return ['y', 'yes'].includes(answer.trim().toLowerCase());
  };

  const announce = (msg) => console.log(`\n${msg}`);

  try {
    while (true) {
      let rawInput;
      try {
        rawInput = await rl.question('\nYou > ');
      } catch (err) {
        if (err?.code === 'ABORT_ERR') break;
        throw err;
      }

      let userText = rawInput.trim();
      if (!userText) continue;

      if (userText === '/exit' || userText === '/quit') break;

      if (userText === '/clear') {
        messages.length = 1;
        console.log('[Lennox] Conversation cleared.');
        continue;
      }

      if (userText === '/speak') {
        speakEnabled = !speakEnabled;
        console.log(`[Lennox] Spoken replies (Piper): ${speakEnabled ? 'ON' : 'OFF'}`);
        continue;
      }

      if (userText === '/scan') {
        const fresh = await runSystemScan();
        if (config.domain) fresh.domain = config.domain;
        messages[0].content = buildSystemPrompt(fresh);
        console.log(`[Lennox] Re-scanned: ${fresh.os.prettyName} | Failed units: ${fresh.environment.failedSystemdUnits.length}`);
        continue;
      }

      if (userText === '/audit') {
        const logs = await readRecentAudit(10);
        console.log('\n=== RECENT AUDIT LOG ===');
        if (!logs.length) console.log('(empty)');
        for (const entry of logs) {
          console.log(`${entry.timestamp} | Tier ${entry.tier} | ${entry.tool} | ${entry.status}${entry.command ? ` | ${entry.command}` : ''}`);
        }
        continue;
      }

      if (userText.startsWith('/model ')) {
        const chosen = userText.slice(7).trim();
        config.models.chat = chosen;
        config.models.code = chosen;
        console.log(`[Lennox] Switched active model to: ${chosen}`);
        continue;
      }

      if (userText === '/talk' || userText === 'v') {
        if (!listener) {
          console.log('[Lennox] Initializing local faster-whisper (tiny.en)...');
          listener = new VoiceListener('tiny.en');
          await listener.start();
        }
        console.log('[Mic] Listening... speak now, then press Enter to stop.');
        let spoken = '';
        try {
          spoken = await listener.recordAndTranscribe(async () => {
            await rl.question('');
          });
        } catch (micErr) {
          console.error(`[Mic Error] ${micErr.message}`);
          continue;
        }
        if (!spoken) {
          console.log('[Mic] Heard nothing — try again.');
          continue;
        }
        console.log(`[Heard] "${spoken}"`);
        userText = spoken;
      }

      const plan = planActions(userText);
      const activeModel = selectModel(config, plan.route);
      console.log(`[Route: ${plan.route} -> model=${activeModel}${plan.actions.length ? ` | actions=${plan.actions.map((a) => a.name).join(', ')}` : ' (chat)'}]`);

      let promptForModel = userText;
      let maxTokens = plan.route === 'coding' ? 320 : 160;
      const executedActions = [];

      if (plan.actions.length > 0) {
        const results = [];
        for (const action of plan.actions) {
          console.log(`[Tool] Executing ${action.name}(${JSON.stringify(action.args)})...`);
          try {
            const out = await executeTool(action.name, action.args, {
              profile,
              askApproval,
              announce
            });
            results.push(out);
            executedActions.push({ name: action.name, args: action.args, ok: true, output: out });
            console.log('\n┌── LIVE LINUX OUTPUT ────────────────────────────────');
            for (const line of out.split('\n')) console.log(`│ ${line}`);
            console.log('└─────────────────────────────────────────────────────');
          } catch (toolErr) {
            const errMsg = `Error: ${toolErr.message}`;
            results.push(errMsg);
            executedActions.push({ name: action.name, args: action.args, ok: false, error: toolErr.message });
          }
        }
        promptForModel = `User asked: "${userText}"\nThe live Linux output is already displayed to the user:\n${results.join('\n')}\nGive a 2-sentence spoken summary of the key takeaway (do NOT repeat the full list).`;
        maxTokens = 85;
      }

      messages.push({ role: 'user', content: promptForModel });
      trimHistory(messages);

      const t0 = Date.now();
      let startedStream = false;
      process.stdout.write('[Lennox thinking...]');

      try {
        const response = await chatWithOllama({
          baseUrl: config.ollamaUrl,
          model: activeModel,
          messages,
          executedActions,
          maxTokens,
          onToken: (tok) => {
            if (!startedStream) {
              process.stdout.write('\r                      \r\nLennox > ');
              startedStream = true;
            }
            process.stdout.write(tok);
          }
        });

        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        if (!startedStream) {
          process.stdout.write(`\r                      \r\nLennox (${elapsed}s) > (no output received)\n`);
        } else {
          process.stdout.write(`  (${elapsed}s)\n`);
        }

        messages.push(response.message);
        trimHistory(messages);

        if (speakEnabled && response.message.content) {
          await speak(response.message.content).catch((e) => {
            console.error(`[Voice Error] ${e.message}`);
          });
        }
      } catch (err) {
        process.stdout.write('\r                      \r');
        console.error(`\n[Error] ${err.message}`);
        messages.pop();
      }
    }
  } finally {
    if (listener) listener.stop();
    rl.close();
    console.log('\n[Lennox] Shutting down.');
  }
}

main();
