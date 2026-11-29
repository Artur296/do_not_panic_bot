import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

/** Load key=value pairs from .env without overriding existing process.env. */
function loadEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

/** Load SYSTEM_PROMPT.md and all .agents/skills/<name>/SKILL.md files. */
function loadSilentKingPrompt() {
  const systemPromptPath = path.join(ROOT_DIR, "SYSTEM_PROMPT.md");
  const systemPrompt = fs.readFileSync(systemPromptPath, "utf8").trim();

  const skillsDir = path.join(ROOT_DIR, ".agents", "skills");
  const skillNames = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const skillBlocks = [];
  for (const name of skillNames) {
    const skillFile = path.join(skillsDir, name, "SKILL.md");
    if (!fs.existsSync(skillFile)) continue;
    const content = fs.readFileSync(skillFile, "utf8").trim();
    skillBlocks.push(`### Skill: ${name}\n${content}`);
  }

  const fullPrompt = [
    systemPrompt,
    "---",
    "# Доступные навыки (Skills)",
    "Выбирай и применяй подходящие навыки по намерению и режиму пользователя.",
    skillBlocks.join("\n\n---\n\n"),
  ].join("\n\n");

  return { fullPrompt, skillNames };
}

loadEnv(path.join(ROOT_DIR, ".env"));

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!BOT_TOKEN) {
  console.error("Error: TELEGRAM_BOT_TOKEN is missing in .env");
  process.exit(1);
}

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";

const TG_API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const { fullPrompt: SYSTEM_INSTRUCTION, skillNames } = loadSilentKingPrompt();

/** Per-chat conversation history for multi-turn testing. */
const chatHistories = new Map();
const MAX_HISTORY_MESSAGES = 20;

async function tgCall(method, body) {
  const res = await fetch(`${TG_API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram API ${method} failed: ${data.description || res.status}`);
  }
  return data.result;
}

async function sendLongMessage(chatId, text) {
  const limit = 4000;
  for (let i = 0; i < text.length; i += limit) {
    await tgCall("sendMessage", {
      chat_id: chatId,
      text: text.slice(i, i + limit),
    });
  }
}

async function downloadTgFileBase64(fileId) {
  const fileInfo = await tgCall("getFile", { file_id: fileId });
  const fileUrl = `https://api.telegram.org/file/bot${BOT_TOKEN}/${fileInfo.file_path}`;
  const res = await fetch(fileUrl, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    throw new Error(`Failed to download Telegram file: ${res.status}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const ext = path.extname(fileInfo.file_path || "").toLowerCase();
  const mimeType =
    ext === ".png"
      ? "image/png"
      : ext === ".webp"
      ? "image/webp"
      : "image/jpeg";
  return { mimeType, data: buf.toString("base64") };
}

async function callGeminiModel(model, history, useFastThinking = true) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const contents = history.map((m, idx) => {
    const parts = [];
    // Include image only for the 2 most recent messages to keep payloads fast
    if (m.image && idx >= history.length - 2) {
      parts.push({ inlineData: { mimeType: m.image.mimeType, data: m.image.data } });
    }
    if (m.content) {
      parts.push({ text: m.content });
    }
    return {
      role: m.role === "assistant" ? "model" : "user",
      parts,
    };
  });

  const payload = {
    systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
    contents,
  };
  if (useFastThinking && model.includes("3.1-flash-lite")) {
    payload.generationConfig = { thinkingConfig: { thinkingBudget: 0 } };
  }

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45000),
  });

  const data = await res.json();
  if (!res.ok) {
    const err = new Error(`Gemini API error (${model}): ${data.error?.message || res.status}`);
    err.status = res.status;
    throw err;
  }
  const reply = data.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
  if (!reply) throw new Error(`Gemini (${model}) returned empty response`);
  return reply;
}

async function callGemini(history) {
  const candidates = [
    GEMINI_MODEL,
    "gemini-3.1-flash-lite",
    "gemini-3.5-flash-lite",
    "gemini-flash-lite-latest",
    "gemini-3.8-flash",
  ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

  let lastErr;
  for (const model of candidates) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await callGeminiModel(model, history, true);
      } catch (err) {
        lastErr = err;
        const msg = (err.message || "").toLowerCase();
        const isTransient =
          err.name === "TimeoutError" ||
          err.status === 429 ||
          err.status === 500 ||
          err.status === 503 ||
          msg.includes("timeout") ||
          msg.includes("aborted") ||
          msg.includes("high demand") ||
          msg.includes("unavailable") ||
          msg.includes("no longer available");
        if (!isTransient) throw err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    }
    console.warn(`Model ${model} overloaded/unavailable, trying next fallback...`);
  }
  throw lastErr;
}

async function callOpenAICompatible(history) {
  const messages = [
    { role: "system", content: SYSTEM_INSTRUCTION },
    ...history.map((m) => ({ role: m.role, content: m.content })),
  ];

  const res = await fetch(`${OPENAI_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      messages,
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(`OpenAI-compatible API error: ${data.error?.message || res.status}`);
  }
  const reply = data.choices?.[0]?.message?.content || "";
  if (!reply) throw new Error("LLM returned empty response");
  return reply;
}

async function generateReply(history) {
  if (GEMINI_API_KEY) return callGemini(history);
  if (OPENAI_API_KEY) return callOpenAICompatible(history);
  return (
    "LLM API ключ не настроен в .env.\n" +
    "Добавь GEMINI_API_KEY или OPENAI_API_KEY в файл .env и перезапусти бота."
  );
}

async function handleMessage(msg) {
  if (!msg) return;
  const chatId = msg.chat.id;
  const text = (msg.text || msg.caption || "").trim();

  let image = null;
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    image = await downloadTgFileBase64(largest.file_id);
  } else if (msg.document?.mime_type?.startsWith("image/")) {
    image = await downloadTgFileBase64(msg.document.file_id);
  }

  if (!text && !image) return;

  if (text === "/start") {
    chatHistories.delete(chatId);
    await sendLongMessage(
      chatId,
      "Silent King готов к тестированию.\n\nКоманды:\n/reset — сбросить диалог (новый тест-кейс)\n/skills — список загруженных навыков"
    );
    return;
  }

  if (text === "/reset") {
    chatHistories.delete(chatId);
    await sendLongMessage(chatId, "Контекст диалога сброшен. Можно начинать новый сценарий.");
    return;
  }

  if (text === "/skills") {
    await sendLongMessage(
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

  await tgCall("sendChatAction", { chat_id: chatId, action: "typing" });
  const typingTimer = setInterval(() => {
    tgCall("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
  }, 4000);

  try {
    const reply = await generateReply(history);
    history.push({ role: "assistant", content: reply });
    chatHistories.set(chatId, history);
    await sendLongMessage(chatId, reply);
  } catch (err) {
    history.pop();
    console.error("Error generating reply:", err);
    await sendLongMessage(chatId, `Ошибка генерации: ${err.message}`);
  } finally {
    clearInterval(typingTimer);
  }
}

async function poll() {
  const me = await tgCall("getMe", {});
  const backend = GEMINI_API_KEY
    ? `Gemini (${GEMINI_MODEL})`
    : OPENAI_API_KEY
    ? `OpenAI-compatible (${OPENAI_MODEL})`
    : "NONE (set GEMINI_API_KEY or OPENAI_API_KEY in .env)";
  console.log(`Silent King test bot started as @${me.username} | Skills: ${skillNames.length} | LLM: ${backend}`);

  let offset = 0;
  while (true) {
    try {
      const updates = await tgCall("getUpdates", {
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

poll().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
