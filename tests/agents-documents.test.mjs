import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { accounting, invoiceOcr, knowledgeRag, legal, parseInvoice, rpa, translator } from '../src/agents/documents.mjs';
import { constructionBim, visionQuality } from '../src/agents/vision.mjs';

const IMAGE = 'iVBORw0KGgoAAAANSUhEUg' + 'A'.repeat(80);
const INVOICE = 'Счет № 42 от 04.11.2026\nИНН 7707083893\nБез НДС: 100,00\nНДС: 20,00\nИтого: 120,00';

// Арабский демо-счёт: PDF и его разбор pdftotext -layout (как в src/documents.mjs).
const ARABIC_INVOICE_TEXT = readFileSync(new URL('./fixtures/invoice-ar.txt', import.meta.url), 'utf8');
const ARABIC_INVOICE_PDF = readFileSync(new URL('./fixtures/invoice-ar.pdf', import.meta.url));
function hasPdftotext() {
  if (process.platform === 'win32') return false;
  return spawnSync('pdftotext', ['-v'], { encoding: 'utf8' }).status === 0;
}

// Локальная база знаний: поиск по токенам + журнал загрузок.
function fakeKnowledge(documents = []) {
  return {
    ingested: [],
    ingest({ tenantId, title, sourceUri, text, actor }) {
      this.ingested.push({ tenantId, title, sourceUri, text, actor });
      return { documentId: 'doc_1', version: 1, contentHash: 'hash', chunks: 1 };
    },
    search(tenantId, query, limit = 5) {
      const tokens = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const hits = [];
      for (const document of documents) {
        const haystack = document.text.toLowerCase();
        const score = tokens.filter((token) => haystack.includes(token)).length;
        if (score > 0) hits.push({ chunkId: document.id, documentId: document.id, title: document.title, sourceUri: document.sourceUri, version: 1, ordinal: 0, content: document.text, score });
      }
      return hits.sort((a, b) => b.score - a.score).slice(0, limit);
    }
  };
}

test('invoice-ocr reconciles order, shipment and payment with codes and sums', async () => {
  const knowledge = fakeKnowledge();
  const result = await invoiceOcr({
    text: INVOICE,
    ledger: [
      { doc: 'Заказ № 42', date: '2026-11-01', sumMinor: 12000, inn: '7707083893', dueDate: '2026-11-10' },
      { doc: 'Оплата № 42', date: '2026-11-20', sumMinor: 15000, inn: '7707083894' }
    ]
  }, { knowledge, tenantId: 'tenant_test', actor: 'tester' });

  const codes = result.output.reconciliation.discrepancies.map((item) => item.code);
  assert.ok(codes.includes('missing_shipment'));
  assert.ok(codes.includes('overpayment'));
  assert.ok(codes.includes('payment_overdue'));
  assert.ok(codes.includes('counterparty_mismatch'));
  const overpayment = result.output.reconciliation.discrepancies.find((item) => item.code === 'overpayment');
  assert.equal(overpayment.amountMinor, 3000);
  const missing = result.output.reconciliation.discrepancies.find((item) => item.code === 'missing_shipment');
  assert.equal(missing.amountMinor, 12000);
  const overdue = result.output.reconciliation.discrepancies.find((item) => item.code === 'payment_overdue');
  assert.equal(overdue.daysLate, 10);
});

test('invoice-ocr prepares ERP payload and post effects', async () => {
  const result = await invoiceOcr({ text: INVOICE }, { knowledge: fakeKnowledge(), tenantId: 'tenant_test' });
  const artifact = result.artifacts.find((item) => item.kind === 'invoice.erp_payload');
  assert.ok(artifact);
  assert.equal(artifact.content.totals.totalMinor, 12000);
  assert.equal(artifact.content.totals.vatMinor, 2000);
  assert.ok(artifact.content.postings.length >= 1);
  assert.deepEqual(result.effects.map((item) => item.type), ['crm.update_invoice', 'erp.post_document']);
  assert.equal(result.effects[1].integration, 'erp');
});

test('invoice-ocr archives the document and finds it by meaning', async () => {
  const knowledge = fakeKnowledge([{ id: 'c1', title: 'Счёт 42', sourceUri: 'invoice:42', text: 'Счёт № 42 от 04.11.2026 на сумму 120,00 руб.' }]);
  const ingest = await invoiceOcr({ text: INVOICE }, { knowledge, tenantId: 'tenant_test', actor: 'tester' });
  assert.equal(ingest.output.archive.archived, true);
  assert.equal(knowledge.ingested.length, 1);

  const search = await invoiceOcr({ archiveQuery: 'счёт 42' }, { knowledge, tenantId: 'tenant_test' });
  assert.equal(search.output.mode, 'archive_search');
  assert.ok(search.output.matchCount >= 1);
  assert.ok(search.output.matches[0].excerpt.length > 0);
});

test('invoice-ocr parses the Arabic demo invoice: total, tax number and date', () => {
  // Фикстура — результат pdftotext -layout на арабском счёте (tests/fixtures/invoice-ar.pdf):
  // значение в RTL-таблице стоит левее подписи, управляющие символы bidi сохранены.
  const parsed = parseInvoice(ARABIC_INVOICE_TEXT);
  assert.equal(parsed.fields.invoiceNumber, 'INV-2026-0042');
  assert.equal(parsed.fields.date, '15/12/2026');
  assert.deepEqual(parsed.fields.innCandidates, ['300012345600003']);
  assert.equal(parsed.fields.totalMinor, 1419752);
  assert.ok(parsed.extractionConfidence > 0.25, `уверенность ${parsed.extractionConfidence}`);
  const codes = parsed.anomalies.map((item) => item.code);
  assert.ok(!codes.includes('total_missing'), 'итог не распознан');
  assert.ok(!codes.includes('inn_missing'), 'налоговый номер не распознан');
  assert.equal(parsed.needsReview, false);
});

test('invoice-ocr reads an Arabic field written on either side of the label', () => {
  // Значение справа от подписи (обычный порядок) и слева (обратный порядок слов).
  const inline = 'رقم الفاتورة: INV-2026-0042\nالتاريخ: 15/12/2026\nالرقم الضربي: 300012345600003\nالمبلغ الإجمالي: 14,197.52';
  const right = parseInvoice(inline);
  assert.equal(right.fields.invoiceNumber, 'INV-2026-0042');
  assert.equal(right.fields.date, '15/12/2026');
  assert.deepEqual(right.fields.innCandidates, ['300012345600003']);
  assert.equal(right.fields.totalMinor, 1419752);
  const left = parseInvoice('14,197.52 المبلغ الإجمالي\n300012345600003 الرقم الضربي');
  assert.equal(left.fields.totalMinor, 1419752);
  assert.deepEqual(left.fields.innCandidates, ['300012345600003']);
});

test('invoice-ocr recognises every Arabic total label', () => {
  for (const label of ['المجموع', 'المبلغ الإجمالي', 'الإجمالي']) {
    const parsed = parseInvoice(`${label}: 14,197.52`);
    assert.equal(parsed.fields.totalMinor, 1419752, `подпись ${label}`);
    assert.ok(!parsed.anomalies.some((item) => item.code === 'total_missing'), `подпись ${label}`);
  }
});

test('invoice-ocr recognises Arabic labels corrupted by pdftotext', () => {
  // pdftotext на арабских PDF портит буквы (خ→ك, ع→غ),
  // поэтому подписи приходят искажёнными — обе формы должны распознаваться.
  const mangledTotal = 'المجموغ';
  const mangledDate = 'التاريك';
  const total = parseInvoice(mangledTotal + ': 14,197.52');
  assert.equal(total.fields.totalMinor, 1419752, 'итог с искажённой подписью');
  assert.ok(!total.anomalies.some((item) => item.code === 'total_missing'), 'итог с искажённой подписью');
  const date = parseInvoice(mangledDate + ': 15/12/2026');
  assert.equal(date.fields.date, '15/12/2026', 'дата с искажённой подписью');
  const left = parseInvoice('14,197.52 ' + mangledTotal + '\n15/12/2026 ' + mangledDate);
  assert.equal(left.fields.totalMinor, 1419752, 'итог, значение слева от подписи');
  assert.equal(left.fields.date, '15/12/2026', 'дата, значение слева от подписи');
});

test('invoice-ocr extracts the Arabic invoice PDF with pdftotext', async (t) => {
  if (!hasPdftotext()) return t.skip('pdftotext не установлен');
  const result = await invoiceOcr({
    document: { filename: 'invoice-ar.pdf', base64: ARABIC_INVOICE_PDF.toString('base64') }
  }, { knowledge: fakeKnowledge(), tenantId: 'tenant_test' });
  assert.equal(result.output.ocr.method, 'local_pdftotext');
  assert.equal(result.output.fields.totalMinor, 1419752);
  assert.equal(result.output.fields.date, '15/12/2026');
  assert.deepEqual(result.output.fields.innCandidates, ['300012345600003']);
  assert.equal(result.output.fields.invoiceNumber, 'INV-2026-0042');
  assert.ok(result.output.extractionConfidence > 0.25);
});

test('rpa maps fields, keeps dry-run default and reports the transfer registry', () => {
  const input = {
    key: 'id',
    left: [{ id: '1', name: 'Ромашка', sum: 10 }, { id: '2', name: 'Берёза' }],
    right: [{ id: '1', name: 'РОМАШКА', sum: 10 }],
    mapping: { fields: { name: { from: 'name', transform: 'upper' }, sum: { from: 'sum', transform: 'number', required: true } } }
  };
  const dry = rpa(input);
  assert.equal(dry.output.transfer.dryRun, true);
  assert.equal(dry.output.transfer.applied, false);
  assert.equal(dry.output.transfer.transferred.length, 1);
  assert.equal(dry.output.transfer.transferred[0].fields.name, 'РОМАШКА');
  assert.equal(dry.output.transfer.skipped.length, 1);
  assert.equal(dry.output.transfer.skipped[0].reasons[0].reason, 'source_field_missing');
  assert.equal(dry.effects.filter((item) => item.type === 'rpa.transfer_records').length, 0);

  const applied = rpa({ ...input, transfer: true });
  assert.equal(applied.output.transfer.dryRun, false);
  assert.equal(applied.effects.filter((item) => item.type === 'rpa.transfer_records').length, 1);
  assert.equal(applied.effects.find((item) => item.type === 'rpa.transfer_records').integration, 'erp');
});

test('rpa reacts to an event trigger and reconciles registries', () => {
  const triggered = rpa({
    key: 'id',
    left: [],
    right: [],
    trigger: { type: 'invoice_received', payload: { invoiceNumber: '42' } },
    paymentDraft: { amountMinor: 12000, account: '40801', beneficiary: 'ООО Ромашка' }
  });
  const drafts = triggered.effects.filter((item) => item.type === 'bank.payment_draft');
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].integration, 'bank');
  assert.equal(triggered.output.trigger.handled, true);

  const unknown = rpa({ key: 'id', left: [], right: [], trigger: { type: 'unknown_event' } });
  assert.equal(unknown.output.trigger.handled, false);
  assert.ok(unknown.output.needs.includes('trigger:unknown_event'));

  const reconciled = rpa({ key: 'id', left: [{ id: '1', sum: 10 }], right: [{ id: '1', sum: 12 }] });
  assert.equal(reconciled.output.reconciliation.leftTotal, 10);
  assert.equal(reconciled.output.reconciliation.rightTotal, 12);
  assert.equal(reconciled.output.reconciliation.delta, -2);
  assert.equal(reconciled.output.reconciliation.byKey[0].status, 'amount_mismatch');
});

test('knowledge-rag answers in the question language and links concepts', async () => {
  const russian = fakeKnowledge([{ id: 'd1', title: 'Регламент оплаты', sourceUri: 'doc://reglament', text: 'Оплата счета производится в течение пяти рабочих дней. Счет выставляется поставщиком в системе 1С.' }]);
  const result = await knowledgeRag({ query: 'счёт оплата' }, { knowledge: russian, tenantId: 'tenant_test' });
  assert.ok(result.output.answer.length > 0);
  assert.ok(result.output.citations.length >= 1);
  assert.equal(result.output.queryLanguage, 'ru');
  assert.equal(result.output.answerLanguage, 'ru');
  assert.ok(result.output.relatedConcepts.length >= 1);
  assert.ok(result.output.relatedConcepts[0].relatedTerms.length >= 0);
  assert.ok(result.output.sources[0].quote.length > 0);
  assert.ok(result.output.expandedQuery.includes('invoice'));
});

test('knowledge-rag finds foreign documents by a question in another language', async () => {
  const english = fakeKnowledge([{ id: 'e1', title: 'Payment policy', sourceUri: 'doc://payment', text: 'Payment for invoice 42 is due within five business days. The invoice is issued by the supplier.' }]);
  const result = await knowledgeRag({ query: 'счёт оплата' }, { knowledge: english, tenantId: 'tenant_test' });
  assert.equal(result.output.citations.length, 1);
  assert.equal(result.output.citations[0].sourceUri, 'doc://payment');
});

test('knowledge-rag ingests documents into the local base', async () => {
  const knowledge = fakeKnowledge();
  const result = await knowledgeRag({ ingest: { title: 'Регламент', sourceUri: 'doc://one', text: 'Текст регламента' } }, { knowledge, tenantId: 'tenant_test' });
  assert.equal(knowledge.ingested.length, 1);
  assert.equal(result.output.documentId, 'doc_1');
});

test('accounting parses a text statement, explains postings and finds mismatches', () => {
  const statement = [
    'Выписка по счёту 40702810000000012345 за ноябрь 2026',
    '01.11.2026 Приход 12000,00 Оплата от ООО Ромашка по счёту № 42',
    '03.11.2026 Расход 5000,00 Оплата поставщику ООО «Весна»',
    'Остаток на конец: 7000,00'
  ].join('\n');
  const result = accounting({ transactions: statement });
  assert.equal(result.output.source, 'text_statement');
  assert.equal(result.output.count, 2);
  assert.equal(result.output.totalMinor, 700000);
  assert.equal(result.output.proposedEntries[0].debit, '51');
  assert.equal(result.output.proposedEntries[1].debit, '60');
  assert.ok(result.output.proposedEntries[0].rationale.includes('51'));
  assert.ok(result.output.proposedEntries[1].basis.includes('поставщику'));
  assert.equal(result.output.balances.closingMinor, 700000);

  const tax = result.artifacts.find((item) => item.kind === 'accounting.tax_data');
  assert.ok(tax);
  assert.equal(tax.content.totals.inflowMinor, 1200000);
  assert.equal(tax.content.totals.outflowMinor, -500000);
  assert.equal(tax.content.controlSums.balanced, true);
  assert.equal(tax.content.byCounterparty.length, 2);

  const strict = accounting({ transactions: statement, policy: { openingBalanceMinor: 0, closingBalanceMinor: 800000, suspiciousLimitMinor: 100000 } });
  assert.ok(strict.output.mismatches.some((item) => item.code === 'closing_balance_mismatch'));
  assert.ok(strict.output.suspicious.length >= 1);
  assert.equal(strict.output.humanReviewRequired, true);
});

test('translator adapts interface strings, keeps placeholders and formats', async () => {
  const model = {
    complete: async ({ prompt, schema }) => {
      if (schema.properties.translations) {
        const data = JSON.parse(prompt);
        return { translations: data.strings.map((item) => ({ key: item.key, text: item.text })) };
      }
      return { translation: 'Translated text' };
    }
  };
  const result = await translator({
    targetLanguage: 'en',
    uiStrings: [{ key: 'greeting', text: 'Привет, {name}' }, { key: 'bye', text: 'Пока' }]
  }, { model });
  assert.equal(result.output.uiStrings.length, 2);
  assert.equal(result.output.uiStrings[0].translation, 'Привет, {name}');
  assert.deepEqual(result.output.uiStrings[0].placeholders, ['{name}']);
  assert.equal(result.output.localizationFile.locale, 'en');
  assert.equal(result.output.localeFormats.date, 'MM/DD/YYYY');
  assert.ok(result.artifacts.find((item) => item.kind === 'translator.localization_file'));
});

test('translator prepares a CI localization package and reports missing keys', async () => {
  const model = {
    complete: async ({ prompt, schema }) => {
      if (schema.properties.translations) {
        const data = JSON.parse(prompt);
        return { translations: data.strings.map((item) => ({ key: item.key, text: item.text })) };
      }
      return { translation: 'Translated text' };
    }
  };
  const result = await translator({
    targetLanguage: 'en',
    project: { repo: 'acme/app', branch: 'main', files: [{ path: 'src/ui.json', strings: [{ key: 'ok', text: 'Ок' }] }] }
  }, { model });
  assert.equal(result.output.project.ready, true);
  assert.deepEqual(result.output.project.missingKeys, []);
  const effect = result.effects.find((item) => item.type === 'ci.localize');
  assert.ok(effect);
  assert.equal(effect.integration, 'ci');
  assert.equal(effect.payload.repo, 'acme/app');
  assert.ok(result.artifacts.find((item) => item.kind === 'translator.project_localization'));
});

test('translator routes rare languages to a connector honestly', async () => {
  const model = { complete: async () => { throw new Error('модель не должна вызываться'); } };
  const result = await translator({ text: 'Текст', targetLanguage: 'su' }, { model });
  assert.equal(result.output.languageSupport, 'rare');
  assert.ok(result.output.needs.includes('model:rare-language'));
  assert.equal(result.effects.filter((item) => item.type === 'translate.request').length, 1);
  assert.equal(result.output.translationStatus, 'routed_to_connector');
});

test('legal checks the counterparty and offers ready clauses', () => {
  const result = legal({
    text: 'Исполнитель вправе в одностороннем порядке изменить цену. Неустойка 1% в день.',
    counterparty: { inn: '7707083894', name: 'ООО Ромашка' }
  }, { knowledge: fakeKnowledge(), tenantId: 'tenant_test' });
  assert.ok(result.output.counterparty.flags.some((item) => item.code === 'invalid_inn_checksum'));
  assert.equal(result.output.counterparty.decision, 'block_draft');
  assert.ok(result.output.needs.includes('registry:egrul'));
  assert.equal(result.effects.filter((item) => item.type === 'registry.check').length, 1);
  assert.ok(result.output.clauses.length >= 2);
  assert.ok(result.output.clauses[0].clause.length > 40);
  assert.equal(result.output.notLegalAdvice, true);
});

test('legal searches practice locally and falls back to a connector', () => {
  const local = legal({ text: 'Договор поставки', practice: { query: 'неустойка', jurisdiction: 'RF' } }, { knowledge: fakeKnowledge([{ id: 'p1', title: 'Пленум', sourceUri: 'doc://plenum', text: 'Неустойка 10 процентов от суммы договора' }]), tenantId: 'tenant_test' });
  assert.equal(local.output.practice.localMatches.length, 1);
  assert.equal(local.effects.filter((item) => item.type === 'practice.search').length, 0);

  const external = legal({ text: 'Договор поставки', practice: { query: 'неустойка' } }, { knowledge: fakeKnowledge([]), tenantId: 'tenant_test' });
  assert.equal(external.effects.filter((item) => item.type === 'practice.search').length, 1);
  assert.ok(external.output.needs.includes('practice:connector'));
});

test('vision-quality processes a batch, classifies defects and signals rejects per frame', async () => {
  const model = {
    complete: async ({ prompt }) => {
      const data = JSON.parse(prompt);
      const frame = data.frame || {};
      if (frame.at === '2026-11-01T02:00:00Z') return { findings: [{ type: 'царапина', severity: 'high', description: 'Царапина на корпусе', confidence: 0.9 }], summary: 'Дефект корпуса', insufficientImageQuality: false };
      if (frame.at === '2026-11-01T18:00:00Z') return { findings: [{ type: 'недолив', severity: 'medium', description: 'Недолив жидкости', confidence: 0.8 }], summary: 'Недолив', insufficientImageQuality: false };
      return { findings: [], summary: 'Без замечаний', insufficientImageQuality: false };
    }
  };
  const result = await visionQuality({
    batch: [{ image: IMAGE, at: '2026-11-01T02:00:00Z', line: 'L1' }, { image: IMAGE, at: '2026-11-01T18:00:00Z', line: 'L2' }],
    defects: [{ code: 'D01', name: 'царапина' }],
    signalRejector: true
  }, { model });
  assert.equal(result.output.frames.processed, 2);
  assert.equal(result.output.findings.length, 2);
  assert.equal(result.output.qualityStats.frames.defective, 2);
  assert.equal(result.output.qualityStats.defectRate, 1);
  assert.equal(result.output.qualityStats.byLine.length, 2);
  assert.ok(result.output.qualityStats.byShift.length >= 1);
  assert.equal(result.output.checks.underfill.detected, true);
  assert.equal(result.output.defectClassification.catalog[0].count, 1);
  assert.equal(result.effects.filter((item) => item.type === 'manufacturing.rejector_signal').length, 2);
  assert.ok(result.artifacts.find((item) => item.kind === 'manufacturing.quality_stats'));
});

test('agents answer instead of failing when optional inputs are not passed', async () => {
  const knowledge = fakeKnowledge([{ id: 'd1', title: 'Регламент', sourceUri: 'doc://one', text: 'Оплата счёта производится в течение пяти рабочих дней.' }]);
  const model = { complete: async () => ({ translation: 'ok', findings: [], summary: 'Ок', insufficientImageQuality: false }) };

  // rpa: right не передан.
  const moved = rpa({ key: 'id', left: [{ id: '1', sum: 10 }] });
  assert.equal(moved.output.matched, 0);
  assert.equal(moved.output.reconciliation.rightRows, 0);

  // knowledge-rag: ingest не передан — агент отвечает на вопрос.
  const rag = await knowledgeRag({ query: 'оплата счёта' }, { knowledge, tenantId: 'tenant_test' });
  assert.ok(rag.output.answer.length > 0);
  assert.ok(rag.output.citations.length >= 1);

  // invoice-ocr: ledger не передан.
  const invoice = await invoiceOcr({ text: INVOICE }, { knowledge, tenantId: 'tenant_test' });
  assert.equal(invoice.output.reconciliation, null);
  assert.equal(invoice.output.erpPayload.totals.totalMinor, 12000);

  // translator: uiStrings и project не переданы — обычный перевод.
  const translated = await translator({ text: 'Текст', targetLanguage: 'en' }, { model });
  assert.equal(translated.output.translation, 'ok');

  // legal: counterparty и practice не переданы.
  const reviewed = legal({ text: 'Договор поставки' }, { knowledge, tenantId: 'tenant_test' });
  assert.equal(reviewed.output.counterparty, undefined);
  assert.equal(reviewed.output.practice, undefined);

  // accounting: policy не передан.
  const booked = accounting({ transactions: [{ date: '2026-11-01', amountMinor: -100, counterparty: 'A', purpose: 'оплата' }] });
  assert.equal(booked.output.count, 1);

  // vision-quality: передан только одиночный кадр.
  const quality = await visionQuality({ image: IMAGE }, { model });
  assert.equal(quality.output.frames.processed, 1);

  // construction-bim: без видео, BIM и норм ТБ.
  const site = await constructionBim({ image: IMAGE }, { model });
  assert.deepEqual(site.output.bimDeviations, []);
  assert.deepEqual(site.output.safetyViolations, []);
});

test('construction-bim compares sizes, flags safety violations and drafts an act', async () => {
  const model = {
    complete: async () => ({
      findings: [{ type: 'отклонение', severity: 'high', description: 'Отклонение геометрии колонны', confidence: 0.8 }],
      summary: 'Отклонение по колонне',
      insufficientImageQuality: false,
      measurements: [{ elementId: 'e1', measuredMm: 320, method: 'visual' }],
      safetyViolations: [{ code: 'no_helmet', description: 'Рабочий без каски', severity: 'high', zone: 'площадка 1' }]
    })
  };
  const result = await constructionBim({
    image: IMAGE,
    video: 'https://example.com/site.mp4',
    bimReference: { elementId: 'e1', type: 'column', nominalMm: 300, toleranceMm: 10 },
    safety: { forbidden: ['без каски'], zones: [] }
  }, { model });
  assert.ok(result.output.needs.includes('video-frames'));
  assert.equal(result.output.bimDeviations[0].deviationMm, 20);
  assert.equal(result.output.bimDeviations[0].deviationPercent, 6.67);
  assert.equal(result.output.bimDeviations[0].withinTolerance, false);
  assert.ok(result.output.safetyViolations.length >= 1);
  assert.equal(result.effects.filter((item) => item.type === 'construction.create_inspection_act').length, 1);
  assert.ok(result.artifacts.find((item) => item.kind === 'construction.inspection_act'));
});
