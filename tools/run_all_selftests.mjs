#!/usr/bin/env node
// Прогон самопроверки по всем агентам ядра: честный отчёт passed/skipped/failed.
import { createConfig } from '../src/config.mjs';
import { createRuntime } from '../src/app.mjs';
import { readFileSync } from 'node:fs';

const catalog = JSON.parse(readFileSync(new URL('../catalog/agents.json', import.meta.url), 'utf8'));
const slugs = catalog.map((a) => a.slug);
const runtime = createRuntime(createConfig());

let totalAgents = 0, greenAgents = 0, totalCases = 0, passedCases = 0, skippedCases = 0;
const problems = [];
const skippedList = [];

for (const slug of slugs) {
  let report;
  try {
    report = await runtime.quality.selfcheck({ tenantId: 'tenant_default', actor: 'selftest-cli', agentSlug: slug });
  } catch (error) {
    problems.push({ slug, error: error.message });
    continue;
  }
  totalAgents += 1;
  totalCases += report.total;
  passedCases += report.passed;
  skippedCases += report.skipped;
  if (report.ok) greenAgents += 1;
  else {
    for (const c of report.cases) {
      /* Пропущенный кейс (нужна локальная модель) — не поломка: он попадает в skipped. */
      if (c.skipped) continue;
      if (!c.passed) problems.push({ slug, case: c.name, error: c.error || JSON.stringify(c.failed) });
    }
  }
  for (const c of report.cases) {
    if (c.skipped) skippedList.push({ slug, case: c.name, reason: c.reason || 'skipped' });
  }
}

console.log(JSON.stringify({
  agentsInCore: slugs.length,
  agentsChecked: totalAgents,
  greenAgents,
  casesTotal: totalCases,
  casesPassed: passedCases,
  casesSkipped: skippedCases,
  problems,
  skipped: skippedList,
}, null, 2));

runtime.store.close();
