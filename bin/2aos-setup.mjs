#!/usr/bin/env node
/**
 * Настройка локальной модели на машине клиента.
 *
 *   node bin/2aos-setup.mjs                 # найти рантайм, подобрать модели, записать .env
 *   node bin/2aos-setup.mjs --install-runtime # поставить локальный рантайм 2AOS, если его нет
 *   node bin/2aos-setup.mjs --pull          # докачать нужные модели с прогрессом
 *   node bin/2aos-setup.mjs --json          # вывод в JSON (для UI)
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  detectRuntimes, chooseModels, pullModel, writeEnvFile, installRuntime,
  RECOMMENDED_TEXT, RECOMMENDED_VISION,
} from '../src/setup/models.mjs';
import { brandModel } from '../src/branding.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const wantInstall = args.includes('--install-runtime');
const wantPull = args.includes('--pull');
const asJson = args.includes('--json');

const say = (...items) => { if (!asJson) console.log(...items); };
const report = { steps: [], ok: false };

async function main() {
  say('[1/4] Ищу локальный рантайм модели 2AOS...');
  let runtimes = await detectRuntimes();
  report.steps.push({ step: 'runtime', ok: runtimes.length > 0, detail: runtimes.map((r) => r.label + ' · ' + r.models.length + ' моделей') });
  if (!runtimes.length) {
    say('      рантайм не найден');
    if (!wantInstall) {
      say('      подсказка: node bin/2aos-setup.mjs --install-runtime --pull');
      report.ok = false;
      return report;
    }
    say('      ставлю локальный рантайм 2AOS...');
    const install = await installRuntime();
    say('      ' + (install.ok ? 'установлено (' + install.how + ')' : 'не получилось: ' + install.error));
    report.steps.push({ step: 'install', ok: install.ok, detail: install.how + (install.error ? ': ' + install.error : ''), downloadUrl: install.downloadUrl || null });
    if (!install.ok) { report.ok = false; return report; }
    await new Promise((r) => setTimeout(r, 8000));
    runtimes = await detectRuntimes();
    if (!runtimes.length) { say('      после установки рантайм не отвечает'); report.ok = false; return report; }
  }
  say('      найдено: ' + runtimes.map((r) => r.label + ' @ ' + r.baseUrl).join(', '));

  say('[2/4] Подбираю модели...');
  let chosen = chooseModels(runtimes);
  if (!chosen) {
    say('      в рантайме нет подходящих моделей');
    report.steps.push({ step: 'choose', ok: false });
    report.ok = false;
    return report;
  }
  say('      текст: ' + brandModel(chosen.name) + ' · зрение: ' + (chosen.visionName ? brandModel(chosen.visionName) : 'не найдено'));
  report.steps.push({ step: 'choose', ok: true, detail: brandModel(chosen.name) + ' / ' + (chosen.visionName ? brandModel(chosen.visionName) : '—') });

  const missing = [];
  if (!chosen.available.includes(chosen.name)) missing.push(chosen.name);
  if (!chosen.visionName) missing.push(RECOMMENDED_VISION);
  if (missing.length) {
    say('[3/4] Докачиваю модели: ' + missing.map(brandModel).join(', ') + ' (это несколько ГБ — один раз на машину)...');
    if (!wantPull) {
      say('      пропускаю загрузку (нужен флаг --pull)');
      report.steps.push({ step: 'pull', ok: false, detail: 'нужен --pull' });
    } else {
      let ok = true;
      for (const name of missing) {
        const result = await pullModel(chosen.baseUrl, name, (p) => {
          if (p.percent) say('      ' + brandModel(name) + ': ' + p.percent + '%');
        }).catch((error) => ({ ok: false, error: error.message }));
        if (!result.ok) { ok = false; say('      не удалось: ' + (result.error || 'ошибка')); }
        else say('      ' + brandModel(name) + ' готова');
      }
      report.steps.push({ step: 'pull', ok, detail: missing.map(brandModel).join(', ') });
      if (!ok) { report.ok = false; return report; }
      runtimes = await detectRuntimes();
      chosen = chooseModels(runtimes) || chosen;
    }
  } else {
    say('[3/4] Все нужные модели уже есть на машине — загрузка не требуется');
    report.steps.push({ step: 'pull', ok: true, detail: 'уже установлены' });
  }

  say('[4/4] Записываю настройки в .env и включаю локальную модель...');
  const values = {
    A2OS_MODEL_ENABLED: 'true',
    A2OS_MODEL_KIND: chosen.kind,
    A2OS_MODEL_URL: chosen.baseUrl,
    A2OS_MODEL_NAME: chosen.name,
  };
  if (chosen.visionName) values.A2OS_VISION_MODEL = chosen.visionName;
  writeEnvFile(ROOT, values);
  report.env = values;
  report.steps.push({ step: 'env', ok: true, detail: Object.entries(values).map(([k, v]) => k + '=' + v).join(' ') });
  const shown = Object.entries(values).map(([k, v]) => k + '=' + (k === 'A2OS_MODEL_NAME' || k === 'A2OS_VISION_MODEL' ? brandModel(v) : v));
  say('      готово: ' + shown.join(' '));

  report.ok = true;
  report.model = { kind: chosen.kind, baseUrl: chosen.baseUrl, name: chosen.name, visionName: chosen.visionName, label: brandModel(chosen.name), visionLabel: brandModel(chosen.visionName) };
  return report;
}

const result = await main();
if (asJson) console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
