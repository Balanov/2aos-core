<div align="center">
  <img src="docs/readme/hero.png" alt="2AOS Core — от наблюдения к оплаченному результату и приватному рыночному агрегату" width="100%">
  <p><strong>Локальная инженерная сборка ИИ-директора, оркестратора бизнес-агентов, маркетплейса, биллинга и приватного рынка требований.</strong></p>
  <p><a href="#что-реализовано">Возможности</a> · <a href="#быстрый-старт">Быстрый старт</a> · <a href="#проверка-сборки">Проверки</a> · <a href="https://balanov.pro/2aos-core/">Сайт</a></p>
  <p>
    <a href="https://github.com/Balanov/2aos-core/stargazers"><img src="https://img.shields.io/github/stars/Balanov/2aos-core?style=social" alt="GitHub stars"></a>
    <a href="https://github.com/Balanov/2aos-core/actions/workflows/ci.yml"><img src="https://github.com/Balanov/2aos-core/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-PolyForm--Noncommercial-4453E1" alt="PolyForm Noncommercial license"></a>
  </p>
</div>

Это не копия лендинга и не набор заглушек. Сборка реализует полный программный цикл:

**наблюдение → baseline → рекомендация → точная цена → approval → установка → DAG/пулы → артефакты и KPI → usage/invoice/ledger → приватный рыночный агрегат.**

Node.js 24, SQLite через `node:sqlite`, **ноль обязательных npm-зависимостей**, никакой телеметрии.

<div align="center">
  <img src="docs/readme/workflow.png" alt="Проверяемый цикл 2AOS: наблюдение, цена и approval, установка, работа и артефакты, счёт и приватный рынок" width="100%">
  <p><sub>Каждое действие имеет цену, approval, артефакты и audit trail. Факт оплаты требует внешнего receipt.</sub></p>
</div>

## Новое в 0.2

- **Host client:** инвентаризация разрешённых дисков/каталогов, бизнес-классификация, RAG, business objects, рекомендации и watcher добавления/изменения/удаления. Нативные события + polling/diff fallback: [docs/HOST_CLIENT.md](docs/HOST_CLIENT.md).
- **Системные профили:** read-only системная диагностика и owner-defined команды с timeout, ограничением вывода и approval/outbox для mutating actions.
- **Developer Exchange:** машинные briefs по приватному спросу, JSON Schemas, acceptance criteria, `/.well-known/2aos.json` и `llms.txt`: [docs/DEVELOPER_EXCHANGE.md](docs/DEVELOPER_EXCHANGE.md).
- **Кросс-платформенный CLI:** `2aos-developer` с командами scaffold/pack/validate/submit/status/dashboard и палитрой с Tab completion: `npm run developer`.
- **Проверенный полный цикл:** host observation → brief → сторонняя сборка → директор accept → установка → выполнение → оплаченный счёт → developer revenue.

## Что реализовано

- **YouTube-агент:** коннектор YouTube Data API v3 встроен в коннектор-диспетчер ядра: 6 типов комментариев, режимы «Наблюдение / Черновик / Автоответ / Пауза», лиды в `leads.md`, база знаний с цитатами, публикация ответов только через approval → outbox → dispatch. Подробности: [docs/YOUTUBE-AGENT.md](docs/YOUTUBE-AGENT.md).
- **Агент приёма заявок с сайта:** заявка с формы → уточнение деталей по одному вопросу → готовая карточка менеджеру в Telegram; список заявок в `requests.md`, сводка за день, отсечение спама. **Профиль клиента** (ассортимент, цены для менеджера, города, доставка, реплики) задаётся файлом — новый клиент подключается без правок ядра. Подробности: [docs/SITE-REQUESTS-AGENT.md](docs/SITE-REQUESTS-AGENT.md).
- **Будильник на своём ПК:** фраза «буди в 7 утра по будням» ставит будильник на компьютере клиента, агент звонит и повторяет; окно будильника в браузере с кнопками «Отключить» и «Отложить». Подробности: [docs/ALARM-CLOCK-AGENT.md](docs/ALARM-CLOCK-AGENT.md).
- **30 встроенных типов агентов:** все 24 типа из публичного каталога BAIagent, Email-маркетолог, презентации, ИИ-директор, YouTube-агент, приём заявок с сайта и будильник на ПК. Реальные возможности и границы: [docs/AGENT_CATALOG.md](docs/AGENT_CATALOG.md).
- **ИИ-директор:** доказательные наблюдения, текущая стоимость процесса, рекомендации, метрика пилота и stop condition. Не выдумывает проблему без входных данных.
- **Совместная работа:** durable jobs, зависимости DAG, bounded concurrency, retry, lease, dead-letter, epoch stop, shared business objects, versioned artifacts и групповые сообщения.
- **Контроль действий:** автономный или approval-режим, SHA-256 дайджест точного действия, idempotent outbox, отложенная отправка и provider receipts.
- **Марктеплейс:** загрузка ZIP, модерация, версии, JSON Schema, декларативный runtime, Ed25519-подпись, установка по одобренной цене.
- **Экономика:** пакеты, trial, subscriptions, monthly/per-unit usage, invoices, разработчики, партнёрские комиссии, payout ledger. Нет скрытого списания денег: факт оплаты требует внешнего receipt.
- **Приватный рынок:** opt-in, default deny, запрет сырого текста/ID, независимая группа от пяти tenant, округление и экспортный аудит.
- **Интеграции:** generic signed webhook, SMTP, Telegram, WhatsApp Cloud API, локальная модель на рантайме 2AOS, RAG с цитатами.
- **API:** REST/JSON, bearer keys, RBAC, tenant isolation, OpenAPI, зашифрованные настройки интеграций и hash-chain аудит.

## Клиентский комплект (скачать)

Готовый архив для установки одной командой — [2Aos-client-youtube.zip](https://github.com/Balanov/2aos-core/releases/download/v0.2.0-youtube-client/2Aos-client-youtube.zip) (релиз [v0.2.0-youtube-client](https://github.com/Balanov/2aos-core/releases/tag/v0.2.0-youtube-client)).

В архиве: ядро с YouTube-коннектором, агент `youtube-comments`, панель в браузере `http://127.0.0.1:8787`, Telegram-панель, установщик `УСТАНОВИТЬ.cmd`, автозапуск и сторож. Ключей в комплекте нет: подключение канала клиент подтверждает сам в браузере, refresh-токен хранится локально в зашифрованной базе.

Инструкция для клиента: [client-kit/README-КЛИЕНТ-YOUTUBE.md](client-kit/README-КЛИЕНТ-YOUTUBE.md). Детали агента: [docs/YOUTUBE-AGENT.md](docs/YOUTUBE-AGENT.md).

Комплект будильника на ПК: [2Aos-client-alarm-clock.zip](https://github.com/Balanov/2aos-core/releases/download/v0.2.2-alarm-clock/2Aos-client-alarm-clock.zip) (релиз [v0.2.2-alarm-clock](https://github.com/Balanov/2aos-core/releases/tag/v0.2.2-alarm-clock)).

В архиве: ядро с агентом `alarm-clock`, панель будильника в браузере `http://127.0.0.1:8787/alarm-clock`, установщик `client-kit\install-alarm-clock.ps1`, автозапуск в Windows и инструкция для клиента. Локальная модель этому комплекту не нужна: будильник работает без неё и без интернета.

Инструкция для клиента: [client-kit/README-КЛИЕНТ-ALARM-CLOCK.md](client-kit/README-КЛИЕНТ-ALARM-CLOCK.md). Детали агента: [docs/ALARM-CLOCK-AGENT.md](docs/ALARM-CLOCK-AGENT.md).

Комплект приёма заявок с сайта для ООО «Тульский Мёд»: [2Aos-client-site-requests-honey.zip](https://github.com/Balanov/2aos-core/releases/download/v0.2.3-site-requests-honey/2Aos-client-site-requests-honey.zip) (релиз [v0.2.3-site-requests-honey](https://github.com/Balanov/2aos-core/releases/tag/v0.2.3-site-requests-honey)).

В архиве: ядро с агентом `site-requests`, профиль клиента (ассортимент мёда, цены, города доставки, опт, реплики), панель в браузере `http://127.0.0.1:8787`, Telegram-карточка менеджеру с кнопкой «Взять в работу», файл заявок `requests.md` и сводка за день.

Инструкция для клиента: [client-kit/README-КЛИЕНТ-SITE-REQUESTS.md](client-kit/README-КЛИЕНТ-SITE-REQUESTS.md). Детали агента: [docs/SITE-REQUESTS-AGENT.md](docs/SITE-REQUESTS-AGENT.md). Как подключить другого клиента: [clients/README.md](clients/README.md).

## Быстрый старт

Требуется **Node.js 24+**. Ничего скачивать из npm не нужно после получения репозитория.

```bash
git clone https://github.com/Balanov/2aos-core.git
cd 2aos-core
npm ci --ignore-scripts --offline
npm start
```

Сервер слушает `127.0.0.1:8787`. При первом запуске один раз выводится bootstrap API key — сохраните его. Проверка:

```bash
curl http://127.0.0.1:8787/health/ready
curl http://127.0.0.1:8787/openapi.json
curl -H "Authorization: Bearer ВАШ_КЛЮЧ" http://127.0.0.1:8787/v1/catalog
```

Полный пример «анализ → подключение → выполнение» — в [docs/API.md](docs/API.md), развёртывание — в [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Проверка сборки

```bash
npm run check
npm test
npm run smoke
npm run smoke:host
npm run test:coverage
```

На момент публикации 0.2: **223/223 тестов**, включая host watcher, системные approvals, developer flow, реальные HTTP-циклы, SMTP, ZIP traversal, Ed25519, retry, epoch stop, tenant isolation, приватный k-порог, полный конвейер YouTube-агента (классификация, режимы, черновик, публикация, лиды, Telegram), приём заявок с сайта (уточнение деталей, передача менеджеру, файл заявок, сводка за день) и профиль клиента (узнавание товара, цена-ориентир менеджеру, город доставки, вопрос о цене, самовывоз). Подробности: [docs/VALIDATION.md](docs/VALIDATION.md).

## Подключение локальной модели

Детерминированные агенты работают без модели. Для перевода, генерации текста, VLM и синтеза RAG включите локальный рантайм 2AOS (установщик ставит и настраивает его сам):

```dotenv
A2OS_MODEL_ENABLED=true
A2OS_MODEL_URL=http://127.0.0.1:11434
A2OS_MODEL_NAME=имя-текстовой-модели
A2OS_VISION_MODEL=имя-зрительной-модели
A2OS_ALLOWED_ENDPOINTS=http://127.0.0.1:11434
```

Модель не считается доступной, пока health check не нашёл её имя. OCR: TXT/CSV/JSON/DOCX напрямую, PDF через локальный `pdftotext`, изображения через локальный Tesseract или VLM. Отсутствие зависимости возвращает явную ошибку, а не фиктивный результат.

## Сторонний агент

Минимальный пакет: [examples/declarative-agent](examples/declarative-agent). Он не исполняет чужой JavaScript в доверенном процессе.

```bash
node bin/2aos.mjs pack examples/declarative-agent process-summary.zip
```

Далее: `POST /v1/packages/upload` → модерация → installation quote → approval → запуск через общий jobs API. Для production-реестра поддержана Ed25519-подпись манифеста. Нативный сторонний код допускается только в отдельной OS/VM sandbox, которую администратор подключает как внешний worker.

## Границы, которые важно понимать

- Сборка **не подтверждает** маркетинговые «99 %», «0 ошибок», «85 % звонков», доход или окупаемость без эталонных данных и боевых smoke-тестов.
- Для телефонии, 1С, CRM, банков, государственных реестров, платформ отзывов, MIS/BIM, платежей и выплат нужны учётные данные и соответствующий адаптер. Generic signed webhook уже задаёт общий контракт.
- Full-duplex голос, анализ эмоций, медицинская диагностика изображений и автоматическая сертификация строительства не выдаются за готовые без специализированного проверенного контура.
- K-анонимность снижает риск, но не доказывает невозможность реидентификации. Сырые бизнес-данные экспортировать запрещено.
- API по умолчанию локальный. Для публичного доступа нужны TLS reverse proxy, резервное копирование и эксплуатационный soak-test.

Полный список критериев: [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md). Архитектура: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Приватность: [docs/PRIVACY.md](docs/PRIVACY.md).

## Лицензия

**PolyForm Noncommercial 1.0.0** — бесплатно для разрешённого некоммерческого использования, исследований и экспериментов. Внутреннее тестирование компанией до 30 дней без production — бесплатно. Коммерческое production/OEM/SaaS/white-label использование — по согласованию с автором.

См. [LICENSE](LICENSE) и [COMMERCIAL.md](COMMERCIAL.md). Это source-available лицензия, а не заявление об OSI-approved open source.

## Related

- [pact](https://github.com/Balanov/pact) — a tiny contract for agent-initiated payments: quote, consent, commit, receipt, chained by digests.
- [attest](https://github.com/Balanov/attest) — offline verifier for PACT trails: one static Go binary, standard library only.

- [pact-conformance](https://github.com/Balanov/pact-conformance) — a GitHub Action that verifies a payment trail in CI and ships a badge.
- [awesome-pact](https://github.com/Balanov/awesome-pact) — implementations, merchants, adapters and writing about verifiable agent payments. Add yours in one line.
