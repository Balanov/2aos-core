# youtube-reply-writer

Декларативный агент, который пишет черновик ответа канала по базе знаний.
Тон, длину и манеру можно менять без правки кода ядра.

## Установка

```
node bin/2aos.mjs pack packages/youtube-reply-writer youtube-reply-writer.zip
node client-kit/setup-youtube.mjs
```

Установка идёт по общему пути: ZIP → модерация → quote → approval → установка.

## Как это работает

- шаг `draft` — модель пишет ответ по фрагментам базы знаний и возвращает
  `reply`, `sources`, `needsHuman`;
- шаг `hasSource` — проверка: без источника ответ не проходит дальше.

Если агент не установлен, `src/youtube/writer.mjs` берёт встроенный путь —
работоспособность агента не зависит от наличия пакета.
