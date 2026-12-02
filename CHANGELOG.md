# Changelog

## Не выпущено — агент будильника на ПК клиента

- Новый встроенный агент `alarm-clock`: разбирает время и повтор из обычной фразы («буди в 7 утра по будням на работу»), ставит будильник в базу ядра, планирует звонок и повторяет его по расписанию.
- Панель будильника на компьютере клиента: `http://127.0.0.1:8787/alarm-clock` — часы, список будильников, форма нового будильника, экран звонка с кнопками «Отключить» и «Отложить 10 минут», свой звук без файлов.
- Клиентский комплект: `client-kit/install-alarm-clock.ps1` кладёт ключ в `.env`, ставит агента, проверяет его самопроверкой, включает автозапуск в Windows и открывает панель.
- API будильника: `GET /v1/alarms`, `GET /v1/alarms/due`, `POST /v1/alarms`, `POST /v1/alarms/:id/snooze|dismiss|cancel`.
- Правила подбора агентов лежат в общем `catalog/process-profiles.json`: запрос про будильник приводит к агенту `alarm-clock`.
- 217 автоматических тестов, включая весь путь клиента: установка → фраза → будильник в базе → звонок → отложка → снятие.

### Исправления

- Три маршрута ядра (`/v1/improvements/:id/answer`, `/v1/improvements/:id/resolve`, `/v1/agents/:slug/selfcheck`) читали параметры у самой функции `match`, а не у её результата — маршруты падали с 500. Теперь параметры берутся из результата `match`.

## Не выпущено — агент приёма заявок с сайта

- Новый встроенный агент `site-requests`: заявка с формы сайта, уточнение недостающих деталей по одному вопросу, передача готовой заявки менеджеру в Telegram, список заявок в `requests.md`, сводка за день и отсечение рекламного спама.
- Публичный endpoint `POST /v1/site-requests` для формы сайта, список заявок и сводка для оператора.
- Telegram-бот ядра: команда `/requests` и кнопка «Взять в работу» на карточке заявки.
- Правила подбора агентов лежат в общем `catalog/process-profiles.json`: строки правил собираются в регулярные выражения, поэтому ядро и студия считают одинаково.
- 201 автоматический тест, включая полный путь заявки: сайт → уточнение → Telegram → файл → сводка.

### Исправления после поставки агента приёма заявок

- Самопроверка агента больше не зависит от истории: она не читает и не меняет состояние заявок, не пишет лиды, не трогает файл заявок и не отправляет сообщения менеджеру. Раньше повторный прогон на клиентской установке исчерпывал счётчик уточнений и выдавал ложную ошибку.
- Диалог, в котором клиент не ответил дольше `A2OS_SITE_REQUESTS_SESSION_TTL_HOURS` (по умолчанию 24 часа), начинается заново: новая заявка не наследует исчерпанные уточнения.
- Доступность модели в самопроверке определяется по факту (`health.available`), а не по флагу в конфиге: включённая, но недоступная модель даёт честный пропуск кейса вместо падения.
- Тесты самопроверки получают чистую базу на каждый прогон — накопленное состояние прошлых запусков больше не влияет на результат.

## 0.2.0 — Host and developer exchange

- Consent-scoped cross-platform host inventory, metadata/content hashing and business classification.
- Native filesystem events with polling/diff fallback, added/changed/removed processing and RAG deletion.
- Exact process taxonomy for host observations.
- Read-only and owner-defined system profiles with bounded execution and approval/outbox for mutations.
- Privacy-approved developer briefs, JSON Schemas, acceptance criteria and `/.well-known/2aos.json` plus `llms.txt`.
- Cross-platform developer CLI with scaffold/pack/validate/submit/status/dashboard and Tab-enabled palette.
- Director submission accept → installation quote → approval → jobs → paid developer revenue.
- 53 automated tests, including full host and developer flows.

## 0.1.0 — Core

- 26 built-in agent types, durable orchestration, pools, artifacts and approvals.
- SQLite/RBAC/tenant isolation, billing, packages, partner/developer ledger and privacy gateway.
- Local models/RAG/OCR, SMTP, Telegram, WhatsApp and signed webhooks.
- 44 automated tests and CI on Linux/Windows.
