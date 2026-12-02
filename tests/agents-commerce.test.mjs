import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applicationScoring, chatVoice, clinic, contentGeneration, emailMarketing, recruiting, reputation, tutoring,
} from '../src/agents/commerce.mjs';

const byType = (effects, type) => effects.find((effect) => effect.type === type) ?? null;
const longBase64 = 'aGVsbG8gd29ybGQgdGhpcyBpcyBiYXNlNjQgZGF0YSB3aXRoIGEgbG9uZyB0ZXN0IHN0cmluZyBmb3IgdGhlIHB1cnBvc2Ugb2YgdGhlIG1lZGljYWwgaW1hZ2U=';

/* -------------------- chat-voice -------------------- */

test('чат-бот: канал разбирается, автозапись на свободный слот и запись в CRM', () => {
  const execution = chatVoice({
    message: 'Запишите меня завтра, телефон +7 916 123-45-67',
    channel: 'whatsapp',
    slots: [{ id: 's1', at: '2026-03-12T10:00:00Z', specialist: 'Терапевт' }],
  });
  const output = execution.output;
  assert.equal(output.channel, 'whatsapp');
  assert.equal(output.channelSupported, true);
  assert.equal(output.nextState, 'booked');
  assert.equal(output.booking.at, '2026-03-12T10:00:00Z');
  assert.equal(output.booking.specialist, 'Терапевт');
  assert.match(output.reply, /2026-03-12T10:00:00Z/);
  const booking = byType(execution.effects, 'calendar.book');
  const crm = byType(execution.effects, 'crm.update_lead');
  assert.ok(booking);
  assert.ok(crm);
  assert.equal(crm.integration, 'crm');
  assert.equal(crm.payload.lead.contact, '+7 916 123-45-67');
  assert.equal(crm.payload.appointment.at, '2026-03-12T10:00:00Z');
});

test('чат-бот: уточняет контакт, время и позицию заказа', () => {
  const noContact = chatVoice({ message: 'Хочу записаться на приём 12.03.2026' }).output;
  assert.equal(noContact.nextState, 'collect_contact');
  assert.equal(noContact.clarification.missing[0], 'contact');

  const noTime = chatVoice({
    message: 'Запишите на 01.01.2030, телефон +7 916 123-45-67',
    slots: [{ at: '2026-03-12T10:00:00Z' }],
  }).output;
  assert.equal(noTime.nextState, 'collect_time');
  assert.equal(noTime.clarification.availableSlots.length, 1);

  const noItem = chatVoice({
    message: 'Хочу заказать, телефон +7 916 123-45-67',
    catalog: [{ id: 'c1', name: 'Курс по CRM', priceMinor: 500000 }],
  }).output;
  assert.equal(noItem.nextState, 'collect_order');
  assert.equal(noItem.clarification.missing[0], 'item');
  assert.equal(noItem.clarification.catalog[0].id, 'c1');
});

test('чат-бот: сложный вопрос уходит оператору вместе со сжатой историей', () => {
  const execution = chatVoice({
    message: 'Позовите оператора, есть претензия по договору',
    channel: 'phone',
    history: [
      { role: 'client', text: 'Добрый день' },
      { role: 'bot', text: 'Здравствуйте!' },
      { role: 'client', text: 'Проблема с оплатой' },
    ],
  });
  const output = execution.output;
  assert.equal(output.handoff, true);
  assert.equal(output.nextState, 'human_handoff');
  assert.equal(output.historyPreserved, true);
  assert.equal(output.replyMode, 'voice_script');
  assert.ok(output.voiceScript);
  assert.match(output.operator.historySummary, /клиент: Добрый день/);
  assert.equal(output.operator.historyTurns, 3);
  assert.ok(output.needs.includes('telephony'));
});

test('чат-бот: без необязательных полей отвечает, а не падает', () => {
  const output = chatVoice({ message: 'Здравствуйте' }).output;
  assert.equal(output.nextState, 'awaiting_confirmation');
  assert.equal(output.channel, null);
  assert.equal(output.history.total, 0);
  assert.equal(output.booking, null);
});

/* -------------------- reputation -------------------- */

test('репутация: площадки без отзывов помечаются, автосбор уходит коннектору', () => {
  const execution = reputation({
    reviews: [
      { id: 'r1', text: 'Ужасная доставка, очень долго', source: 'yandex', rating: 1, author: 'Иван' },
      { id: 'r2', text: 'Отличный сервис, быстро и качественно', source: 'google', rating: 5, author: 'Анна' },
    ],
    sources: [{ source: 'yandex', url: 'https://yandex.ru/reviews' }, { source: '2gis', url: 'https://2gis.ru' }],
    crisisThreshold: 0.3,
  });
  const output = execution.output;
  assert.equal(output.summary.total, 2);
  assert.equal(output.summary.negative, 1);
  assert.equal(output.summary.crisis, true);
  assert.equal(output.sources.find((row) => row.source === 'yandex').status, 'collected');
  assert.equal(output.sources.find((row) => row.source === '2gis').status, 'awaiting_connector');
  assert.equal(output.sourcesUnavailable.length, 1);
  assert.ok(output.needs.includes('reviews'));
  const collect = byType(execution.effects, 'reviews.collect');
  assert.ok(collect);
  assert.equal(collect.integration, 'reviews');
  assert.equal(collect.payload.source, '2gis');
  const notification = byType(execution.effects, 'message.send');
  assert.ok(notification);
  assert.equal(notification.payload.kind, 'reputation_crisis');
  assert.equal(output.reviews[0].responseDraft, output.responseTemplates.crisis);
});

test('репутация: сводка и статистика по темам, авторам и площадкам', () => {
  const output = reputation({
    reviews: [
      { id: 'r1', text: 'Долго ехала доставка, цена завышена', source: 'yandex', rating: 2, author: 'Иван' },
      { id: 'r2', text: 'Долго ехала доставка', source: 'yandex', rating: 3, author: 'Пётр' },
      { id: 'r3', text: 'Всё отлично', source: 'google', rating: 5, author: 'Анна' },
    ],
  }).output;
  assert.equal(output.dailyDigest.total, 3);
  assert.equal(output.dailyDigest.tones.negative, 2);
  assert.equal(output.statistics.bySource[0].key, 'yandex');
  assert.equal(output.statistics.bySource[0].count, 2);
  assert.equal(output.statistics.byTopic[0].key, 'доставка');
  assert.equal(output.statistics.mostComplained.topic, 'доставка');
  assert.equal(output.statistics.mostComplained.source, 'yandex');
  assert.ok(output.statistics.byAuthor.length >= 1);
  assert.equal(output.needs.length, 0);
});

/* -------------------- application-scoring -------------------- */

test('скоринг: документы проверяются по срокам, дублям и суммам', () => {
  const output = applicationScoring({
    application: {
      inn: '7707083893',
      revenue: 500000,
      liabilities: 400000,
      purpose: 'Оборудование',
      termMonths: 48,
      amountMinor: 1000000,
      documents: [
        { type: 'Баланс', number: 'Б-1', issuedAt: '2025-01-01', expiresAt: '2026-01-01', amountMinor: 400000 },
        { type: 'Баланс', number: 'Б-1', issuedAt: '2025-01-01', expiresAt: '2026-01-01', amountMinor: 500000 },
      ],
    },
    registry: { founded: '2026-09-01', revenue: 900000, staff: 3, status: 'active' },
    asOf: '2026-11-01',
  }).output;
  const codes = output.reasons.map((reason) => reason.code);
  assert.ok(codes.includes('document_expired'));
  assert.ok(codes.includes('duplicate_document'));
  assert.ok(codes.includes('document_amount_mismatch'));
  assert.ok(codes.includes('short_lived_company'));
  assert.ok(codes.includes('long_term'));
  assert.ok(output.documentCheck.rejectionCodes.includes('document_expired'));
  assert.equal(output.documentCheck.checked, 2);
  assert.equal(output.registryAssessment.isNewCompany, true);
  assert.equal(output.outcome, 'review');
  for (const factor of output.riskFactors) assert.ok(factor.explanation.length > 0);
  assert.ok(output.recommendations.some((row) => row.code === 'shorten_term'));
  assert.ok(output.recommendations.some((row) => row.code === 'advance_payment'));
});

test('скоринг: стоп-фактор даёт отказ, отсутствие реестра оформляется честно', () => {
  const rejected = applicationScoring({ application: { inn: '7707083894' }, registry: { bankruptcy: true } }).output;
  assert.equal(rejected.decision, 'reject');
  assert.equal(rejected.outcome, 'reject');
  assert.ok(rejected.reasons.some((reason) => reason.code === 'invalid_inn'));

  const execution = applicationScoring({ application: { inn: '7707083893' } });
  assert.ok(execution.output.needs.includes('registry'));
  assert.ok(byType(execution.effects, 'registry.lookup'));
  assert.ok(byType(execution.effects, 'crm.update_application'));
});

test('скоринг: без необязательных полей отвечает, а не падает', () => {
  const output = applicationScoring({}).output;
  assert.ok(output.reasons.some((reason) => reason.code === 'inn_missing'));
  assert.equal(output.decision, 'manual_review');
  assert.equal(output.humanReviewRequired, true);
});

/* -------------------- content-generation -------------------- */

test('контент: форматы различаются, стиль площадки и лимит символов соблюдаются', async () => {
  const execution = await contentGeneration({
    topic: 'Ремонт квартир',
    channel: 'post',
    styleProfile: { voice: 'friendly', tone: 'warm', emoji: true, maxLength: 200, cta: 'Записывайтесь!' },
    count: 3,
  });
  const output = execution.output;
  assert.equal(output.items.length, 3);
  assert.equal(output.items[0].format, 'post');
  assert.deepEqual(output.items[0].structure.map((block) => block.role), ['hook', 'body', 'cta']);
  assert.ok(output.items[0].text.includes('Записывайтесь!'));
  assert.ok(output.items[0].text.includes('✨'));
  assert.ok(output.items.every((item) => item.length <= 200));
  assert.equal(output.styleApplied, true);
  assert.equal(output.batch.produced, 3);
  assert.ok(output.batch.totalCharacters > 0);
  assert.equal(output.status, 'draft');

  const short = await contentGeneration({ topic: 'Ремонт квартир', channel: 'post', styleProfile: { maxLength: 40 }, count: 1 });
  assert.ok(short.output.items[0].text.length <= 40);
  assert.equal(short.output.items[0].truncated, true);
  assert.equal(short.output.items[0].limitRespected, true);
});

test('контент: баннер превращается в задание, картинка не выдумывается', async () => {
  const execution = await contentGeneration({
    topic: 'Скидка на ремонт',
    channel: 'banner',
    media: [{ kind: 'banner', width: 1200, height: 628, text: 'Скидка 30%', prompt: 'яркий баннер со скидкой' }],
  });
  const output = execution.output;
  assert.equal(output.banners.length, 1);
  assert.equal(output.banners[0].width, 1200);
  assert.equal(output.banners[0].height, 628);
  assert.equal(output.banners[0].textBlocks[0].text, 'Скидка 30%');
  assert.deepEqual(output.banners[0].visualHierarchy, ['headline', 'subline', 'cta']);
  assert.equal(output.banners[0].imagePrompt, 'яркий баннер со скидкой');
  assert.equal(output.banners[0].imageGeneration, 'нужен генератор');
  assert.equal(output.banners[0].image, null);
  assert.equal(output.imageGeneration, 'нужен генератор');
  assert.ok(output.needs.includes('imageGenerator'));
  assert.ok(byType(execution.effects, 'image.generate'));
});

test('контент: с генератором картинка помечается как созданная', async () => {
  const execution = await contentGeneration(
    { topic: 'Скидка', channel: 'banner', media: [{ width: 800, height: 400 }] },
    { imageGenerator: async () => 'GENERATED' },
  );
  assert.equal(execution.output.banners[0].imageGeneration, 'сгенерировано');
  assert.equal(execution.output.banners[0].image, 'GENERATED');
  assert.ok(!execution.output.needs.includes('imageGenerator'));
});

test('контент: шаблон работает без модели, пустой вход не ломает агента', async () => {
  const templated = await contentGeneration({ topic: 'Локальный запуск', channels: ['telegram'], template: 'Новость: {topic}' }, {});
  assert.equal(templated.output.items[0].text, 'Новость: Локальный запуск');
  assert.equal(templated.output.status, 'draft');

  const empty = await contentGeneration({ topic: 'Тема' });
  assert.equal(empty.output.items.length, 1);
  assert.equal(empty.output.modelUsed, false);
  assert.ok(empty.output.needs.includes('model'));
});

/* -------------------- recruiting -------------------- */

test('рекрутинг: ранжирование с причинами и вопросы по компетенциям вакансии', () => {
  const output = recruiting({
    resumes: [
      { id: 'r1', text: 'Опыт продаж 5 лет, работа в CRM и B2B' },
      { id: 'r2', text: 'Опыт разработки, без продаж' },
    ],
    vacancy: { title: 'Менеджер по продажам', skills: ['CRM', 'B2B'], seniority: 'middle', mustHave: ['CRM'] },
  }).output;
  assert.equal(output.candidates[0].id, 'r1');
  assert.equal(output.candidates[0].score, 100);
  assert.equal(output.candidates[0].reasons.length, 2);
  assert.ok(output.candidates[0].reasons.every((reason) => reason.status === 'matched' && reason.detail.length > 0));
  assert.deepEqual(output.candidates[0].mustHave.matched, ['CRM']);
  assert.deepEqual(output.candidates[1].mustHave.missing, ['CRM']);
  assert.equal(output.interviewPlan.difficulty, 'medium');
  assert.equal(output.interviewPlan.questions.length, 6);
  assert.ok(output.interviewPlan.questions.every((question) => question.competency && question.level && question.text));
  assert.equal(output.protectedCriteriaUsed, false);
});

test('рекрутинг: анализ речи — темп, паузы, слова-паразиты, уверенность', () => {
  const output = recruiting({
    resumes: [{ id: 'r1', text: 'CRM' }],
    vacancy: { title: 'Менеджер', skills: ['CRM'], seniority: 'middle' },
    interview: {
      transcript: [
        { role: 'interviewer', text: 'Расскажите о себе', at: '2026-11-01T10:00:00.000Z', durationSeconds: 10 },
        { role: 'candidate', text: 'Я точно знаю CRM и запускал проекты, ну это как бы короче опыт', at: '2026-11-01T10:00:30.000Z', durationSeconds: 30 },
      ],
    },
  }).output;
  const speech = output.speech;
  assert.equal(speech.timingAvailable, true);
  assert.equal(speech.wpm[1].words, 13);
  assert.equal(speech.wpm[1].wpm, 26);
  assert.equal(speech.averageWpm, 22);
  assert.equal(speech.pauses.length, 1);
  assert.equal(speech.pauses[0].seconds, 20);
  assert.ok(speech.fillerWords.count >= 1);
  assert.ok(speech.fillerWords.perHundredWords > 0);
  assert.equal(speech.confidence.score, 1);
  assert.ok(speech.emotionalTone.label);
  assert.equal(speech.usefulAnswerShare, 1);
  assert.ok(speech.findings.length > 0);
  assert.ok(speech.conclusion.length > 0);
  assert.equal(speech.humanReviewRequired, true);
});

test('рекрутинг: автоонбординг — чек-лист, ответы новичку и план недели', () => {
  const output = recruiting({
    resumes: [{ id: 'r1', text: 'CRM' }],
    vacancy: { title: 'Менеджер', skills: ['CRM'] },
    onboarding: {
      role: 'Менеджер по продажам',
      startAt: '2026-12-01',
      docs: ['Паспорт', { name: 'Трудовая книжка', required: true }],
      questions: ['Какие документы принести?', 'Когда начинать работу?', 'Какой у меня график?'],
    },
  }).output;
  const onboarding = output.onboarding;
  assert.equal(onboarding.checklist.length, 2);
  assert.deepEqual(onboarding.missingDocuments, ['Паспорт', 'Трудовая книжка']);
  assert.equal(onboarding.answers.length, 3);
  assert.ok(onboarding.answers[0].answer.includes('Паспорт'));
  assert.ok(onboarding.answers[1].answer.includes('2026-12-01'));
  assert.equal(onboarding.answers[2].resolved, false);
  assert.equal(onboarding.unresolvedQuestions.length, 1);
  assert.equal(onboarding.dayOne.items.length, 5);
  assert.equal(onboarding.weekOne.items.length, 5);
});

test('рекрутинг: без необязательных полей отвечает, а не падает', () => {
  const output = recruiting({ resumes: [{ text: 'CRM' }] }).output;
  assert.equal(output.candidates.length, 1);
  assert.equal(output.interviewPlan.questions.length, 0);
  assert.equal(output.speech, null);
  assert.equal(output.onboarding.checklist.length, 0);
  assert.ok(output.needs.includes('onboarding_data'));
});

/* -------------------- tutoring -------------------- */

test('тьютор: тест генерируется под тему и уровень, с критериями', () => {
  const output = tutoring({
    topic: 'Фотография',
    level: 'basic',
    material: 'Экспозиция определяет количество света, попадающего на матрицу камеры. Диафрагма регулирует глубину резкости в кадре. Выдержка задаёт длительность экспозиции и размытие движения.',
  }).output;
  assert.equal(output.test.topic, 'Фотография');
  assert.equal(output.test.level, 'basic');
  assert.equal(output.test.questionCount, 7);
  const choice = output.test.questions.find((question) => question.type === 'multiple_choice');
  assert.ok(choice.options.length >= 2);
  assert.ok(choice.options.includes(choice.correctAnswer));
  assert.ok(choice.criteria.length > 0);
  const extended = output.test.questions.find((question) => question.type === 'extended');
  assert.equal(extended.requiresTeacherCheck, false);
  assert.ok(extended.criteria.length > 0);
  assert.equal(output.test.needsMaterial, false);
});

test('тьютор: автопроверка ответа и эссе с баллами и разбором по критериям', () => {
  const output = tutoring({
    topic: 'Фотография',
    level: 'middle',
    rubric: [{ name: 'Экспозиция', points: 2, keywords: ['свет', 'матрицу'] }],
    answers: [{ learnerId: 'l1', question: 'Что такое экспозиция?', answer: 'Экспозиция — это количество света, которое попадает на матрицу камеры.' }],
    essay: 'Экспозиция определяет количество света, которое попадает на матрицу камеры.',
  }).output;
  const evaluation = output.evaluations[0];
  assert.equal(evaluation.score, 2);
  assert.equal(evaluation.maximum, 2);
  assert.equal(evaluation.criteria[0].matched.length, 2);
  assert.equal(evaluation.criteria[0].missed.length, 0);
  assert.equal(evaluation.nextStep.action, 'advance');
  assert.equal(output.essayEvaluation.score, 2);
  assert.equal(output.essayEvaluation.ratio, 1);
  assert.equal(output.status, 'draft_feedback');
});

test('тьютор: интерактивный режим — следующий вопрос по результату, подсказки и план', () => {
  const weak = tutoring({
    topic: 'Фотография',
    level: 'basic',
    rubric: [{ name: 'Экспозиция', points: 2, keywords: ['свет'] }],
    answers: [{ learnerId: 'l1', text: 'не знаю' }],
  }).output;
  assert.equal(weak.evaluations[0].score, 0);
  assert.equal(weak.evaluations[0].nextTrack, 'foundations_and_additional_practice');
  assert.equal(weak.nextStep.action, 'repeat');
  assert.equal(weak.tutor.nextQuestion.basedOn, 'критерий с наименьшим баллом');
  assert.equal(weak.tutor.hints.length, 3);
  assert.equal(weak.tutor.plan.sessions.length, 4);
  assert.equal(weak.tutor.plan.adaptation.action, 'repeat');
});

test('тьютор: без материала тест честно требует данные, пустой вход не ломает агента', () => {
  const withoutMaterial = tutoring({ topic: 'Квантовая физика', level: 'advanced' }).output;
  assert.equal(withoutMaterial.test.needsMaterial, true);
  assert.equal(withoutMaterial.test.questions[0].requiresTeacherCheck, true);
  assert.equal(withoutMaterial.test.questions[0].correctAnswer, null);
  assert.ok(withoutMaterial.needs.includes('material'));

  const empty = tutoring({}).output;
  assert.deepEqual(empty.evaluations, []);
  assert.equal(empty.test, null);
  assert.equal(empty.tutor.nextQuestion, null);
  assert.deepEqual(empty.tutor.hints, []);
});

/* -------------------- clinic -------------------- */

test('клиника: карта заполняется по данным, протокол собирается по шаблону', () => {
  const execution = clinic({
    patient: {
      name: 'Иванов И.И.', age: 42, sex: 'муж', symptoms: ['кашель'],
      history: 'ОРВИ 2 года назад', meds: ['парацетамол'], allergies: ['пенициллин'],
    },
    slots: [{ id: 's1', at: '2026-11-15T09:00:00Z', specialist: 'Терапевт' }],
    channel: 'telegram',
    protocol: { template: [{ key: 'complaints', label: 'Жалобы' }, { key: 'diagnosis', label: 'Диагноз' }] },
  });
  const output = execution.output;
  assert.equal(output.bookingChannel, 'telegram');
  assert.equal(output.channelSupported, true);
  assert.equal(output.medicalCard.filled, 7);
  assert.equal(output.medicalCard.total, 8);
  assert.deepEqual(output.medicalCard.missing, ['Хронические заболевания']);
  assert.equal(output.medicalCard.fields.find((field) => field.key === 'chronic').value, '');
  assert.equal(output.protocol.totalCount, 2);
  assert.equal(output.protocol.fields[0].value, 'кашель');
  assert.equal(output.protocol.fields[1].value, 'не заполнено');
  assert.equal(output.protocol.fields[1].status, 'not_filled');
  assert.equal(output.protocol.diagnosisField, 'заполняет врач');
  assert.equal(output.diagnosis, null);
  assert.equal(output.medicalAdviceProvided, false);
  assert.match(output.reply, /2026-11-15T09:00:00Z/);
  const reminder = byType(execution.effects, 'clinic.reminder');
  assert.ok(reminder);
  assert.equal(reminder.payload.type, 'appointment');
  assert.equal(reminder.payload.date, '2026-11-14T09:00:00.000Z');
  assert.equal(output.reminders.length, 1);
  assert.ok(byType(execution.effects, 'clinic.book'));
});

test('клиника: снимок описывается через модель без диагноза и советов', async () => {
  let visionFlag = null;
  const model = {
    complete: async (args) => {
      visionFlag = args.vision;
      return { observations: [{ finding: 'затемнение в нижней части', area: 'низ', confidence: 0.6 }], quality: 'good', summary: 'Видно затемнение.' };
    },
  };
  const output = (await clinic({ patient: { name: 'Иванов' }, slots: [], image: longBase64 }, { model })).output;
  assert.equal(visionFlag, true);
  assert.equal(output.imageAnalysis.status, 'ok');
  assert.equal(output.imageAnalysis.observations.length, 1);
  assert.equal(output.imageAnalysis.diagnosis, null);
  assert.equal(output.imageAnalysis.medicalAdviceProvided, false);
  assert.ok(!output.needs.includes('visionModel'));

  const withoutModel = (await clinic({ patient: {}, slots: [], image: longBase64 }, {})).output;
  assert.equal(withoutModel.imageAnalysis.status, 'model_unavailable');
  assert.ok(withoutModel.needs.includes('visionModel'));
  assert.equal(withoutModel.diagnosis, null);
});

test('подстановки в шаблонах не сломаны: письмо и протокол по строковому шаблону', () => {
  const mail = emailMarketing({
    contacts: [{ email: 'a@b.ru', consentAt: '2026-01-01', name: 'Иван' }],
    template: 'Привет, {{name}}!',
    subject: 'Тема',
  });
  assert.equal(mail.output.messages[0].text, 'Привет, Иван!');

  const protocol = clinic({
    patient: { name: 'Иванов', symptoms: ['кашель'] },
    slots: [],
    protocol: { template: 'Жалобы: {{complaints}}' },
  });
  assert.deepEqual(protocol.output.protocol.template.map((field) => field.key), ['complaints']);
  assert.equal(protocol.output.protocol.fields[0].value, 'кашель');
});

test('клиника: экстренный случай и пустой вход обрабатываются синхронно', () => {
  const emergency = clinic({ request: 'Не могу дышать', slots: [] });
  assert.equal(emergency.output.triage, 'emergency');
  assert.equal(emergency.output.diagnosis, null);
  assert.equal(emergency.output.medicalAdviceProvided, false);

  const empty = clinic({});
  assert.equal(empty.output.triage, 'administrative');
  assert.equal(empty.output.selectedSlot, null);
  assert.equal(empty.output.medicalCard.filledPercent, 0);
  assert.ok(empty.output.protocol.totalCount > 0);
});
