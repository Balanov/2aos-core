import test from 'node:test';
import assert from 'node:assert/strict';
import { INPUT_SPECS, adaptInput, describeInput } from '../src/agents/inputs.mjs';
import { chatVoice, reputation } from '../src/agents/commerce.mjs';
import { accounting, invoiceOcr } from '../src/agents/documents.mjs';
import { forecasting } from '../src/agents/analytics.mjs';

test('input catalog describes 27 agents and 109 fields', () => {
  const slugs = Object.keys(INPUT_SPECS);
  assert.equal(slugs.length, 27);
  const fields = slugs.flatMap((slug) => INPUT_SPECS[slug].fields);
  assert.equal(fields.length, 109);
  assert.equal(fields.filter((field) => field.required === true).length, 23);
  for (const slug of slugs) {
    assert.equal(typeof INPUT_SPECS[slug].label, 'string');
    assert.ok(INPUT_SPECS[slug].fields.length > 0, slug);
  }
});

test('describeInput returns normalized spec fields and null for unknown agent', () => {
  const described = describeInput('chat-voice');
  assert.equal(described.slug, 'chat-voice');
  assert.equal(described.label, 'ИИ-Чатбот / Голосовой бот');
  assert.deepEqual(described.fields.map((field) => field.name), ['message', 'channel', 'history', 'slots', 'catalog']);
  assert.equal(described.fields[0].type, 'text');
  assert.equal(described.fields[0].required, true);
  assert.equal(typeof described.fields[0].hint, 'string');
  assert.equal(described.fields[1].required, false);
  assert.deepEqual(described.fields[1].options, ['whatsapp', 'telegram', 'site', 'phone']);
  assert.equal(describeInput('no-such-agent'), null);
});

test('chat-voice receives the client text in the message field', () => {
  assert.equal(adaptInput('chat-voice', { message: 'Позовите директора' }).message, 'Позовите директора');
  assert.equal(adaptInput('chat-voice', { text: 'Привет' }).message, 'Привет');
  assert.equal(adaptInput('chat-voice', { query: 'Где заказать?' }).message, 'Где заказать?');
  assert.equal(adaptInput('chat-voice', { request: 'Нужен договор' }).message, 'Нужен договор');
});

test('adapted chat input still drives the domain agent', () => {
  const adapted = adaptInput('chat-voice', { message: 'Позовите директора, у меня жалоба' });
  assert.equal(chatVoice(adapted).output.handoff, true);
});

test('accounting parses a JSON string into transactions', () => {
  const adapted = adaptInput('accounting', { transactions: '[{"date":"2026-11-01","amountMinor":-10000,"counterparty":"A"}]' });
  assert.equal(Array.isArray(adapted.transactions), true);
  assert.equal(adapted.transactions.length, 1);
  assert.equal(adapted.transactions[0].amountMinor, -10000);
  assert.equal(accounting(adapted).output.count, 1);
});

test('reputation falls back to the client text as a single review', () => {
  const adapted = adaptInput('reputation', { message: 'Ужасная доставка, очень долго' });
  assert.deepEqual(adapted.reviews, [{ text: 'Ужасная доставка, очень долго' }]);
  const output = reputation(adapted).output;
  assert.equal(output.summary.total, 1);
  assert.equal(output.summary.negative, 1);
});

test('reputation keeps a parsed JSON array of reviews', () => {
  const adapted = adaptInput('reputation', { reviews: '[{"id":"r1","text":"Плохо","rating":1},{"id":"r2","text":"Отлично","rating":5}]' });
  assert.equal(adapted.reviews.length, 2);
  assert.equal(adapted.reviews[1].rating, 5);
  const output = reputation(adapted).output;
  assert.equal(output.summary.positive, 1);
  assert.equal(output.summary.negative, 1);
});

test('invoice-ocr takes text from the client and leaves an empty document', async () => {
  const adapted = adaptInput('invoice-ocr', { message: 'Счет № 42 от 04.11.2026\nИНН 7707083893\nБез НДС: 100,00\nИтого: 100,00' });
  assert.match(adapted.text, /Счет/);
  assert.equal(adapted.document, '');
  const output = await invoiceOcr(adapted, {});
  assert.equal(output.output.fields.totalMinor, 10000);
});

test('knowledge-rag maps the question into query', () => {
  assert.equal(adaptInput('knowledge-rag', { query: 'Как работает индексация?' }).query, 'Как работает индексация?');
  assert.equal(adaptInput('knowledge-rag', { message: 'Как работает индексация?' }).query, 'Как работает индексация?');
  /* Необязательный объект, который не передан, остаётся не��ереданным — иначе агент
     переключится в другую ветку (например, RAG ушёл бы в режим загрузки). */
  assert.equal(adaptInput('knowledge-rag', { message: 'Как работает индексация?' }).ingest, undefined);
});

test('forecasting converts series into numeric values and coerces horizon', () => {
  const adapted = adaptInput('forecasting', {
    series: '[{"date":"2026-01-01","value":10},{"date":"2026-01-02","value":11},{"date":"2026-01-03","value":12},{"date":"2026-01-04","value":13}]',
    horizon: '3',
  });
  assert.equal(adapted.series.length, 4);
  assert.deepEqual(adapted.values, [10, 11, 12, 13]);
  assert.equal(adapted.horizon, 3);
  assert.equal(forecasting(adapted).output.forecast.length, 3);
});

test('numbers and booleans are coerced by type', () => {
  assert.equal(adaptInput('forecasting', { horizon: 'abc' }).horizon, 0);
  assert.equal(adaptInput('forecasting', { horizon: '30' }).horizon, 30);
  assert.equal(adaptInput('forecasting', { seasonal: 'true' }).seasonal, true);
  assert.equal(adaptInput('forecasting', { seasonal: '1' }).seasonal, true);
  assert.equal(adaptInput('forecasting', { seasonal: true }).seasonal, true);
  assert.equal(adaptInput('forecasting', { seasonal: 'false' }).seasonal, false);
  assert.equal(adaptInput('forecasting', { seasonal: 0 }).seasonal, false);
});

test('text fallback is wrapped as a review for reviews and as a value elsewhere', () => {
  assert.deepEqual(adaptInput('reputation', { message: 'Отзыв' }).reviews, [{ text: 'Отзыв' }]);
  /* В структурированный массив текст не подставляем — элемент должен прийти из формы. */
  assert.deepEqual(adaptInput('accounting', { message: 'Оплата' }).transactions, []);
});

test('unknown fields and unknown agents do not break the adapter', () => {
  const adapted = adaptInput('chat-voice', { message: 'Привет', extra: { a: 1 }, publish: true });
  assert.deepEqual(adapted.extra, { a: 1 });
  assert.equal(adapted.publish, true);
  assert.deepEqual(adaptInput('no-such-agent', { message: 'Привет' }), { message: 'Привет' });
});

test('missing data becomes safe empty values, never invented content', () => {
  const chat = adaptInput('chat-voice', {});
  assert.equal(chat.message, '');
  assert.equal(chat.channel, '');
  assert.deepEqual(chat.history, []);
  const books = adaptInput('accounting', {});
  assert.deepEqual(books.transactions, []);
  assert.equal(books.policy, undefined);
  const forecast = adaptInput('forecasting', {});
  assert.deepEqual(forecast.values, []);
  assert.equal(forecast.horizon, 0);
  assert.equal(forecast.seasonal, false);
});

test('adaptInput never throws on broken input', () => {
  for (const raw of [null, undefined, 'строка', 42, []]) {
    const adapted = adaptInput('reputation', raw);
    assert.equal(typeof adapted, 'object');
    assert.deepEqual(adapted.reviews, []);
  }
});

test('moderation and compliance read the spec fields through aliases', () => {
  const moderation = adaptInput('moderation', { items: [{ id: 1, text: 'https://a https://b https://c' }] });
  assert.deepEqual(moderation.messages, moderation.items);
  const compliance = adaptInput('compliance', { messages: [{ text: 'Пришлите пароль', observedAt: '2026-01-01' }], policy: { forbidden: ['пароль'] } });
  assert.equal(compliance.policies.length, 1);
  assert.equal(compliance.policies[0].forbidden[0], 'пароль');
});
