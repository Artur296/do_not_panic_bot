import {
  downloadTgFileBase64,
  generateSilentKingReply,
  loadSilentKingPrompt,
  sendLongMessage,
  tgCall,
} from "../bot/core.mjs";

const { fullPrompt: SYSTEM_INSTRUCTION, skillNames } = loadSilentKingPrompt(process.cwd());

// In-memory history for warm serverless instances
const chatHistories = new Map();
const MAX_HISTORY_MESSAGES = 20;

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({ ok: true, bot: "Silent King", skills: skillNames.length });
  }
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) {
    return res.status(500).json({ ok: false, error: "TELEGRAM_BOT_TOKEN is not set" });
  }

  try {
    const update = req.body;
    const msg = update?.message;
    if (!msg) return res.status(200).json({ ok: true });

    const chatId = msg.chat.id;
    const text = (msg.text || msg.caption || "").trim();

    let image = null;
    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      const largest = msg.photo[msg.photo.length - 1];
      image = await downloadTgFileBase64(botToken, largest.file_id);
    } else if (msg.document?.mime_type?.startsWith("image/")) {
      image = await downloadTgFileBase64(botToken, msg.document.file_id);
    }

    if (!text && !image) return res.status(200).json({ ok: true });

    if (text === "/start") {
      chatHistories.delete(chatId);
      await sendLongMessage(
        botToken,
        chatId,
        "Silent King готов к тестированию.\n\nКоманды:\n/reset — сбросить диалог\n/skills — список загруженных навыков"
      );
      return res.status(200).json({ ok: true });
    }

    if (text === "/reset") {
      chatHistories.delete(chatId);
      await sendLongMessage(botToken, chatId, "Контекст диалога сброшен. Можно начинать новый сценарий.");
      return res.status(200).json({ ok: true });
    }

    if (text === "/skills") {
      await sendLongMessage(
        botToken,
        chatId,
        `Загружено навыков (${skillNames.length}):\n` + skillNames.map((s) => `- ${s}`).join("\n")
      );
      return res.status(200).json({ ok: true });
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

    await tgCall(botToken, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});

    const reply = await generateSilentKingReply({
      history,
      systemInstruction: SYSTEM_INSTRUCTION,
      geminiApiKey: process.env.GEMINI_API_KEY || "",
      geminiModel: process.env.GEMINI_MODEL || "gemini-3.1-flash-lite",
      openaiApiKey: process.env.OPENAI_API_KEY || "",
      openaiBaseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
      openaiModel: process.env.OPENAI_MODEL || "gpt-4.1-mini",
    });

    history.push({ role: "assistant", content: reply });
    chatHistories.set(chatId, history);
    await sendLongMessage(botToken, chatId, reply);
  } catch (err) {
    console.error("Webhook error:", err);
  }

  return res.status(200).json({ ok: true });
}
