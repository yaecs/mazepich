# HTTP API

Базовый адрес: `http://localhost:8080/api`. Описание в формате OpenAPI 3.0 лежит в `openapi.json` и отдаётся по адресу `/openapi.json`. Интерфейс использует тот же API через адаптер `js/api.js`.

## Авторизация

```bash
curl -X POST http://localhost:8080/api/login \
  -H "Content-Type: application/json" \
  -d '{"login":"admin","password":"demo123"}'
```

Ответ содержит `token`. Далее передавайте его в заголовке:

```bash
curl http://localhost:8080/api/me -H "Authorization: Bearer <токен>"
```

Сессия живёт 8 часов в памяти процесса. Демо-пользователи и их права описаны в [ROLES.md](ROLES.md). Без токена большинство методов возвращают `401`; неизвестный маршрут — JSON `404`, а не HTML-страницу.

## Методы

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/health` | доступность сервера, версия и число отделений (без токена) |
| POST | `/login` | вход демо-пользователя |
| GET | `/me` | текущий пользователь и число доступных отделений |
| GET | `/departments?region=&type=&search=&limit=&offset=` | реестр с фильтрами и пагинацией |
| POST | `/departments` | создать отделение и его счётчики |
| GET/PATCH/DELETE | `/departments/{id}` | карточка, обновление, удаление |
| GET | `/meters?departmentId=&resource=` | счётчики и показания |
| GET/PATCH | `/meters/{id}` | карточка счётчика, коэффициент, дата поверки |
| POST | `/readings` | показание с проверкой монотонности |
| POST | `/ocr` | локальное распознавание фото (подтверждение человеком обязательно) |
| GET | `/analytics/summary?month=&normalize=` | сводка по сети |
| GET | `/analytics/series?resource=&normalize=` | месячные ряды факт/модель/приведение |
| GET | `/analytics/anomalies` | аномалии четырьмя методами |
| GET | `/departments/summary?month=` | показатели по отделениям |
| GET | `/recommendations` | рекомендации с эффектом ₽/год |
| POST | `/scenario` | сценарное моделирование |
| GET | `/forecast` | прогноз с доверительным диапазоном |
| GET/POST | `/tasks` | журнал работ |
| PATCH | `/tasks/{id}` | выполнение, срок, подрядчик, SLA |
| GET | `/dictionaries` | справочники и тарифы |
| POST | `/dictionaries/{kind}` | добавить элемент справочника (только администратор) |
| POST | `/assistant` | объяснение уже вычисленных сервером фактов |
| GET | `/export?format=csv\|json` | выгрузка для Excel и 1С |
| POST | `/import` | заменить состояние целиком (только администратор) |
| GET/PUT | `/state` | состояние в области данных пользователя и синхронизация кэша |

## Примеры

Показание:

```bash
curl -X POST http://localhost:8080/api/readings \
  -H "Authorization: Bearer <токен>" -H "Content-Type: application/json" \
  -d '{"meterId":"meter_dep_002_electricity","month":"2026-11","value":54321,"takenAt":"2026-11-30"}'
```

Откат показания без флага `reset` вернёт `400` с объяснением. Замена счётчика передаётся как `{"reset":true}`.

Сценарий:

```bash
curl -X POST http://localhost:8080/api/scenario \
  -H "Authorization: Bearer <токен>" -H "Content-Type: application/json" \
  -d '{"scenario":{"heatSetpoint":-1,"ledDelta":0.4}}'
```

Экспорт:

```bash
curl -H "Authorization: Bearer <токен>" \
  "http://localhost:8080/api/export?format=csv" -o export.csv
```

CSV имеет BOM UTF-8 и разделитель `;`, поэтому открывается в Excel без настроек импорта. Формат `json` возвращает состояние с учётом прав пользователя.

Распознавание фото:

```bash
curl -X POST http://localhost:8080/api/ocr \
  -H "Authorization: Bearer <токен>" -H "Content-Type: application/json" \
  -d '{"image":"data:image/jpeg;base64,..."}'
```

Ответ содержит `recognized`, `value` и `message`. Показание сохраняется только отдельным вызовом `/readings` после того, как человек проверил число в форме.

## ИИ-ассистент

`POST /assistant` получает вопрос, но LLM никогда не считает сама: сервер сначала собирает готовые факты (`/analytics/summary`, `/analytics/anomalies`, `/recommendations`, `/forecast`) и передаёт их провайдеру вместе с требованием указать источник каждой цифры. Если `LLM_URL`, `LLM_API_KEY` или `LLM_PROVIDER` не заданы, работает локальный правиловый ответчик; ответ содержит поле `source`.

Поддерживается любой OpenAI-совместимый endpoint, включая разрешённые GigaChat, YandexGPT, Qwen, DeepSeek и локальные открытые модели. Ключ читается только из переменных окружения, шаблон — `.env.example`.

## Ограничения MVP

- сессии хранятся в памяти и сбрасываются при перезапуске;
- нет WebSocket и подписок на изменения — интерфейс синхронизирует состояние через `PUT /state`;
- интеграция с 1С ограничена открытыми форматами CSV/JSON, готового модуля 1С нет;
- `/import` заменяет всё состояние и доступен только администратору;
- OCR требует локально установленного Tesseract (в Docker он уже есть) и всегда требует подтверждения человеком.
