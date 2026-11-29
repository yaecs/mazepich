# Публичное развёртывание (инструкция для человека)

Сервис готов к публикации, но в рамках работы **не выданы** хостинг, домен и учётные данные. Поэтому ссылка в README и на слайде 12 будет добавлена только после того, как человек выполнит шаги ниже и подтвердит, что адрес открывается. Ни один токен, пароль или ключ не должен попасть в репозиторий.

Подойдёт любая виртуальная машина у российского провайдера (Timeweb Cloud, Selectel, VK Cloud, Yandex Cloud) с Docker и публичным IP. Ниже — вариант с Ubuntu 22.04+, nginx и HTTPS.

## 0. Целевой репозиторий GitLab

По условию сдаётся только выданный GitLab-репозиторий. В локальном клоне сейчас `origin = https://github.com/yaecs/mazepich.git`; это не целевое хранилище. Человеку нужно создать/ получить GitLab-проект команды, заменить remote и только после этого запушить ветку:

```bash
git remote set-url origin https://gitlab.example/команда/mazepich.git
git push -u origin feature/facts-and-hardening
```

Ссылка на проект и PAT выдаются командами хакатона; не изобретайте адрес и не сохраняйте PAT в репозитории. MR создаётся в веб-интерфейсе GitLab: `feature/facts-and-hardening` → `main`, без прямого push в `main`. Все предыдущие PR из GitHub-зеркала в GitLab переносятся этим же push ветки с полной историей коммитов.

## 1. Виртуальная машина и домен

1. Создайте VM: 2 vCPU, 2–4 ГБ RAM, 20 ГБ SSD, Ubuntu 22.04 или 24.04.
2. Откройте входящие порты `22`, `80`, `443`. Порт `8080` наружу не открывайте — он будет доступен только локально прокси.
3. Привяжите A-запись домена к публичному IP.
4. Установите Docker и Compose:

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
newgrp docker
docker --version && docker compose version
```

## 2. Код и переменные окружения

```bash
git clone <URL_репозитория>.git postenergy
cd postenergy
cp .env.example .env
nano .env
```

В `.env` обязательно задайте `DEMO_PASSWORD` — это пароль всех пяти демо-ролей. При старте сервер заменяет пароли в хранилище на `scrypt`-хэш от этого значения; повторный перезапуск с тем же `.env` вход не ломает. Если `DEMO_PASSWORD` не задан, используется `demo123` — публично так оставлять нельзя.

Для ИИ-ассистента при необходимости добавьте `LLM_URL`, `LLM_MODEL`, `LLM_API_KEY` (только разрешённые провайдеры или локальная модель). Без них работает локальный правиловый ответчик. Файл `.env` уже в `.gitignore`; проверьте `git status` перед коммитом. Когда Git запросит логин и пароль, введите логин и Personal Access Token; не сохраняйте PAT в исходниках и не добавляйте его в историю команд.

## 3. Запуск

```bash
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:8080/api/health
```

Ожидаемый ответ: `{"status":"ok","version":2,"departments":120,"months":36,"storage":"json-file"}`. В `docker compose ps` контейнер должен быть `(healthy)`. Данные живут в именованном томе `postenergy-data`; `docker compose down -v` удаляет их безвозвратно.

## 4. HTTPS и обратный прокси

Минимальный nginx-конфиг `/etc/nginx/sites-available/postenergy`:

```nginx
server {
    listen 80;
    server_name ваш-домен.example;
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

После выпуска сертификата (например, `sudo certbot --nginx -d ваш-домен.example`) проверьте `https://ваш-домен.example/api/health` в браузере. Альтернатива — Caddy с автоматическим HTTPS; конфиг: `ваш-домен.example { reverse_proxy 127.0.0.1:8080 }`.

## 5. Резервное копирование

Скопируйте состояние из работающего контейнера без остановки сервиса:

```bash
mkdir -p backups
docker compose exec -T postenergy node -e \
  "process.stdout.write(require('fs').readFileSync('/app/data/store.json'))" \
  > backups/store-$(date +%Y%m%d-%H%M).json
```

Храните копии вне VM. Для восстановления остановите сервис, положите файл в том (`docker compose cp backups/store-....json postenergy:/app/data/store.json`) и снова поднимите `docker compose up -d`.

## 6. Приёмка

1. Открыть `https://ваш-домен.example` — главная страница без ошибок CSP и смешанного контента.
2. Войти всеми пятью демо-ролями с паролем из `DEMO_PASSWORD`; проверить, что сотрудник видит 1 отделение, региональный — 20, администратор — 120.
3. Проверить `/api/health` и один запрос к `/api/recommendations` с токеном.
4. Убедиться, что `.env`, PAT и ключи не попали в `git status` и историю коммитов.
5. Записать скринкаст по [SCREENCAST.md](SCREENCAST.md), приложить видео к репозиторию.
6. Подтверждённую ссылку вставить в README (раздел «Публичная ссылка») и на слайд 12 презентации, затем пересобрать PDF из `docs/presentation.html`, запушить ветку и влить MR в `main`.

## 7. Обновление

```bash
git pull
docker compose up -d --build
curl http://127.0.0.1:8080/api/health
```

Том с данными сохраняется. Если изменился формат состояния, сначала сделайте резервную копию из раздела 5.
