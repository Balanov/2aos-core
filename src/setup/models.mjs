// Локальная модель: поиск рантайма, подбор моделей, докачка, запись .env.
// Клиентский установщик вызывает это, чтобы агенты работали сразу после установки.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { brandModel, BRAND_RUNTIME, BRAND_COMPATIBLE_RUNTIME } from '../branding.mjs';

export const RUNTIMES = [
  { kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', label: BRAND_RUNTIME },
  { kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234', label: BRAND_COMPATIBLE_RUNTIME + ' (порт 1234)' },
  { kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:8080', label: BRAND_COMPATIBLE_RUNTIME + ' (порт 8080)' },
];

// Предпочтения: сначала модели, которые уже заведены в наших стендах.
export const TEXT_PREFERENCE = [
  'qwen3:8b', 'qwen3:14b', 'gemma3:12b:latest', 'gemma3:27b-qat:latest',
  'qwen35-9b-uncensored:latest', 'qwen3:4b', 'llama3.1:8b', 'llama3.2:3b',
];
export const TEXT_FALLBACK = /qwen|llama|gemma|mistral|phi|deepseek|granite/i;
export const VISION_HINTS = /(^|[:\-])(vl|vision|llava|minicpm-v|moondream|internvl)/i;
export const VISION_FALLBACK = /gemma3.*4b|gemma.*vision|moondream/i;

export const RECOMMENDED_TEXT = 'qwen3:8b';
export const RECOMMENDED_VISION = 'qwen3-vl:8b-instruct-q4_K_M';

async function getJson(url, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function listLocalModels(baseUrl) {
  const data = await getJson(baseUrl + '/api/tags');
  if (!data || !Array.isArray(data.models)) return null;
  return data.models
    .map((item) => ({ name: item.name || item.model, size: item.size || 0 }))
    .filter((item) => item.name);
}

export async function listOpenAiCompatible(baseUrl) {
  const data = await getJson(baseUrl + '/v1/models');
  if (!data || !Array.isArray(data.data)) return null;
  return data.data.map((item) => ({ name: item.id, size: 0 })).filter((item) => item.name);
}

export async function detectRuntimes() {
  const found = [];
  for (const runtime of RUNTIMES) {
    const models = runtime.kind === 'ollama'
      ? await listLocalModels(runtime.baseUrl)
      : await listOpenAiCompatible(runtime.baseUrl);
    if (models) found.push({ ...runtime, models, running: true });
  }
  return found;
}

function scoreText(name) {
  const index = TEXT_PREFERENCE.indexOf(name);
  if (index >= 0) return 1000 - index;
  if (TEXT_FALLBACK.test(name)) return 500;
  return 100;
}

export function pickBestModel(names) {
  for (const preferred of TEXT_PREFERENCE) {
    const hit = names.find((name) => name === preferred || name.startsWith(preferred));
    if (hit) return hit;
  }
  const ranked = names.map((name) => ({ name, score: scoreText(name) })).sort((a, b) => b.score - a.score);
  return ranked.length && ranked[0].score > 0 ? ranked[0].name : null;
}

export function pickVisionModel(names) {
  return names.find((name) => VISION_HINTS.test(name)) || names.find((name) => VISION_FALLBACK.test(name)) || null;
}

export function chooseModels(runtimes) {
  for (const runtime of runtimes) {
    const names = runtime.models.map((item) => item.name);
    let text = null;
    for (const preferred of TEXT_PREFERENCE) {
      const hit = names.find((name) => name === preferred || name.startsWith(preferred));
      if (hit) { text = hit; break; }
    }
    if (!text) {
      const ranked = names.map((name) => ({ name, score: scoreText(name) })).sort((a, b) => b.score - a.score);
      text = ranked.length ? ranked[0].name : null;
    }
    const vision = names.find((name) => VISION_HINTS.test(name))
      || names.find((name) => VISION_FALLBACK.test(name))
      || null;
    if (text) return { kind: runtime.kind, baseUrl: runtime.baseUrl, label: runtime.label, name: text, visionName: vision, available: names };
  }
  return null;
}

export async function pullModel(baseUrl, name, onProgress) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1000 * 60 * 90);
  try {
    const response = await fetch(baseUrl + '/api/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, stream: true }),
      signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new Error('локальный рантайм не ответил: HTTP ' + response.status);
    const decoder = new TextDecoder();
    let buffer = '';
    let last = '';
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const text = line.trim();
        if (!text) continue;
        let payload;
        try { payload = JSON.parse(text); } catch { continue; }
        if (payload.error) throw new Error(payload.error);
        const total = payload.total || 0;
        const completed = payload.completed || 0;
        const percent = total ? Math.min(100, Math.round((completed / total) * 100)) : 0;
        const message = payload.status || '';
        if (percent !== last || message) {
          last = percent;
          if (onProgress) onProgress({ percent, message, name });
        }
      }
    }
    return { ok: true, name };
  } finally {
    clearTimeout(timer);
  }
}

export function readEnvFile(dir) {
  const path = resolve(dir, '.env');
  if (!existsSync(path)) return {};
  const values = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

export function writeEnvFile(dir, values) {
  const path = resolve(dir, '.env');
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const lines = current.split(/\r?\n/).filter(Boolean);
  const keys = Object.keys(values);
  const out = [];
  for (const line of lines) {
    const match = line.match(/^([A-Z0-9_]+)=/);
    if (match && keys.includes(match[1])) {
      out.push(match[1] + '=' + values[match[1]]);
      keys.splice(keys.indexOf(match[1]), 1);
    } else {
      out.push(line);
    }
  }
  for (const key of keys) out.push(key + '=' + values[key]);
  writeFileSync(path, out.join('\n') + '\n', 'utf8');
  return path;
}

export function runCommand(command, args, onLine) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { shell: process.platform === 'win32' });
    let output = '';
    const handle = (chunk) => {
      const text = chunk.toString();
      output += text;
      if (onLine) for (const line of text.split(/\r?\n/)) if (line.trim()) onLine(line.trim());
    };
    child.stdout.on('data', handle);
    child.stderr.on('data', handle);
    child.on('error', (error) => resolvePromise({ ok: false, error: error.message, output }));
    child.on('close', (code) => resolvePromise({ ok: code === 0, code, output }));
  });
}

export async function installRuntime(label = BRAND_RUNTIME) {
  if (process.platform === 'win32') {
    const winget = await runCommand('winget', ['--version']);
    if (winget.ok) {
      const result = await runCommand('winget', ['install', '--id', 'Ollama.Ollama', '-e', '--silent',
        '--accept-source-agreements', '--accept-package-agreements']);
      if (result.ok) return { ok: true, how: 'winget' };
    }
    return { ok: false, how: 'winget', error: 'winget недоступен — установите локальный рантайм вручную', downloadUrl: 'https://ollama.com/download' };
  }
  const brew = await runCommand('which', ['brew']);
  if (brew.ok) {
    const result = await runCommand('brew', ['install', 'ollama']);
    if (result.ok) return { ok: true, how: 'brew' };
  }
  const result = await runCommand('bash', ['-lc', 'curl -fsSL https://ollama.com/install.sh | sh']);
  return { ok: result.ok, how: 'install.sh', error: result.ok ? null : result.output.slice(-400) };
}
