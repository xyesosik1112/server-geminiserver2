const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const APP_PASSWORD = process.env.APP_PASSWORD || "";
const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";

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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { ok: true, hasKey: Boolean(GEMINI_API_KEY), needsPassword: Boolean(APP_PASSWORD) });
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(INDEX_HTML);
  }

  if (req.method === "POST" && url.pathname === "/api/chat") {
    if (!GEMINI_API_KEY) {
      return sendJson(res, 500, { error: "Не задана переменная окружения GEMINI_API_KEY на сервере." });
    }

    if (APP_PASSWORD) {
      const provided = req.headers["x-app-password"] || "";
      if (provided !== APP_PASSWORD) {
        return sendJson(res, 401, { error: "Неверный пароль доступа." });
      }
    }

    let payload;
    try {
      const raw = await readBody(req);
      payload = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, { error: "Некорректный JSON в запросе." });
    }

    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const model = typeof payload.model === "string" && payload.model.trim() ? payload.model.trim() : DEFAULT_MODEL;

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
        const msg = data?.error?.message || `Ошибка Gemini API (${apiRes.status})`;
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

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
