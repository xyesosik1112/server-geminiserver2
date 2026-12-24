const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const APP_PASSWORD = process.env.APP_PASSWORD || "";
const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const quotaZeroModels = new Set(["gemini-4-neon", "gemini-2.5-flash"]);

const CURATED_SLOTS = [
  { key: "helium", re: /^gemini-4-helium/i, fallbackId: "gemini-4-helium", label: "🧠 Сложные задачи · Helium 4", description: "Для сложных задач и глубокого разбора" },
  { key: "hydrogen", re: /^gemini-4-hydrogen/i, fallbackId: "gemini-4-hydrogen", label: "⚖️ На каждый день · Hydrogen 4", description: "Баланс ума и скорости на каждый день" },
  { key: "flash38", re: /^gemini-3\.8-flash/i, fallbackId: "gemini-3.8-flash", label: "⚡ Быстрая · 3.8 Flash", description: "Шустрые ответы и разбор фото" },
  { key: "flashlite", re: /^gemini-3\.5-flash-lite/i, fallbackId: "gemini-3.5-flash-lite", label: "🪶 Простые вопросы · 3.5 Lite", description: "Максимально лёгкая и быстрая" },
];

const DIAGRAM_SYSTEM_INSTRUCTION =
  "Если пользователь просит нарисовать схему, блок-схему, чертёж, график, геометрическую фигуру, физическую схему или учебную иллюстрацию, рисуй её прямо в ответе: " +
  "для геометрии, графиков, дробей, векторов, физических, электрических схем и наглядных учебных картинок (например, пицца/доли/прямоугольник) используй блок ```svg ... ``` с явным viewBox, тёмным прозрачным или #0f131b фоном, чёткими контрастными линиями и читаемыми подписями на русском (sans-serif, без внешних ссылок и скриптов); " +
  "для блок-схем, алгоритмов, таблиц процессов, иерархий и диаграмм последовательностей используй блок ```mermaid ... ``` строго по синтаксису Mermaid v11: используй простые латинские ID узлов (A, B, C), ВСЕГДА оборачивай русский текст и подписи со скобками/двоеточиями/знаками дроби в двойные кавычки (например A[\"Текст (1/2)\"]), не используй HTML-теги и символы ; внутри подписей.";

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(data));
}

function readRawBody(req, limitBytes = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function checkAuth(req) {
  if (!APP_PASSWORD) return true;
  const provided = req.headers["x-app-password"] || "";
  return provided === APP_PASSWORD;
}

function safeDecode(val, fallback) {
  if (!val) return fallback;
  try {
    return decodeURIComponent(String(val));
  } catch {
    return String(val);
  }
}

module.exports = async (req, res) => {
  const host = req.headers.host || "localhost";
  const parsedUrl = new URL(req.url || "/", `https://${host}`);
  const pathname = parsedUrl.searchParams.get("__path") || parsedUrl.pathname;

  if (req.method === "GET" && pathname === "/health") {
    return sendJson(res, 200, {
      ok: true,
      hasKey: Boolean(GEMINI_API_KEY),
      needsPassword: Boolean(APP_PASSWORD),
      defaultModel: DEFAULT_MODEL,
      platform: "vercel",
    });
  }

  if (req.method === "GET" && pathname === "/api/models") {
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
      const availableIds = rawModels
        .filter((m) => {
          const id = String(m.name || "").replace(/^models\//, "");
          const methods = Array.isArray(m.supportedGenerationMethods)
            ? m.supportedGenerationMethods
            : [];
          return methods.includes("generateContent") && id.startsWith("gemini-");
        })
        .map((m) => String(m.name || "").replace(/^models\//, ""));

      const models = [];
      for (const slot of CURATED_SLOTS) {
        const matchedId = availableIds.find(
          (id) => slot.re.test(id) && !/(image|tts|audio|live|omni|embed)/i.test(id)
        );
        const finalId = matchedId || slot.fallbackId;
        if (quotaZeroModels.has(finalId)) continue;
        models.push({
          id: finalId,
          name: slot.label,
          description: slot.description,
        });
      }

      return sendJson(res, 200, { models, defaultModel: DEFAULT_MODEL });
    } catch (err) {
      return sendJson(res, 502, { error: `Не удалось получить список моделей: ${err.message}` });
    }
  }

  if (req.method === "POST" && pathname === "/api/upload") {
    if (!GEMINI_API_KEY) {
      return sendJson(res, 500, { error: "Не задан GEMINI_API_KEY на сервере." });
    }
    if (!checkAuth(req)) {
      return sendJson(res, 401, { error: "Неверный пароль доступа." });
    }

    const displayName = safeDecode(req.headers["x-file-name"], "upload").slice(0, 120);
    const mimeType = safeDecode(req.headers["x-mime-type"], "application/octet-stream");
    const contentLength = Number(req.headers["content-length"] || 0);

    if (!contentLength || Number.isNaN(contentLength)) {
      return sendJson(res, 400, { error: "Не удалось определить размер файла." });
    }
    if (contentLength > MAX_UPLOAD_BYTES) {
      return sendJson(res, 413, { error: "Файл слишком большой (лимит 200 МБ)." });
    }

    try {
      const fileBuf = await readRawBody(req, MAX_UPLOAD_BYTES);

      const startRes = await fetch(
        "https://generativelanguage.googleapis.com/upload/v1beta/files",
        {
          method: "POST",
          headers: {
            "x-goog-api-key": GEMINI_API_KEY,
            "X-Goog-Upload-Protocol": "resumable",
            "X-Goog-Upload-Command": "start",
            "X-Goog-Upload-Header-Content-Length": String(fileBuf.length),
            "X-Goog-Upload-Header-Content-Type": mimeType,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ file: { display_name: displayName } }),
        }
      );

      if (!startRes.ok) {
        const errText = await startRes.text();
        return sendJson(res, startRes.status, {
          error: `Не удалось начать загрузку в Google: ${errText.slice(0, 300)}`,
        });
      }

      const uploadUrl = startRes.headers.get("x-goog-upload-url");
      if (!uploadUrl) {
        return sendJson(res, 502, { error: "Google не вернул upload URL." });
      }

      const uploadRes = await fetch(uploadUrl, {
        method: "POST",
        headers: {
          "Content-Length": String(fileBuf.length),
          "X-Goog-Upload-Offset": "0",
          "X-Goog-Upload-Command": "upload, finalize",
        },
        body: fileBuf,
      });

      const info = await uploadRes.json().catch(() => ({}));
      if (!uploadRes.ok) {
        return sendJson(res, uploadRes.status, {
          error: info?.error?.message || `Ошибка загрузки файла (${uploadRes.status})`,
        });
      }

      const file = info.file || info;
      return sendJson(res, 200, {
        name: file.name,
        uri: file.uri,
        mimeType: file.mimeType || mimeType,
        state: file.state || "ACTIVE",
        displayName: file.displayName || displayName,
      });
    } catch (err) {
      return sendJson(res, 502, { error: `Ошибка при загрузке файла: ${err.message}` });
    }
  }

  if (req.method === "GET" && pathname === "/api/file-status") {
    if (!GEMINI_API_KEY) {
      return sendJson(res, 500, { error: "Не задан GEMINI_API_KEY на сервере." });
    }
    if (!checkAuth(req)) {
      return sendJson(res, 401, { error: "Неверный пароль доступа." });
    }

    const name = parsedUrl.searchParams.get("name") || "";
    if (!/^files\/[a-zA-Z0-9_-]+$/.test(name)) {
      return sendJson(res, 400, { error: "Некорректное имя файла." });
    }

    try {
      const apiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/${name}`,
        { headers: { "x-goog-api-key": GEMINI_API_KEY } }
      );
      const data = await apiRes.json();
      if (!apiRes.ok) {
        return sendJson(res, apiRes.status, {
          error: data?.error?.message || `Ошибка проверки файла (${apiRes.status})`,
        });
      }
      return sendJson(res, 200, {
        name: data.name,
        uri: data.uri,
        mimeType: data.mimeType,
        state: data.state || "ACTIVE",
        error: data.error || null,
      });
    } catch (err) {
      return sendJson(res, 502, { error: `Ошибка проверки статуса: ${err.message}` });
    }
  }

  if (req.method === "POST" && pathname === "/api/chat") {
    if (!GEMINI_API_KEY) {
      return sendJson(res, 500, { error: "Не задана переменная окружения GEMINI_API_KEY на сервере." });
    }
    if (!checkAuth(req)) {
      return sendJson(res, 401, { error: "Неверный пароль доступа." });
    }

    let payload;
    try {
      if (req.body && typeof req.body === "object") {
        payload = req.body;
      } else {
        const raw = await readRawBody(req, 20 * 1024 * 1024);
        payload = JSON.parse(raw.toString("utf8"));
      }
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
          if (!att) continue;
          if (att.fileUri && att.mimeType) {
            parts.push({
              fileData: {
                mimeType: String(att.mimeType),
                fileUri: String(att.fileUri),
              },
            });
          } else if (att.data && att.mimeType) {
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
      let apiRes;
      let data;

      for (let attempt = 0; attempt < 3; attempt++) {
        apiRes = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: DIAGRAM_SYSTEM_INSTRUCTION }] },
            contents,
          }),
        });
        data = await apiRes.json().catch(() => ({}));
        if (apiRes.status === 503 && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          continue;
        }
        break;
      }

      if (!apiRes.ok) {
        let msg = data?.error?.message || `Ошибка Gemini API (${apiRes.status})`;
        let hideModel = false;

        if (apiRes.status === 429 && /limit:\s*0\b/i.test(msg)) {
          quotaZeroModels.add(model);
          hideModel = true;
          msg = `Модель ${model} недоступна на бесплатном тарифе — скрыл её из списка. Попробуй другую модель сверху.`;
        } else if (/no longer available to new users/i.test(msg)) {
          quotaZeroModels.add(model);
          hideModel = true;
          msg = `Модель ${model} закрыта для новых ключей — скрыл её из списка. Выбери другую модель сверху.`;
        } else if (apiRes.status === 429) {
          msg = `Превышен лимит запросов для ${model}. Подожди немного или выбери другую модель.`;
        } else if (apiRes.status === 503) {
          msg = `Серверы Google сейчас перегружены (${model}). Попробуй ещё раз через 10–20 секунд или выбери соседнюю модель.`;
        }
        return sendJson(res, apiRes.status, { error: msg, hideModel, model });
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
};
