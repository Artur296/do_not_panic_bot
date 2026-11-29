# Silent King — Telegram Test Bot

Минимальный локальный раннер без внешних зависимостей (на встроенном `fetch` в Node.js 22+) для тестирования `SYSTEM_PROMPT.md` и 10 навыков из `.agents/skills/` через Telegram.

## Запуск

1. Откройте `.env` в корне проекта и добавьте ключ одной из LLM:
   - `GEMINI_API_KEY=...` (по умолчанию модель `gemini-3.8-flash`)
   - или `OPENAI_API_KEY=...` (и при необходимости `OPENAI_BASE_URL` / `OPENAI_MODEL`)
2. Запустите бота:
   ```powershell
   node bot/telegram_test_bot.mjs
   ```
3. Команды в Telegram:
   - `/start` — приветствие и сброс сессии
   - `/reset` — очистить историю диалога перед новым тест-кейсом
   - `/skills` — показать загруженные навыки

> Важно: после тестов обязательно отзовите текущий `TELEGRAM_BOT_TOKEN` в `@BotFather` (`/revoke`) и замените его в `.env`.
