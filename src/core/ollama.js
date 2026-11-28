import http from 'node:http';
import https from 'node:https';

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

export function chatWithOllama({ baseUrl, model, messages, maxTokens = 160, onToken }) {
  return new Promise((resolve, reject) => {
    const url = new URL('/api/chat', baseUrl);
    const client = url.protocol === 'https:' ? https : http;

    const payload = {
      model,
      messages,
      stream: true,
      keep_alive: '20m',
      options: {
        num_ctx: 1024,
        num_predict: maxTokens,
        repeat_penalty: 1.15,
        temperature: 0.4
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
