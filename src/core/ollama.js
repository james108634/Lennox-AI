import http from 'node:http';
import https from 'node:https';

export const LENNOX_SYSTEM_PROMPT = `You are Lennox, a local-first AI assistant for thefortress.tech.
Rules:
- Be direct, practical, and concise.
- Never claim you ran a command, restarted a service, opened a URL, or modified files unless an executed tool result in this turn confirms it.
- If no tool was executed and a system action or live external state is requested, say clearly that no tool ran instead of fabricating results.`;

export function buildGroundedMessages(messages = [], executedActions = [], systemPrompt = LENNOX_SYSTEM_PROMPT) {
  const safeMessages = Array.isArray(messages) ? messages : [];
  const hasSystem = safeMessages.some((m) => m && m.role === 'system');
  const out = hasSystem ? [...safeMessages] : [{ role: 'system', content: systemPrompt }, ...safeMessages];

  if (Array.isArray(executedActions) && executedActions.length > 0) {
    out.push({
      role: 'system',
      content: `Executed tool results for this turn:\n${JSON.stringify(executedActions, null, 2)}`
    });
  } else {
    out.push({
      role: 'system',
      content: 'No system tools were executed in this turn. Do not claim any system action or file/service change occurred.'
    });
  }

  return out;
}

export async function warmModel(baseUrl, model) {
  try {
    await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [], keep_alive: '20m' }),
      signal: AbortSignal.timeout(45000)
    });
  } catch {
    // Non-fatal: model will load on first prompt
  }
}

export function chatWithOllama({
  baseUrl,
  model,
  messages,
  executedActions = [],
  maxTokens = 160,
  temperature = 0.25,
  onToken
}) {
  return new Promise((resolve, reject) => {
    const url = new URL('/api/chat', baseUrl);
    const client = url.protocol === 'https:' ? https : http;
    const groundedMessages = buildGroundedMessages(messages, executedActions);

    const payload = {
      model,
      messages: groundedMessages,
      stream: true,
      keep_alive: '20m',
      options: {
        num_ctx: 2048,
        num_predict: maxTokens,
        repeat_penalty: 1.15,
        temperature
      }
    };

    if (model.toLowerCase().startsWith('qwen3')) {
      payload.think = false;
    }

    const body = JSON.stringify(payload);

    const req = client.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body)
        },
        timeout: 0
      },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let errBody = '';
          res.on('data', (c) => (errBody += c.toString('utf8')));
          res.on('end', () => reject(new Error(`Ollama API error (${res.statusCode}): ${errBody}`)));
          return;
        }

        let buffer = '';
        let fullContent = '';
        let streamError = null;

        const handleLine = (line) => {
          if (!line.trim()) return;
          let parsed;
          try {
            parsed = JSON.parse(line);
          } catch {
            return;
          }
          if (parsed.error) {
            streamError = parsed.error;
            return;
          }
          const content = parsed.message?.content;
          if (content) {
            fullContent += content;
            if (onToken) onToken(content);
          }
        };

        res.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) handleLine(line);
        });

        res.on('end', () => {
          if (buffer.trim()) handleLine(buffer);
          if (streamError) {
            reject(new Error(`Ollama stream error: ${streamError}`));
            return;
          }
          resolve({ message: { role: 'assistant', content: fullContent } });
        });
      }
    );

    req.on('error', (err) => reject(err));
    req.write(body);
    req.end();
  });
}
