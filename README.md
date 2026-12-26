# 703070 Desktop

Десктопный ИИ-агент для программирования в стиле Antigravity / Claude Desktop, но со своим бэкендом `api.703070.xyz`.

- чат со стримингом от `POST https://api.703070.xyz/v1/chat/completions` (модель `auto`, `stream: true`, парсинг SSE, кнопка «Стоп»);
- агентный цикл инструментов: чтение и поиск по файлам проекта, запись файлов с показом **diff** и подтверждением, shell-команды с подтверждением;
- вход по device-code точно так же, как в CLI `703070`: ссылка и код в окне входа, токен в безопасном хранилище ОС;
- интерфейс Paper Swiss: кремовый `#f2efe7`, чёрный `#141414`, акцент `#e8442a`, локальные Manrope и JetBrains Mono (кириллица включена), тёмная тема;
- стабильная работа из РФ без VPN: HTTP/1.1 + IPv4, таймауты и retry, автоматический fallback с `api.703070.xyz` на `voice-chat-api.kleshnya-dimon.workers.dev`;
- **без CDN, веб-шрифтов, аналитики и телеметрии**: весь UI, шрифты и иконки лежат в приложении;
- чаты и настройки синхронизируются в аккаунт (`/api/desktop/state` в KV Worker) и переживают переустройство/переустановку.

Терминальный вариант того же агента: [703070-agent](https://github.com/ujujkm337/703070-agent).

## Скачать

Страница загрузок на нашем Worker (всегда последний релиз):

- Windows (установщик): https://api.703070.xyz/desktop/download/windows
- Windows (portable, без установки): https://api.703070.xyz/desktop/download/windows-portable
- macOS (dmg, Intel + Apple Silicon): https://api.703070.xyz/desktop/download/mac
- macOS (zip): https://api.703070.xyz/desktop/download/mac-zip
- Linux x64 (AppImage): https://api.703070.xyz/desktop/download/linux
- Linux arm64 (AppImage): https://api.703070.xyz/desktop/download/linux-arm64
- Все файлы и `checksums.txt`: https://github.com/ujujkm337/703070-desktop/releases/latest

> ⚠️ Сборки **не подписаны** (нет коммерческой подписи Windows/macOS и нотаризации Apple).
> Windows может показать SmartScreen: «Подробнее → Выполнить в любом случае».
> macOS: правый клик по приложению → «Открыть», либо выполни
> `xattr -dr com.apple.quarantine /Applications/703070.app`.

### Linux

```bash
chmod +x 703070-desktop-linux-x86_64.AppImage
./703070-desktop-linux-x86_64.AppImage
# или .deb: sudo apt install ./703070-desktop-linux-amd64.deb
```

### Обновления

В приложении: **Настройки → Обновления → Проверить обновления**. Есть обновление — кнопка скачает
файл под вашу ОС с GitHub Releases. Автоматической установки нет: скачанный файл можно сверить
с `checksums.txt` тем же экраном («Проверить SHA-256 файла») или вручную:

```bash
sha256sum -c checksums.txt
```

## Вход

При первом запуске открывается окно входа с device-code:

1. Нажми **«Начать вход»** — приложение запросит код у `POST /api/agent/device` и откроет браузер
   (если браузер не открылся — ссылка и код показаны прямо в окне, их можно скопировать вручную).
2. На странице `https://api.703070.xyz/agent?code=...` войди существующим аккаунтом 703070 или зарегистрируйся.
3. Приложение само получит токен через `POST /api/agent/device/:code/poll`, получит gateway-ключ
   `sk-703070-…` через `/api/agent/key` и сохранит всё в хранилище ОС
   (Electron `safeStorage`: DPAPI на Windows, Keychain на macOS, libsecret/Keychain на Linux;
   если хранилище ОС недоступно — файл `secrets.json` в профиле приложения с правами `0600`).

Повторные запуски входят автоматически. **Настройки → Выйти из аккаунта** отзывает токен устройства
на сервере (`POST /api/agent/logout`) и стирает секреты с этой машины. Локальные чаты при этом остаются на диске.

Без входа приложение тоже стартует: запросы идут анонимно с лимитом шлюза (40 запросов/мин на IP),
а чаты хранятся только локально.

## Как работает агент

1. Выбери папку проекта справа (**Открыть проект**) — дерево файлов и предпросмотр там же.
2. Напиши задачу. Агент стримит ответ (`reasoning_content`/`thinking` показываются отдельной сворачиваемой панелью),
   при необходимости вызывает инструменты:
   - `read_file`, `list_files`, `search_files` — чтение/поиск только внутри папки проекта (файл ≤ 512 КБ);
   - `write_file` — сначала **diff** и подтверждение кнопкой; запись атомарная, лимит 1 МБ;
   - `run_command` — подтверждение команды; опасные команды (`sudo`, `git reset --hard`, `rm`, …) требуют ввести `YES`;
     заведомо разрушительные (`rm -rf /`, `dd of=/dev/...`, `curl | sh`, fork-бомбы и т.п.) запрещены полностью.
3. Вывод команд обрезан до 30 КБ, результаты инструментов — до 12 КБ на сообщение модели, агент делает до 12 шагов на одно сообщение.
4. Вложения: картинки (до 2 МБ, уходят как `image_url`, если провайдер их поддерживает) и текстовые файлы (до 512 КБ, вставляются в контекст).

История чатов лежит локально (`localStorage` профиля Electron) и, если выполнен вход, синхронизируется в аккаунт
(чтение/запись `GET|PUT /api/desktop/state`, ключ KV `desktop:state:<user>`, лимит сервера ~900 КБ на аккаунт —
записи инструментов в синхронизации урезаются, старые длинные чаты могут не влезть; тогда приложение честно покажет ошибку синхронизации в сайдбаре).

## Сеть: стабильность в РФ

- Только наш шлюз `api.703070.xyz` (модель `auto`). Прямых вызовов OpenAI/Anthropic/Google нет.
- Запросы выполняет main-процесс Electron на Node `https` с HTTP/1.1 и `family: 4` (приоритет IPv4):
  на ряде мобильных/российских маршрутов IPv6 и HTTP/2 подвисают до reset/timeout.
- Таймауты: соединение до хоста ~8 с при выборе рабочего, заголовки стрима 30 с, idle-таймаут стрима 75 с;
  сетевой сбой до первого чанка стрима — повтор на запасном хосте.
- Fallback: `https://voice-chat-api.kleshnya-dimon.workers.dev` — тот же Worker и та же KV, аккаунты/ключи/чаты общие.
  Рабочий хост запоминается; в настройках можно форсировать порядок или сбросить выбор.
- Ошибки на русском и по делу: 401 (войди заново), 429 (лимит ключа/IP — подожди минуту), таймауты, сброс соединения, DNS.

## Эндпоинты Worker для десктопа

Добавлены аддитивно, существующие маршруты не изменены:

| Метод | Путь | Что делает |
|---|---|---|
| GET | `/api/desktop/state` | Состояние десктопа аккаунта (авторизация: agent-session или web-session) |
| PUT, POST | `/api/desktop/state` | Сохранить чаты/настройки/проект (JSON, ≤ ~900 КБ → иначе 413) |
| GET | `/desktop` | Страница загрузок |
| GET | `/desktop/download/windows` | 302 → последний Windows setup `.exe` |
| GET | `/desktop/download/windows-portable` | 302 → portable `.exe` |
| GET | `/desktop/download/mac` · `mac-zip` | 302 → macOS universal dmg/zip |
| GET | `/desktop/download/linux` · `linux-arm64` | 302 → Linux AppImage |
| GET, POST | `/api/agent/key` | Выдать gateway-ключ; POST принимает `{"name":"…"}` (GET сохранён для CLI) |

Используются существующие: `POST /api/agent/device`, `POST /api/agent/device/:code/poll`,
`GET /api/agent/me`, `POST /api/agent/logout`, `POST /v1/chat/completions` (stream), `GET /api/health`.

## Разработка

Требуется Node 20+.

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Запуск в dev-режиме — два терминала:

```bash
npm run dev:renderer     # Vite на 127.0.0.1:5173
npm run dev:electron     # Electron, грузит dev-сервер (DESKTOP_DEV_URL)
```

Локальная проверка против мок-сервера: задай `AGENT_API_URL=http://127.0.0.1:<port>` — тогда
fallback-хосты отключаются и все запросы идут только на этот адрес (удобно для тестов).

Сборка дистрибутивов:

```bash
npm run dist:win         # NSIS setup + portable
npm run dist:mac         # dmg + zip, universal (Intel/Apple Silicon)
npm run dist:linux       # AppImage + deb + tar.gz (x64)
npm run dist:linux:arm64 # AppImage + deb + tar.gz (arm64)
```

CI (`.github/workflows/build.yml`) собирает все четыре конфигурации на GitHub Actions;
по тегу `v*` workflow `release.yml` собирает их заново, считает SHA-256 и публикует GitHub Release
с `checksums.txt`. Подписей/нотаризации нет — см. предупреждение выше.

## Структура

```
src/main/      Electron main: окно, IPC, сеть (net.ts), хранилище секретов (store.ts), инструменты проекта (tools.ts)
src/main/preload.ts  contextBridge
src/shared/    протокол LLM, SSE-парсер, diff, опасные команды, русские ошибки (без Node/Electron — тестируется vitest'ом)
src/renderer/  React UI (Paper Swiss), агентный цикл (agent.ts), локальные шрифты fonts/
```

## Ограничения v0.1.0

- Сборки не подписаны: Windows SmartScreen / macOS Gatekeeper показывают предупреждения.
- Картинки-вложения зависят от провайдера за шлюзом: если модель не понимает `image_url`, она увидит подпись-заглушку.
- `read_file` без смещения/страниц: лимит 512 КБ, в модель одним инструментом попадает до ~12 КБ результата.
- Синхронизация чатов ограничена ~900 КБ на аккаунт в KV; очень длинные логи инструментов урезаются при синке.
- Автообновления в фоне нет — проверка вручную в настройках (сознательно: нет подписи, качать и ставить exe молча нельзя).

## Лицензия

MIT — см. [LICENSE](LICENSE).
