import fs from "node:fs";
import path from "node:path";

/** Load key=value pairs from .env without overriding existing process.env. */
export function loadEnv(envPath) {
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
export function loadSilentKingPrompt(rootDir) {
  const systemPromptPath = path.join(rootDir, "SYSTEM_PROMPT.md");
  const systemPrompt = fs.readFileSync(systemPromptPath, "utf8").trim();

  const skillsDir = path.join(rootDir, ".agents", "skills");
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

export async function tgCall(botToken, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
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

export async function sendLongMessage(botToken, chatId, text) {
  const limit = 4000;
  for (let i = 0; i < text.length; i += limit) {
    await tgCall(botToken, "sendMessage", {
      chat_id: chatId,
      text: text.slice(i, i + limit),
    });
  }
}

export async function downloadTgFileBase64(botToken, fileId) {
  const fileInfo = await tgCall(botToken, "getFile", { file_id: fileId });
  const fileUrl = `https://api.telegram.org/file/bot${botToken}/${fileInfo.file_path}`;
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

async function callGeminiModel({ apiKey, model, systemInstruction, history }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const contents = history.map((m, idx) => {
    const parts = [];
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
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents,
  };
  if (model.includes("3.1-flash-lite")) {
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

export async function generateSilentKingReply({
  history,
  systemInstruction,
  geminiApiKey = "",
  geminiModel = "gemini-3.1-flash-lite",
  openaiApiKey = "",
  openaiBaseUrl = "https://api.openai.com/v1",
  openaiModel = "gpt-4.1-mini",
}) {
  if (geminiApiKey) {
    const candidates = [
      geminiModel,
      "gemini-3.1-flash-lite",
      "gemini-3.5-flash-lite",
      "gemini-flash-lite-latest",
      "gemini-3.8-flash",
    ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

    let lastErr;
    for (const model of candidates) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          return await callGeminiModel({
            apiKey: geminiApiKey,
            model,
            systemInstruction,
            history,
          });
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
    }
    throw lastErr;
  }

  if (openaiApiKey) {
    const base = openaiBaseUrl.replace(/\/+$/, "");
    const messages = [
      { role: "system", content: systemInstruction },
      ...history.map((m) => ({ role: m.role, content: m.content })),
    ];
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${openaiApiKey}`,
      },
      body: JSON.stringify({ model: openaiModel, messages }),
      signal: AbortSignal.timeout(45000),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(`OpenAI-compatible API error: ${data.error?.message || res.status}`);
    }
    const reply = data.choices?.[0]?.message?.content || "";
    if (!reply) throw new Error("LLM returned empty response");
    return reply;
  }

  return "LLM API ключ не настроен. Добавь GEMINI_API_KEY или OPENAI_API_KEY в переменные окружения.";
}
