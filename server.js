const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const APP_PASSWORD = process.env.APP_PASSWORD || "";
const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const INDEX_HTML = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 20 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function checkAuth(req) {
  if (!APP_PASSWORD) return true;
  const provided = req.headers["x-app-password"] || "";
  return provided === APP_PASSWORD;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, {
      ok: true,
      hasKey: Boolean(GEMINI_API_KEY),
      needsPassword: Boolean(APP_PASSWORD),
      defaultModel: DEFAULT_MODEL,
    });
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(INDEX_HTML);
  }

  if (req.method === "GET" && url.pathname === "/api/models") {
    if (!GEMINI_API_KEY) {
      return sendJson(res, 500, { error: "Не задан GEMINI_API_KEY на сервере." });
    }
    if (!checkAuth(req)) {
      return sendJson(res, 401, { error: "Неверный пароль доступа." });
    }

    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const apiRes = await fetch(endpoint);
      const data = await apiRes.json();
      if (!apiRes.ok) {
        return sendJson(res, apiRes.status, {
          error: data?.error?.message || `Ошибка загрузки моделей (${apiRes.status})`,
        });
      }

      const rawModels = Array.isArray(data.models) ? data.models : [];
      const models = rawModels
        .filter((m) => {
          const id = String(m.name || "").replace(/^models\//, "");
          const methods = Array.isArray(m.supportedGenerationMethods)
            ? m.supportedGenerationMethods
            : [];
          if (!methods.includes("generateContent")) return false;
          if (!id.startsWith("gemini-")) return false;
          if (/(embedding|imagen|veo|tts|audio|live|aqa|robotics|computer-use)/i.test(id)) return false;
          return true;
        })
        .map((m) => ({
          id: String(m.name || "").replace(/^models\//, ""),
          name: m.displayName || String(m.name || "").replace(/^models\//, ""),
          description: m.description || "",
        }))
        .sort((a, b) => {
          // Put DEFAULT_MODEL first, then newer Gemini versions (4, 3.8, 3.6, 3.5...)
          if (a.id === DEFAULT_MODEL) return -1;
          if (b.id === DEFAULT_MODEL) return 1;
          return b.id.localeCompare(a.id, undefined, { numeric: true });
        });

      return sendJson(res, 200, { models, defaultModel: DEFAULT_MODEL });
    } catch (err) {
      return sendJson(res, 502, { error: `Не удалось получить список моделей: ${err.message}` });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/chat") {
    if (!GEMINI_API_KEY) {
      return sendJson(res, 500, { error: "Не задана переменная окружения GEMINI_API_KEY на сервере." });
    }
    if (!checkAuth(req)) {
      return sendJson(res, 401, { error: "Неверный пароль доступа." });
    }

    let payload;
    try {
      const raw = await readBody(req);
      payload = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, { error: "Некорректный JSON в запросе." });
    }

    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const model =
      typeof payload.model === "string" && payload.model.trim()
        ? payload.model.trim()
        : DEFAULT_MODEL;

    if (messages.length === 0) {
      return sendJson(res, 400, { error: "Пустой список сообщений." });
    }

    const contents = messages.map((m) => {
      const parts = [];
      if (m.text) {
        parts.push({ text: String(m.text) });
      }
      if (Array.isArray(m.attachments)) {
        for (const att of m.attachments) {
          if (att && att.data && att.mimeType) {
            parts.push({
              inlineData: {
                mimeType: String(att.mimeType),
                data: String(att.data),
              },
            });
          }
        }
      }
      if (parts.length === 0) parts.push({ text: "" });
      return {
        role: m.role === "assistant" ? "model" : "user",
        parts,
      };
    });

    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
      const apiRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents }),
      });

      const data = await apiRes.json();
      if (!apiRes.ok) {
        let msg = data?.error?.message || `Ошибка Gemini API (${apiRes.status})`;
        if (apiRes.status === 429 && /limit:\s*0\b/i.test(msg)) {
          msg = `Модель ${model} недоступна на бесплатном тарифе (квота 0). Выбери другую модель в меню сверху (например, Gemini 3.5 Flash-Lite).`;
        } else if (apiRes.status === 429) {
          msg = `Превышен лимит запросов для ${model}. Подожди немного или выбери другую модель.`;
        }
        return sendJson(res, apiRes.status, { error: msg });
      }

      const reply =
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || "")
          .join("") || "(Пустой ответ от модели)";

      return sendJson(res, 200, { reply, model });
    } catch (err) {
      return sendJson(res, 502, { error: `Ошибка соединения с Gemini API: ${err.message}` });
    }
  }

  sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on http://0.0.0.0:${PORT}`);
});
