import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  downloadTgFileBase64,
  generateSilentKingReply,
  loadEnv,
  loadSilentKingPrompt,
  sendLongMessage,
  tgCall,
} from "./core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

loadEnv(path.join(ROOT_DIR, ".env"));

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error("Error: TELEGRAM_BOT_TOKEN is missing in .env");
  process.exit(1);
}

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.1-flash-lite";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";

const { fullPrompt: SYSTEM_INSTRUCTION, skillNames } = loadSilentKingPrompt(ROOT_DIR);

const chatHistories = new Map();
const MAX_HISTORY_MESSAGES = 20;

async function handleMessage(msg) {
  if (!msg) return;
  const chatId = msg.chat.id;
  const text = (msg.text || msg.caption || "").trim();

  let image = null;
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    image = await downloadTgFileBase64(BOT_TOKEN, largest.file_id);
  } else if (msg.document?.mime_type?.startsWith("image/")) {
    image = await downloadTgFileBase64(BOT_TOKEN, msg.document.file_id);
  }

  if (!text && !image) return;

  if (text === "/start") {
    chatHistories.delete(chatId);
    await sendLongMessage(
      BOT_TOKEN,
      chatId,
      "Silent King готов к тестированию.\n\nКоманды:\n/reset — сбросить диалог (новый тест-кейс)\n/skills — список загруженных навыков"
    );
    return;
  }

  if (text === "/reset") {
    chatHistories.delete(chatId);
    await sendLongMessage(BOT_TOKEN, chatId, "Контекст диалога сброшен. Можно начинать новый сценарий.");
    return;
  }

  if (text === "/skills") {
    await sendLongMessage(
      BOT_TOKEN,
      chatId,
      `Загружено навыков (${skillNames.length}):\n` + skillNames.map((s) => `- ${s}`).join("\n")
    );
    return;
  }

  const history = chatHistories.get(chatId) || [];
  history.push({
    role: "user",
    content: text || "Разбери переписку или ситуацию на этом скриншоте.",
    ...(image ? { image } : {}),
  });
  if (history.length > MAX_HISTORY_MESSAGES) {
    history.splice(0, history.length - MAX_HISTORY_MESSAGES);
  }

  await tgCall(BOT_TOKEN, "sendChatAction", { chat_id: chatId, action: "typing" });
  const typingTimer = setInterval(() => {
    tgCall(BOT_TOKEN, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
  }, 4000);

  try {
    const reply = await generateSilentKingReply({
      history,
      systemInstruction: SYSTEM_INSTRUCTION,
      geminiApiKey: GEMINI_API_KEY,
      geminiModel: GEMINI_MODEL,
      openaiApiKey: OPENAI_API_KEY,
      openaiBaseUrl: OPENAI_BASE_URL,
      openaiModel: OPENAI_MODEL,
    });
    history.push({ role: "assistant", content: reply });
    chatHistories.set(chatId, history);
    await sendLongMessage(BOT_TOKEN, chatId, reply);
  } catch (err) {
    history.pop();
    console.error("Error generating reply:", err);
    await sendLongMessage(BOT_TOKEN, chatId, `Ошибка генерации: ${err.message}`);
  } finally {
    clearInterval(typingTimer);
  }
}

async function poll() {
  const me = await tgCall(BOT_TOKEN, "getMe", {});
  const backend = GEMINI_API_KEY
    ? `Gemini (${GEMINI_MODEL})`
    : OPENAI_API_KEY
    ? `OpenAI-compatible (${OPENAI_MODEL})`
    : "NONE (set GEMINI_API_KEY or OPENAI_API_KEY in .env)";
  console.log(`Silent King test bot started as @${me.username} | Skills: ${skillNames.length} | LLM: ${backend}`);

  let offset = 0;
  while (true) {
    try {
      const updates = await tgCall(BOT_TOKEN, "getUpdates", {
        offset,
        timeout: 25,
        allowed_updates: ["message"],
      });
      for (const upd of updates) {
        offset = upd.update_id + 1;
        if (upd.message) {
          await handleMessage(upd.message);
        }
      }
    } catch (err) {
      console.error("Polling error:", err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

if (process.env.PORT) {
  const port = Number(process.env.PORT);
  http
    .createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Silent King bot is running");
    })
    .listen(port, "0.0.0.0", () => {
      console.log(`Health server listening on port ${port}`);
    });
}

poll().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
